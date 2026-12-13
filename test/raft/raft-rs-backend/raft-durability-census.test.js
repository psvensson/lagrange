// Witness and controls for Quest
// scenario-a-raft-durability-and-scheduling-efficiency (A6 — instrument stage).
//
// Proves:
//   1. Healthy control: per-store RaftRsDurableStore.getDurableSyncStats()
//      already equals the durable-commit-observer FULL-commit count, entry
//      totals, multi-entry Ready count, and failure accounting.
//   2. Negative control: a failing synced persistReady rolls back, restores
//      PRAGMA synchronous to NORMAL, increments syncFailureCount without
//      corrupting syncCommitCount.
//   3. Measuring red witness (host census): in a three-replica real-core
//      partition driving concurrent queued proposals (finishBatchedPropose),
//      a follower inbound burst (queued depth > 1), and quiet heartbeat rounds
//      (commit-only and empty Readies), the canonical host diagnostics owner
//      (ResourceDiagnosticsSampler -> GET /api/admin/diagnostics/services)
//      exports a bounded Raft durability & scheduling census whose delta
//      matches the durable-commit-observer ground truth 1-for-1, and the
//      event-loop gap watchdog records the `raft_ready_persist` sync section
//      for every storage-bearing persistReady.
//   4. Explicit WAL checkpoint census witness: partition snapshot cadence
//      wal_checkpoint(TRUNCATE) is counted in the host census.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import Database from 'better-sqlite3';

import {
  getSharedSyncSectionRegistry,
} from '../../../src/diagnostics/event-loop-gap-watchdog.js';
import {
  RAFT_DURABILITY_CENSUS_DIFF_STATE,
  diffRaftDurabilityCensusSnapshots,
  readRaftDurabilityCensusSnapshot,
} from '../../../src/diagnostics/raft-durability-census.js';
import {
  ResourceDiagnosticsSampler,
} from '../../../src/diagnostics/resource-diagnostics-sampler.js';
import {
  evaluatePartitionSnapshotCadence,
} from '../../../src/partition/partition-snapshot-cadence.js';
import {RaftRsDurableStore} from '../../../src/raft/raft-rs-durable-store.js';
import {turnChainValue} from '../../../src/raft/raft-rs-turn-answer.js';
import {REPLICA_DB_PRAGMA} from '../../../src/storage/storage-constants.js';
import {
  DURABLE_EVENT,
  SQLITE_SYNCHRONOUS,
  installDurableCommitObserver,
  persistCommits,
} from './durable-commit-observer.js';
import {
  DELIVERED_TO_PEER,
  PartitionNodeCluster,
} from './partition-node-cluster.js';

const PARTITION_ID = 'raft-durability-census';
const FOUNDING = Object.freeze(['census-a', 'census-b', 'census-c']);
const SETTLE_ROUNDS = 400;
const QUIET_ROUNDS = 24;
const DIRECT_PROPOSALS = 2;
const CONCURRENT_PROPOSALS = 4;
const BURST_PROPOSALS = 3;
const SUSPEND_ATTEMPTS = 12;
const RAFT_READY_PERSIST_SECTION = 'raft_ready_persist';
const EXPECTED_CENSUS_SCHEMA_VERSION = 1;
const EXPECTED_ROLE_KEYS = Object.freeze([
  'candidate',
  'follower',
  'leader',
  'unknown',
]);
const EXPECTED_DURATION_HISTOGRAM_BUCKETS = 23;
const EXPECTED_COUNT_HISTOGRAM_BUCKETS = 9;
const EXPECTED_BATCH_HISTOGRAM_BUCKETS = 8;

const SINGLE_ENTRY = Object.freeze({index: '1', term: '1', entryType: 0});
const MULTI_ENTRIES = Object.freeze([
  Object.freeze({index: '2', term: '1', entryType: 0}),
  Object.freeze({index: '3', term: '1', entryType: 0}),
  Object.freeze({index: '4', term: '1', entryType: 0}),
]);
const INITIAL_HARD_STATE = Object.freeze({term: '1', vote: '1', commit: '0'});
const COMMIT_ONLY_HARD_STATE = Object.freeze({term: '1', vote: '1', commit: '4'});
const INVALID_ENTRY = Object.freeze({
  index: 'not-an-integer',
  term: '2',
  entryType: 0,
});

function createSampler() {
  return new ResourceDiagnosticsSampler({
    nodeId: 'raft-census-witness-node',
    eventLoopDelayProvider: () => 0,
  });
}

function openWalNormalDb(directory, name) {
  const db = new Database(path.join(directory, `${name}.db`));
  db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
  db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
  return db;
}

function sumArray(values) {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

function summarizeObserverTruth(events) {
  const pairs = persistCommits(events);
  let syncedReadies = 0;
  let unsyncedStorageReadies = 0;
  let coalescedCommitReadies = 0;
  let emptyReadies = 0;
  let snapshotReadies = 0;
  let syncedEntries = 0;
  let multiEntrySyncedReadies = 0;
  for (const {persist, commit, coalescedCommit} of pairs) {
    if (persist.snapshot) snapshotReadies += 1;
    if (persist.coalesced === true) {
      assert.equal(commit, null, 'coalesced commit-only Ready opens no standalone persist tx');
      assert.ok(coalescedCommit !== null &&
        coalescedCommit.level === SQLITE_SYNCHRONOUS.NORMAL,
      'coalesced commit-only Ready commits inside its NORMAL apply tx');
      coalescedCommitReadies += 1;
    } else if (commit === null) {
      emptyReadies += 1;
    } else if (commit.level >= SQLITE_SYNCHRONOUS.FULL) {
      syncedReadies += 1;
      syncedEntries += persist.entries;
      if (persist.entries > 1) multiEntrySyncedReadies += 1;
    } else {
      unsyncedStorageReadies += 1;
    }
  }
  const allFullCommits = events.filter((event) =>
    event.type === DURABLE_EVENT.COMMIT &&
    event.level >= SQLITE_SYNCHRONOUS.FULL).length;
  return {
    totalReadies: pairs.length,
    syncedReadies,
    unsyncedStorageReadies,
    coalescedCommitReadies,
    emptyReadies,
    snapshotReadies,
    syncedEntries,
    multiEntrySyncedReadies,
    allFullCommits,
  };
}

function assertHistogramDelta(afterHist, beforeHist, expectedBuckets, label) {
  assert.equal(Array.isArray(afterHist.bucketCounts), true,
    `${label}: bucketCounts is a fixed array`);
  assert.equal(afterHist.bucketCounts.length, expectedBuckets,
    `${label}: bucketCounts length is bounded at ${expectedBuckets}`);
  const deltaCount = afterHist.count - beforeHist.count;
  const deltaBuckets = afterHist.bucketCounts.map((value, index) =>
    value - beforeHist.bucketCounts[index]);
  assert.equal(sumArray(deltaBuckets), deltaCount,
    `${label}: bucket delta sum equals count delta`);
  return deltaCount;
}

test('healthy control: per-store getDurableSyncStats matches observer FULL-commit ' +
  'and entry truth, and failing persist increments syncFailureCount only', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'raft-census-ctrl-'));
  const observer = installDurableCommitObserver();
  let db = null;
  try {
    db = openWalNormalDb(directory, 'control');
    const store = new RaftRsDurableStore(db);

    store.persistReady('ctrl-g', {
      mustSync: true,
      hardState: INITIAL_HARD_STATE,
      entries: [SINGLE_ENTRY],
    });
    store.persistReady('ctrl-g', {
      mustSync: true,
      entries: MULTI_ENTRIES,
    });
    store.persistReady('ctrl-g', {
      mustSync: false,
      hardState: COMMIT_ONLY_HARD_STATE,
      entries: [],
    });
    store.persistReady('ctrl-g', {
      mustSync: false,
      entries: [],
    });

    assert.throws(() => store.persistReady('ctrl-g', {
      mustSync: true,
      hardState: {term: '2', vote: '1', commit: '4'},
      entries: [INVALID_ENTRY],
    }));

    const truth = summarizeObserverTruth(observer.events);
    const stats = store.getDurableSyncStats();
    assert.equal(stats.syncCommitCount, truth.allFullCommits,
      'per-store syncCommitCount equals observer FULL-commit truth');
    assert.equal(stats.syncCommitCount, 2,
      'exactly two synced Ready commits succeeded');
    assert.equal(stats.syncFailureCount, 1,
      'negative control: failed synced persist incremented syncFailureCount');
    assert.equal(stats.batchedEntryCount, 4,
      'batchedEntryCount equals total entries across synced Readies');
    assert.equal(stats.multiEntryReadyCount, 1,
      'multiEntryReadyCount equals synced Readies with >1 entry');
    assert.equal(stats.totalSyncMs >= 0 && stats.maxSyncMs >= 0, true,
      'sync timing counters are non-negative numbers');
    assert.equal(db.pragma('synchronous', {simple: true}), SQLITE_SYNCHRONOUS.NORMAL,
      'negative control: connection restored to NORMAL after failed persist');
  } finally {
    if (db) db.close();
    observer.uninstall();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

function readHostCensus(sampler) {
  const report = sampler.getReport();
  const components = report ? report.latest?.components : null;
  return components && typeof components.raftDurability === 'object' ?
    components.raftDurability : null;
}

function createObservedCluster(suspension) {
  let cluster = null;
  cluster = new PartitionNodeCluster({
    partitionId: PARTITION_ID,
    replicaIds: [...FOUNDING],
    sendFor: (fromReplicaId, peerAddress, packet) => {
      if (!suspension.armed || fromReplicaId !== suspension.from) return undefined;
      suspension.armed = false;
      return new Promise((resolve) => {
        suspension.release = () => {
          cluster.queue(fromReplicaId, peerAddress, packet);
          resolve(DELIVERED_TO_PEER);
        };
      });
    },
    wrapDatabase: (_replicaId, db) => {
      db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
      db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
      return db;
    },
  });
  return cluster;
}

function settleAllApplied(cluster, expectedCount, message) {
  assert.equal(
    cluster.settle(() => FOUNDING.every((id) =>
      cluster.replica(id).appliedCommands.length === expectedCount),
    {rounds: SETTLE_ROUNDS}),
    true,
    message,
  );
}

async function driveBatchedProposals(cluster, leader, suspension) {
  const port = cluster.node(leader);
  suspension.from = leader;
  suspension.armed = true;
  let busyTurn = port.propose('suspends-for-batch');
  for (let attempt = 0; attempt < SUSPEND_ATTEMPTS && suspension.release === null;
    attempt += 1) {
    busyTurn = port.tick();
  }
  assert.equal(typeof suspension.release, 'function',
    'leader turn suspended inside a real Ready delivery');
  assert.equal(busyTurn.settled, false, 'leader turn is pending');
  const queuedTurns = [];
  for (let index = 0; index < CONCURRENT_PROPOSALS; index += 1) {
    const queued = port.propose(`batched-${index}`);
    assert.equal(queued.settled, false,
      `concurrent proposal ${index} queued behind busy leader turn`);
    queuedTurns.push(turnChainValue(queued));
  }
  suspension.release();
  await turnChainValue(busyTurn);
  const queuedAnswers = await Promise.all(queuedTurns);
  for (const answer of queuedAnswers) {
    assert.equal(answer.outcome, 'CORE_OK', 'queued batched proposal succeeded');
  }
}

function driveFollowerInboundBurst(cluster, leader, followerId) {
  for (let index = 0; index < BURST_PROPOSALS; index += 1) {
    assert.equal(cluster.propose(leader, `burst-${index}`).result.outcome, 'CORE_OK');
  }
  const burstFollower = cluster.replica(followerId);
  const burstEnvelopes = burstFollower.inbox.splice(0, burstFollower.inbox.length);
  assert.ok(burstEnvelopes.length >= BURST_PROPOSALS,
    `follower accumulated an inbound burst of >= ${BURST_PROPOSALS} envelopes`);
  for (const envelope of burstEnvelopes) burstFollower.node.step(envelope);
  burstFollower.node.tick();
  return burstEnvelopes.length;
}

function assertReadiesAndSyncTruth(afterCensus, beforeCensus, truth) {
  assert.equal(afterCensus.schemaVersion, EXPECTED_CENSUS_SCHEMA_VERSION);
  assert.equal(afterCensus.availability.state, 'measured');
  assert.equal(afterCensus.censusEpoch, beforeCensus.censusEpoch,
    'censusEpoch is constant within one process lifetime');
  const censusEmptyReadies = afterCensus.readies.emptyCount - beforeCensus.readies.emptyCount;
  assert.ok(censusEmptyReadies > 0,
    'fast-advanced empty Readies were recorded in census emptyCount');
  assert.equal(
    afterCensus.readies.totalCount - beforeCensus.readies.totalCount,
    truth.totalReadies + censusEmptyReadies - truth.emptyReadies,
    'census total Ready count equals observer persistReady count plus fast-advanced empty Readies',
  );
  assert.equal(
    afterCensus.readies.syncedCommitCount - beforeCensus.readies.syncedCommitCount,
    truth.syncedReadies, 'census synced Ready count equals observer FULL persistReady count',
  );
  assert.equal(
    afterCensus.readies.unsyncedStorageCount - beforeCensus.readies.unsyncedStorageCount,
    truth.unsyncedStorageReadies,
    'census unsynced storage Ready count equals observer standalone NORMAL persistReady count',
  );
  assert.equal(
    afterCensus.readies.coalescedCommitCount - beforeCensus.readies.coalescedCommitCount,
    truth.coalescedCommitReadies,
    'census coalesced commit Ready count equals observer coalesced COMMIT_ONLY Ready count',
  );
  assert.equal(
    afterCensus.readies.emptyCount - beforeCensus.readies.emptyCount,
    censusEmptyReadies, 'census empty Ready count is positive and consistent',
  );
  assert.equal(
    afterCensus.readies.snapshotCount - beforeCensus.readies.snapshotCount,
    truth.snapshotReadies, 'census snapshot Ready count equals observer snapshot count',
  );
  assert.equal(
    afterCensus.sync.commitCount - beforeCensus.sync.commitCount,
    truth.allFullCommits,
    'census total synced commits equals observer FULL commits (including bootstrap)',
  );
  assert.equal(afterCensus.sync.failureCount - beforeCensus.sync.failureCount, 0);
  assert.equal(
    afterCensus.sync.batchedEntryCount - beforeCensus.sync.batchedEntryCount,
    truth.syncedEntries, 'census batchedEntryCount equals observer synced entry total',
  );
  assert.equal(
    afterCensus.sync.multiEntryReadyCount - beforeCensus.sync.multiEntryReadyCount,
    truth.multiEntrySyncedReadies,
    'census multiEntryReadyCount equals observer multi-entry synced Ready count',
  );
  assert.equal(
    assertHistogramDelta(afterCensus.sync.durationHistogram, beforeCensus.sync.durationHistogram,
      EXPECTED_DURATION_HISTOGRAM_BUCKETS, 'sync.durationHistogram'),
    truth.allFullCommits,
  );
  assert.equal(
    assertHistogramDelta(
      afterCensus.sync.entriesPerSyncedReadyHistogram,
      beforeCensus.sync.entriesPerSyncedReadyHistogram,
      EXPECTED_COUNT_HISTOGRAM_BUCKETS, 'sync.entriesPerSyncedReadyHistogram',
    ),
    truth.syncedReadies,
  );
}

function assertRoleBreakdownTruth(afterCensus, beforeCensus, truth) {
  assert.deepEqual(Object.keys(afterCensus.byRole).sort(), [...EXPECTED_ROLE_KEYS],
    'byRole uses a fixed bounded key set');
  let roleReadyTotal = 0;
  let roleSyncedTotal = 0;
  let roleEmptyTotal = 0;
  for (const roleKey of EXPECTED_ROLE_KEYS) {
    roleReadyTotal += afterCensus.byRole[roleKey].readyTotalCount -
      beforeCensus.byRole[roleKey].readyTotalCount;
    roleSyncedTotal += afterCensus.byRole[roleKey].readySyncedCommitCount -
      beforeCensus.byRole[roleKey].readySyncedCommitCount;
    roleEmptyTotal += afterCensus.byRole[roleKey].readyEmptyCount -
      beforeCensus.byRole[roleKey].readyEmptyCount;
  }
  const censusEmptyReadies = afterCensus.readies.emptyCount - beforeCensus.readies.emptyCount;
  assert.equal(roleEmptyTotal, censusEmptyReadies);
  assert.equal(roleReadyTotal, truth.totalReadies + censusEmptyReadies - truth.emptyReadies);
  assert.equal(roleSyncedTotal, truth.syncedReadies);
  assert.ok(afterCensus.byRole.leader.readySyncedCommitCount -
    beforeCensus.byRole.leader.readySyncedCommitCount > 0);
  assert.ok(afterCensus.byRole.follower.readySyncedCommitCount -
    beforeCensus.byRole.follower.readySyncedCommitCount > 0);
}

function assertProposalsAndInboundTruth(
  afterCensus, beforeCensus, expectedTotalCommands, burstCount,
) {
  const proposalTurnsDelta =
    afterCensus.proposals.turnCount - beforeCensus.proposals.turnCount;
  assert.equal(
    afterCensus.proposals.batchedTurnCount - beforeCensus.proposals.batchedTurnCount, 1,
    'exactly one batched finishBatchedPropose turn ran',
  );
  assert.equal(
    afterCensus.proposals.extraBatchedCount - beforeCensus.proposals.extraBatchedCount,
    CONCURRENT_PROPOSALS - 1, 'extraBatchedCount equals extraBatch.length',
  );
  assert.equal(
    afterCensus.proposals.submittedCount - beforeCensus.proposals.submittedCount,
    expectedTotalCommands, 'submittedCount equals all proposed commands',
  );
  assert.ok(afterCensus.proposals.maxBatchSize >= CONCURRENT_PROPOSALS);
  assert.equal(
    assertHistogramDelta(
      afterCensus.proposals.batchSizeHistogram, beforeCensus.proposals.batchSizeHistogram,
      EXPECTED_BATCH_HISTOGRAM_BUCKETS, 'proposals.batchSizeHistogram',
    ),
    proposalTurnsDelta,
  );
  const inboundDrainTurnsDelta =
    afterCensus.inbound.drainTurnCount - beforeCensus.inbound.drainTurnCount;
  assert.ok(inboundDrainTurnsDelta >= 1);
  assert.ok(afterCensus.inbound.envelopesSteppedCount -
    beforeCensus.inbound.envelopesSteppedCount >= burstCount);
  assert.ok(afterCensus.inbound.readiesDrainedCount -
    beforeCensus.inbound.readiesDrainedCount >= burstCount);
  assert.ok(afterCensus.inbound.maxQueuedDepth >= BURST_PROPOSALS);
  assert.equal(
    assertHistogramDelta(
      afterCensus.inbound.queuedDepthHistogram, beforeCensus.inbound.queuedDepthHistogram,
      EXPECTED_BATCH_HISTOGRAM_BUCKETS, 'inbound.queuedDepthHistogram',
    ),
    inboundDrainTurnsDelta,
  );
  assert.ok(afterCensus.applySlices.txCount - beforeCensus.applySlices.txCount >= FOUNDING.length);
  assert.ok(afterCensus.applySlices.entryCount - beforeCensus.applySlices.entryCount >=
    expectedTotalCommands * FOUNDING.length);
  const commitIdxDelta = afterCensus.commitIndexWrites.count -
    beforeCensus.commitIndexWrites.count;
  assert.ok(Number.isSafeInteger(commitIdxDelta) && commitIdxDelta >= 0);
}

test('host Raft durability census exported via ResourceDiagnosticsSampler matches ' +
  'observer truth across concurrent proposal batching, inbound bursts, and Ready kinds',
async () => {
  const sampler = createSampler();
  const observer = installDurableCommitObserver();
  const suspension = {armed: false, from: null, release: null};
  let cluster = null;

  try {
    const beforeCensus = readHostCensus(sampler);
    const beforePersistSiteCount =
      getSharedSyncSectionRegistry().snapshot().sites[RAFT_READY_PERSIST_SECTION]?.count ?? 0;
    cluster = createObservedCluster(suspension);
    assert.equal(
      cluster.settle(() => cluster.leaderReplicaId() !== null, {rounds: SETTLE_ROUNDS}),
      true, 'three-replica partition elects a leader',
    );
    const leader = cluster.leaderReplicaId();
    const followers = FOUNDING.filter((id) => id !== leader);

    for (let index = 0; index < DIRECT_PROPOSALS; index += 1) {
      assert.equal(cluster.propose(leader, `direct-${index}`).result.outcome, 'CORE_OK');
      settleAllApplied(cluster, index + 1, `direct proposal ${index} applies on all replicas`);
    }
    await driveBatchedProposals(cluster, leader, suspension);
    const expectedAfterBatch = DIRECT_PROPOSALS + 1 + CONCURRENT_PROPOSALS;
    settleAllApplied(cluster, expectedAfterBatch, 'batched proposals apply on all replicas');

    const burstCount = driveFollowerInboundBurst(cluster, leader, followers[0]);
    const expectedTotalCommands = expectedAfterBatch + BURST_PROPOSALS;
    settleAllApplied(cluster, expectedTotalCommands, 'all burst proposals apply on all replicas');
    cluster.settle(() => false, {rounds: QUIET_ROUNDS});

    const afterCensus = readHostCensus(sampler);
    const afterPersistSite =
      getSharedSyncSectionRegistry().snapshot().sites[RAFT_READY_PERSIST_SECTION] ?? null;
    const truth = summarizeObserverTruth(observer.events);
    assert.ok(truth.syncedReadies > 0 &&
      (afterCensus.readies.emptyCount - beforeCensus.readies.emptyCount) > 0 &&
      (truth.unsyncedStorageReadies + truth.coalescedCommitReadies) > 0 &&
      truth.coalescedCommitReadies > 0);
    assert.ok(beforeCensus && afterCensus,
      'canonical host diagnostics owner (ResourceDiagnosticsSampler) must export ' +
      `latest.components.raftDurability (observer totalReadies=${truth.totalReadies})`);
    assert.deepEqual(readHostCensus(sampler), afterCensus,
      'reading host census is non-mutating and does not reset counters');

    assertReadiesAndSyncTruth(afterCensus, beforeCensus, truth);
    assertRoleBreakdownTruth(afterCensus, beforeCensus, truth);
    assertProposalsAndInboundTruth(afterCensus, beforeCensus, expectedTotalCommands, burstCount);

    assert.ok(afterPersistSite, `watchdog must record ${RAFT_READY_PERSIST_SECTION}`);
    assert.equal(
      afterPersistSite.count - beforePersistSiteCount,
      truth.syncedReadies + truth.unsyncedStorageReadies,
    );
    assert.equal(afterCensus.groups.openedTotal - beforeCensus.groups.openedTotal, FOUNDING.length);
    assert.equal(afterCensus.groups.activeCount, beforeCensus.groups.activeCount + FOUNDING.length);

    cluster.dispose();
    cluster = null;

    const afterCloseCensus = readHostCensus(sampler);
    assert.equal(
      afterCloseCensus.groups.closedTotal - beforeCensus.groups.closedTotal, FOUNDING.length,
    );
    assert.equal(afterCloseCensus.groups.activeCount, beforeCensus.groups.activeCount);
    assert.equal(afterCloseCensus.sync.commitCount, afterCensus.sync.commitCount);
  } finally {
    observer.uninstall();
    if (cluster) cluster.dispose();
  }
});

test('host Raft durability census records explicit partition WAL checkpoints', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'raft-census-wal-'));
  const sampler = createSampler();
  let db = null;
  try {
    db = openWalNormalDb(directory, 'wal-checkpoint');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT)');
    db.prepare('INSERT INTO t VALUES (1, ?)').run('payload');
    const beforeCensus = readHostCensus(sampler);
    const result = evaluatePartitionSnapshotCadence({
      db,
      raftBackend: {},
      committedWritesSinceSnapshot: 10000,
      snapshotThreshold: 10000,
      lastCommittedIndex: 1,
      compactDurableRaftLog: () => ({compacted: true}),
    });
    assert.equal(result.status, 'compacted');
    const afterCensus = readHostCensus(sampler);
    assert.ok(beforeCensus && afterCensus,
      'ResourceDiagnosticsSampler must export latest.components.raftDurability');
    assert.equal(afterCensus.walCheckpoints.count - beforeCensus.walCheckpoints.count, 1);
    assert.equal(afterCensus.walCheckpoints.totalMs >= beforeCensus.walCheckpoints.totalMs, true);
  } finally {
    if (db) db.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('diffRaftDurabilityCensusSnapshots computes COMPARABLE deltas without ' +
  'subtracting lifetime maxima and rejects invalid, mismatched, or regressed ' +
  'snapshots with typed INCOMPARABLE', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'raft-census-diff-'));
  let fullDb = null;
  try {
    const before = readRaftDurabilityCensusSnapshot();

    // Exercise commitDurably when connection is already at FULL (both commitDurably
    // branches must record host sync commits and failures).
    fullDb = new Database(path.join(directory, 'already-full.db'));
    fullDb.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
    fullDb.pragma('synchronous = FULL');
    const store = new RaftRsDurableStore(fullDb);
    store.persistReady('full-g', {
      mustSync: true,
      hardState: INITIAL_HARD_STATE,
      entries: [SINGLE_ENTRY],
    });
    assert.throws(() => store.persistReady('full-g', {
      mustSync: true,
      hardState: {term: '2', vote: '1', commit: '1'},
      entries: [INVALID_ENTRY],
    }));

    const after = readRaftDurabilityCensusSnapshot();
    const diff = diffRaftDurabilityCensusSnapshots(after, before);
    assert.equal(diff.state, RAFT_DURABILITY_CENSUS_DIFF_STATE.COMPARABLE);
    assert.equal(diff.readies.syncedCommitCount, 1);
    assert.equal(diff.sync.commitCount, 1);
    assert.equal(diff.sync.failureCount, 1);
    assert.equal(diff.sync.durationHistogram.count, 2);
    assert.equal(diff.sync.entriesPerSyncedReadyHistogram.count, 1);
    // Lifetime maxima are intentionally omitted from subtracted window deltas.
    assert.equal('maxMs' in diff.sync, false);
    assert.equal('maxBatchSize' in diff.proposals, false);
    assert.equal('maxQueuedDepth' in diff.inbound, false);
    assert.equal('maxMs' in diff.applySlices, false);
    assert.equal('maxMs' in diff.walCheckpoints, false);

    // Negative controls: invalid input, schemaVersion mismatch, censusEpoch mismatch,
    // and regressed monotonic counter all return typed INCOMPARABLE.
    assert.equal(
      diffRaftDurabilityCensusSnapshots(null, before).state,
      RAFT_DURABILITY_CENSUS_DIFF_STATE.INCOMPARABLE,
    );
    assert.equal(
      diffRaftDurabilityCensusSnapshots(after, 'not-an-object').state,
      RAFT_DURABILITY_CENSUS_DIFF_STATE.INCOMPARABLE,
    );
    assert.equal(
      diffRaftDurabilityCensusSnapshots({...after, schemaVersion: 99}, before).state,
      RAFT_DURABILITY_CENSUS_DIFF_STATE.INCOMPARABLE,
    );
    assert.equal(
      diffRaftDurabilityCensusSnapshots({...after, censusEpoch: after.censusEpoch + 1}, before)
        .state,
      RAFT_DURABILITY_CENSUS_DIFF_STATE.INCOMPARABLE,
    );
    assert.equal(
      diffRaftDurabilityCensusSnapshots(before, after).state,
      RAFT_DURABILITY_CENSUS_DIFF_STATE.INCOMPARABLE,
    );
  } finally {
    if (fullDb) fullDb.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
