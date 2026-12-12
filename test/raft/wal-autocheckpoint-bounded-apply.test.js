/**
 * Track A Witness 1: WAL autocheckpoint isolation, incremental auto_vacuum,
 * single-flight off-thread passive WAL checkpointing, byte/wall-time bounded
 * committed-entry apply slicing, single-pass entry decoding, and Raft
 * sync-section watchdog attribution.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import {test} from '../../src/test-helpers/tap.js';
import {SQLiteStore} from '../../src/storage/sqlite-store.js';
import {openWasmServiceDatabase} from
  '../../src/wasm-service/wasm-service-consensus-port.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {
  APPLY_SLICE_YIELD_BUDGET_MS,
  MAX_NORMAL_APPLY_SLICE,
  MAX_NORMAL_APPLY_SLICE_BYTES,
  WAL_CHECKPOINT_THRESHOLD_BYTES,
  applyCommittedEntrySliceTransaction,
  applyCommittedEntrySlices,
  createReplicaWalCheckpointController,
  decodeCommittedEntrySlice,
  nextCommittedEntrySlice,
} from '../../src/raft/raft-rs-application-transaction-owner.js';
import {
  RAFT_RS_ENTRY_TYPE,
} from '../../src/raft/raft-rs-ready-loop-constants.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {
  encodeProposal,
} from '../../src/raft/raft-rs-proposal-codec.js';
import {
  foldDecodedCommandsMaxHlc,
} from '../../src/raft/raft-rs-snapshot-witness.js';
import {
  SNAPSHOT_WORKER_TASK,
  runSingleWriterIncrementalVacuumAsync,
  runSnapshotWorkerTask,
} from '../../src/raft/snapshot-io-worker.js';
import {
  RAFT_COMMITTED_ENTRY_APPLY_MODE,
  RAFT_OPERATION_PORT_REQUEST,
} from '../../src/raft/raft-operation-port-request.js';
import {
  awaitPortBackgroundMaintenanceIdle,
  createRaftRsOperationPort,
} from '../../src/raft/raft-rs-operation-port.js';
import {genesisStamp} from
  '../../src/raft/raft-committed-membership-stamp.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {RealTimeSource, VirtualTimeSource} from '../../src/time/time-source.js';
import {
  RAFT_CHURN_SYNC_SECTION,
  trackRaftAfterCommitEffects,
  trackRaftPropose,
  trackRaftPutCommitIndex,
  trackRaftStep,
} from '../../src/diagnostics/raft-churn-sync-sections.js';
import {
  getSharedSyncSectionRegistry,
} from '../../src/diagnostics/event-loop-gap-watchdog.js';
import {
  readRaftDurabilityCensusSnapshot,
} from '../../src/diagnostics/raft-durability-census.js';
import {
  RAFT_RS_TABLE,
} from '../../src/raft/raft-rs-durable-store-constants.js';

const AUTO_VACUUM_INCREMENTAL_MODE = 2;
const SYNCHRONOUS_NORMAL_MODE = 1;
const JOURNAL_MODE_WAL = 'wal';

function mkTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.teardown(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function encodeBase64Command(command) {
  return Buffer.from(encodeProposal(command)).toString('base64');
}

function readDbPragmas(db) {
  return {
    autoVacuum: db.pragma('auto_vacuum', {simple: true}),
    journalMode: String(db.pragma('journal_mode', {simple: true})).toLowerCase(),
    synchronous: db.pragma('synchronous', {simple: true}),
    walAutocheckpoint: db.pragma('wal_autocheckpoint', {simple: true}),
  };
}

test('SQLiteStore, PartitionService, and WASM service DBs disable main-loop ' +
  'wal_autocheckpoint and enable incremental auto_vacuum on fresh DBs',
async (t) => {
  const dir = mkTmpDir(t, 'track-a-pragmas-');

  // 1. SQLiteStore fresh DB
  const storePath = path.join(dir, 'sqlite-store.db');
  const store = new SQLiteStore({
    dbPath: storePath,
    tableName: 'items',
    schema: {columns: [{name: 'id', type: 'INTEGER', primaryKey: true}]},
  });
  store.initialize();
  t.teardown(() => store.close());
  t.same(readDbPragmas(store.getDatabase()), {
    autoVacuum: AUTO_VACUUM_INCREMENTAL_MODE,
    journalMode: JOURNAL_MODE_WAL,
    synchronous: SYNCHRONOUS_NORMAL_MODE,
    walAutocheckpoint: 0,
  }, 'SQLiteStore sets auto_vacuum=INCREMENTAL and wal_autocheckpoint=0');

  // Negative control: reopening an existing legacy NONE auto_vacuum DB succeeds
  // and still disables main-loop wal_autocheckpoint.
  const legacyPath = path.join(dir, 'legacy-none.db');
  const legacySeed = new Database(legacyPath);
  legacySeed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
  legacySeed.close();
  const reopened = new SQLiteStore({dbPath: legacyPath});
  reopened.initialize();
  t.teardown(() => reopened.close());
  t.equal(reopened.getDatabase().pragma('wal_autocheckpoint', {simple: true}), 0,
    'reopening existing DB still disables wal_autocheckpoint cleanly');

  // 2. WASM service replica DB
  const wasmPath = path.join(dir, 'wasm', 'svc-r1.db');
  const wasmReplica = {dbPath: wasmPath, db: null};
  const wasmDb = openWasmServiceDatabase(wasmReplica);
  t.teardown(() => {
    if (wasmDb.open) wasmDb.close();
  });
  t.same(readDbPragmas(wasmDb), {
    autoVacuum: AUTO_VACUUM_INCREMENTAL_MODE,
    journalMode: JOURNAL_MODE_WAL,
    synchronous: SYNCHRONOUS_NORMAL_MODE,
    walAutocheckpoint: 0,
  }, 'WASM replica DB sets auto_vacuum=INCREMENTAL and wal_autocheckpoint=0');

  // 3. PartitionService replica DB
  const partPath = path.join(dir, 'part-r1.db');
  const partition = new PartitionService({
    partitionId: 'items-p1',
    tableId: 'tbl-items',
    tableName: 'items',
    replicaId: 'items-p1-r1',
    replicaIds: ['items-p1-r1'],
    bootstrapMembership: genesisStamp(['items-p1-r1'], {'items-p1-r1': 'node-1'}),
    nodeId: 'node-1',
    dbPath: partPath,
    schema: {columns: [{name: 'id', type: 'INTEGER', primaryKey: true}]},
    suppressLifecycleLogs: true,
  });
  await partition.initialize();
  t.teardown(() => partition.shutdown());
  t.same(readDbPragmas(partition.db), {
    autoVacuum: AUTO_VACUUM_INCREMENTAL_MODE,
    journalMode: JOURNAL_MODE_WAL,
    synchronous: SYNCHRONOUS_NORMAL_MODE,
    walAutocheckpoint: 0,
  }, 'PartitionService sets auto_vacuum=INCREMENTAL and wal_autocheckpoint=0');
});

test('createReplicaWalCheckpointController runs single-flight off-thread ' +
  'WAL_CHECKPOINT_PASSIVE above threshold and cancels cleanly on close',
async (t) => {
  const dir = mkTmpDir(t, 'track-a-wal-ckpt-');
  const dbPath = path.join(dir, 'replica.db');
  const db = new Database(dbPath);
  t.teardown(() => {
    if (db.open) db.close();
  });
  db.pragma('auto_vacuum = INCREMENTAL');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('wal_autocheckpoint = 0');
  db.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, body TEXT)');

  // Grow WAL past 64 KiB without main-loop autocheckpoint.
  const insert = db.prepare('INSERT INTO blobs (id, body) VALUES (?, ?)');
  const payload = 'x'.repeat(8192);
  db.transaction(() => {
    for (let i = 1; i <= 20; i += 1) insert.run(i, payload);
  })();
  const walSizeBefore = fs.statSync(`${dbPath}-wal`).size;
  t.ok(walSizeBefore > 64 * 1024, 'WAL grew on disk with wal_autocheckpoint=0');

  // 1. Real worker WAL_CHECKPOINT_PASSIVE execution + durability census recording.
  const censusBefore = readRaftDurabilityCensusSnapshot();
  const workerDispatches = [];
  let maxConcurrent = 0;
  let active = 0;
  let doneResolve;
  const donePromise = new Promise((resolve) => {
    doneResolve = resolve;
  });
  const controller = createReplicaWalCheckpointController({
    db,
    thresholdBytes: 64 * 1024,
    runWalCheckpoint: async (taskPayload) => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      workerDispatches.push(taskPayload);
      try {
        const res = await runSnapshotWorkerTask(
          SNAPSHOT_WORKER_TASK.WAL_CHECKPOINT_PASSIVE,
          taskPayload,
        );
        return res;
      } finally {
        active -= 1;
        doneResolve();
      }
    },
  });
  t.teardown(() => controller.close());

  // Below threshold: zero worker calls.
  controller.observePersistedReady({
    entries: [{data: 'a'.repeat(1024)}],
  });
  await new Promise((resolve) => setImmediate(resolve));
  t.equal(workerDispatches.length, 0, 'below threshold does not dispatch worker');

  // Burst past threshold: single-flight ensures maxConcurrent === 1.
  const bigEntry = {data: 'b'.repeat(70 * 1024)};
  controller.observePersistedReady({entries: [bigEntry]});
  controller.observePersistedReady({entries: [bigEntry]});
  controller.observePersistedReady({entries: [bigEntry]});
  await donePromise;
  await new Promise((resolve) => setTimeout(resolve, 25));

  t.equal(maxConcurrent, 1, 'WAL checkpointing is strictly single-flight');
  t.ok(workerDispatches.length >= 1, 'off-thread WAL_CHECKPOINT_PASSIVE ran');
  t.equal(workerDispatches[0].allowTruncate, false,
    'periodic checkpoint uses non-blocking PASSIVE mode');
  const censusAfter = readRaftDurabilityCensusSnapshot();
  t.ok(
    censusAfter.walCheckpoints.count > censusBefore.walCheckpoints.count &&
    censusAfter.walCheckpoints.checkpointedPages > censusBefore.walCheckpoints.checkpointedPages,
    'off-thread passive WAL checkpoint recorded checkpointed pages in census',
  );

  // 2. Shutdown cancellation before stat resolves -> zero worker dispatches.
  let releaseStat;
  let workerCalledAfterClose = 0;
  const closingController = createReplicaWalCheckpointController({
    db,
    thresholdBytes: 1024,
    statWal: () => new Promise((resolve) => {
      releaseStat = () => resolve({size: 1024 * 1024});
    }),
    runWalCheckpoint: async () => {
      workerCalledAfterClose += 1;
      return {passive: {busy: 0, log: 1, checkpointed: 1}, passiveDurationMs: 1};
    },
  });
  closingController.observePersistedReady({entries: [{data: 'z'.repeat(2048)}]});
  closingController.close();
  releaseStat();
  await new Promise((resolve) => setImmediate(resolve));
  t.equal(workerCalledAfterClose, 0,
    'close() cancels checkpoint dispatch before worker runs');

  // 3. Shutdown while worker is in-flight: whenIdle() awaits worker settlement
  // before returning and suppresses late close-race errors cleanly (B2 defense).
  let failWorker;
  const inFlightClosing = createReplicaWalCheckpointController({
    db,
    thresholdBytes: 1024,
    statWal: async () => ({size: 1024 * 1024}),
    runWalCheckpoint: () => new Promise((_resolve, reject) => {
      failWorker = () => reject(new Error('SQLITE_CANTOPEN after teardown'));
    }),
  });
  inFlightClosing.observePersistedReady({entries: [{data: 'z'.repeat(2048)}]});
  await new Promise((resolve) => setImmediate(resolve));
  inFlightClosing.close();
  let idleResolved = false;
  const idleWait = inFlightClosing.whenIdle().then(() => {
    idleResolved = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  t.equal(idleResolved, false, 'whenIdle() waits while off-thread WAL checkpoint is still running');
  failWorker();
  await idleWait;
  t.equal(idleResolved, true, 'whenIdle() resolves once in-flight worker settles');
  t.equal(inFlightClosing.stats().inFlight, false, 'inFlight cleared after whenIdle()');
  t.equal(inFlightClosing.stats().suppressedClosedErrorCount, 1,
    'late error after close() is contained without unhandled rejection');

  // 3b. persistCheckInterval hit while inFlight triggers stat recheck in finally (NB3).
  let statCalls = 0;
  let releaseFirstCheckpoint;
  const recheckCtrl = createReplicaWalCheckpointController({
    db,
    thresholdBytes: 10_000,
    persistCheckInterval: 2,
    statWal: async () => {
      statCalls += 1;
      return {size: statCalls === 1 ? 20_000 : 100};
    },
    runWalCheckpoint: () => new Promise((resolve) => {
      releaseFirstCheckpoint = () =>
        resolve({passive: {busy: 0, log: 1, checkpointed: 1}, passiveDurationMs: 1});
    }),
  });
  t.teardown(() => recheckCtrl.close());
  recheckCtrl.observePersistedReady({entries: [{data: 'a'.repeat(10_000)}]});
  await new Promise((resolve) => setImmediate(resolve));
  recheckCtrl.observePersistedReady({entries: [{data: 'b'}]});
  recheckCtrl.observePersistedReady({entries: [{data: 'c'}]});
  releaseFirstCheckpoint();
  await recheckCtrl.whenIdle();
  await new Promise((resolve) => setImmediate(resolve));
  await recheckCtrl.whenIdle();
  t.equal(statCalls, 2, 'persistCheckInterval while in-flight re-runs statWal after settle');

  // 4. Inert on :memory: DBs + default 4 MiB constant check.
  t.equal(WAL_CHECKPOINT_THRESHOLD_BYTES, 4 * 1024 * 1024);
  const memDb = new Database(':memory:');
  t.teardown(() => memDb.close());
  let memWorkerCalls = 0;
  const memCtrl = createReplicaWalCheckpointController({
    db: memDb,
    thresholdBytes: 1,
    runWalCheckpoint: async () => {
      memWorkerCalls += 1;
    },
  });
  memCtrl.observePersistedReady({entries: [{data: 'x'.repeat(1024)}]});
  await new Promise((resolve) => setImmediate(resolve));
  t.equal(memWorkerCalls, 0, ':memory: DB never schedules file WAL checkpoint');
});

test('nextCommittedEntrySlice enforces 256 KiB byte budget while admitting ' +
  'oversized single entries, and applyCommittedEntrySlices yields at >=16ms',
async (t) => {
  t.equal(MAX_NORMAL_APPLY_SLICE, 64);
  t.equal(MAX_NORMAL_APPLY_SLICE_BYTES, 256 * 1024);
  t.equal(APPLY_SLICE_YIELD_BUDGET_MS, 16);

  const normalEntry = (index, bytes) => ({
    index: String(index),
    term: '1',
    entryType: RAFT_RS_ENTRY_TYPE.NORMAL,
    data: 'a'.repeat(bytes),
  });
  const entries = [
    normalEntry(1, 100 * 1024),
    normalEntry(2, 100 * 1024),
    normalEntry(3, 100 * 1024), // 300 KiB > 256 KiB -> new slice
    normalEntry(4, 300 * 1024), // single oversized entry -> admitted alone
    normalEntry(5, 16),
    {index: '6', term: '1', entryType: RAFT_RS_ENTRY_TYPE.CONF_CHANGE, data: ''},
    normalEntry(7, 16),
  ];

  const slicedIndices = [];
  for (let offset = 0; offset < entries.length;) {
    const slice = nextCommittedEntrySlice(entries, offset);
    slicedIndices.push(slice.map((entry) => entry.index));
    offset += slice.length;
  }
  t.same(slicedIndices, [['1', '2'], ['3'], ['4'], ['5'], ['6'], ['7']],
    'byte budget caps multi-entry slices at 256 KiB and isolates >256 KiB and conf changes');

  t.throws(() => nextCommittedEntrySlice(entries, 0, 64, 0), RangeError,
    'rejects non-positive maxSliceBytes');

  // Synchronous fast path when elapsed < 16 ms: stays settledTurn.
  let fakeNow = 100;
  const syncSlices = [];
  const syncTurn = applyCommittedEntrySlices({
    entries: [normalEntry(1, 10), normalEntry(2, 10), normalEntry(3, 10)],
    maxNormalSlice: 1,
    maxSliceBytes: 256 * 1024,
    maxTurnMs: 16,
    now: () => fakeNow,
    applySlice: (slice) => {
      syncSlices.push(slice[0].index);
      fakeNow += 2;
      return {ok: true};
    },
    onComplete: () => ({outcome: 'core-ok'}),
  });
  t.equal(syncTurn.settled, true, 'sub-16ms multi-slice burst finishes synchronously');
  t.same(syncSlices, ['1', '2', '3']);

  // Yield path when elapsed >= 16 ms: macrotask timer runs BEFORE next slice.
  fakeNow = 1000;
  const timeline = [];
  let yieldCount = 0;
  let resumedGuardChecks = 0;
  const asyncTurn = applyCommittedEntrySlices({
    entries: [normalEntry(1, 10), normalEntry(2, 10), normalEntry(3, 10)],
    maxNormalSlice: 1,
    maxSliceBytes: 256 * 1024,
    maxTurnMs: 16,
    now: () => fakeNow,
    yieldTurn: () => {
      yieldCount += 1;
      return new Promise((resolve) => setImmediate(() => {
        timeline.push('macrotask-tick');
        resolve();
      }));
    },
    beforeResumedSlice: (resume) => {
      resumedGuardChecks += 1;
      return resume();
    },
    applySlice: (slice) => {
      timeline.push(`slice-${slice[0].index}`);
      fakeNow += 20;
      return {ok: true};
    },
    onComplete: () => ({outcome: 'core-ok'}),
  });
  t.equal(asyncTurn.settled, false, 'elapsed >= 16ms yields a pendingTurn between slices');
  const outcome = await turnChainValue(asyncTurn);
  t.equal(outcome.outcome, 'core-ok');
  t.equal(yieldCount, 2, 'yielded between slices 1->2 and 2->3');
  t.equal(resumedGuardChecks, 2, 'resumed slices re-checked beforeResumedSlice');
  t.same(timeline, [
    'slice-1', 'macrotask-tick', 'slice-2', 'macrotask-tick', 'slice-3',
  ], 'intervening macrotask work ran between slices');

  // Negative control: a small non-bulk [ConfChange, Normal] Ready stays
  // synchronous even when a slow fsync pushes elapsed time past 16 ms.
  let controlNow = 5000;
  let controlYields = 0;
  const controlApplied = [];
  const controlTurn = applyCommittedEntrySlices({
    entries: [
      {index: '10', term: '2', entryType: RAFT_RS_ENTRY_TYPE.CONF_CHANGE, data: ''},
      normalEntry(11, 32),
    ],
    maxNormalSlice: MAX_NORMAL_APPLY_SLICE,
    maxSliceBytes: MAX_NORMAL_APPLY_SLICE_BYTES,
    maxTurnMs: 16,
    now: () => controlNow,
    yieldTurn: () => {
      controlYields += 1;
      return Promise.resolve();
    },
    applySlice: (slice) => {
      controlApplied.push(slice.map((entry) => entry.index));
      controlNow += 25;
      return {ok: true};
    },
    onComplete: () => ({outcome: 'core-ok'}),
  });
  t.equal(controlTurn.settled, true,
    'small non-bulk [ConfChange, Normal] Ready stays synchronous past 16ms fsync jitter');
  t.equal(controlYields, 0, 'zero spurious macrotask yields on small control Ready');
  t.same(controlApplied, [['10'], ['11']]);
});

test('single-pass entry decoding avoids double JSON.parse, folds max HLC, ' +
  'fails closed on corrupt JSON, and records Raft sync-section watchdog tags',
async (t) => {
  // 1. Single-pass decode + HLC folding + corrupt payload fail-closed.
  const db = new Database(':memory:');
  t.teardown(() => db.close());
  const store = new RaftRsDurableStore(db);
  const groupId = 'single-decode-group';
  const slice = [
    {
      index: '1', term: '1', entryType: RAFT_RS_ENTRY_TYPE.NORMAL,
      data: encodeBase64Command({op: 'put', id: 1, timestamp: '1000-1-n1'}),
    },
    {
      index: '2', term: '1', entryType: RAFT_RS_ENTRY_TYPE.NORMAL,
      data: encodeBase64Command({op: 'put', id: 2, timestamp: '2000-5-n2'}),
    },
  ];
  store.appendEntries(groupId, slice);

  let jsonParseCalls = 0;
  const origJsonParse = JSON.parse;
  JSON.parse = (...args) => {
    jsonParseCalls += 1;
    return origJsonParse(...args);
  };
  let decodedEntries;
  let maxHlc;
  const appliedCommands = [];
  try {
    decodedEntries = decodeCommittedEntrySlice(slice);
    maxHlc = foldDecodedCommandsMaxHlc(decodedEntries);
    store.withAppliedSliceMaxHlc(groupId, 0n, 2n, maxHlc, () =>
      applyCommittedEntrySliceTransaction({
        store, groupId, entries: slice, decodedEntries,
        confState: {voters: ['1']}, membershipGenerationIndex: '0',
        applyCommittedEntry: (_bytes, {decodedCommand, decodeError}) => {
          if (decodeError) throw decodeError;
          appliedCommands.push(decodedCommand);
        },
      }));
  } finally {
    JSON.parse = origJsonParse;
  }
  t.equal(jsonParseCalls, 2,
    'JSON.parse runs exactly ONCE per entry across HLC folding and apply');
  t.equal(maxHlc, '2000-5-n2', 'max HLC folded accurately from decoded slice');
  t.equal(appliedCommands.length, 2, 'both commands applied from pre-decoded objects');
  const appliedRow = db.prepare(
    `SELECT max_committed_hlc FROM ${RAFT_RS_TABLE.APPLIED_STATE} WHERE group_id = ?`,
  ).get(groupId);
  t.equal(appliedRow.max_committed_hlc, '2000-5-n2',
    'durable applied state persisted exact max_committed_hlc');

  // Negative control: corrupt payload still fails closed inside tx without advancing applied_index.
  const corruptSlice = [{
    index: '3', term: '1', entryType: RAFT_RS_ENTRY_TYPE.NORMAL,
    data: Buffer.from('{not-valid-json', 'utf8').toString('base64'),
  }];
  store.appendEntries(groupId, corruptSlice);
  const corruptDecoded = decodeCommittedEntrySlice(corruptSlice);
  t.equal(foldDecodedCommandsMaxHlc(corruptDecoded), null);
  t.throws(() => applyCommittedEntrySliceTransaction({
    store, groupId, entries: corruptSlice, decodedEntries: corruptDecoded,
    confState: {voters: ['1']}, membershipGenerationIndex: '0',
    applyCommittedEntry: (_bytes, {decodeError}) => {
      if (decodeError) throw decodeError;
    },
  }), /undecodable|JSON/iu, 'corrupt payload throws codec error inside transaction');
  const afterCorrupt = db.prepare(
    `SELECT applied_index FROM ${RAFT_RS_TABLE.APPLIED_STATE} WHERE group_id = ?`,
  ).get(groupId);
  t.equal(String(afterCorrupt.applied_index), '2',
    'corrupt entry rolled back without advancing applied_index');

  // 2. Watchdog sync-section attribution on real operation port + wrapper helpers.
  const registry = getSharedSyncSectionRegistry();
  const countOf = (site) => registry.sites.get(site)?.count ?? 0;

  const beforeStep = countOf(RAFT_CHURN_SYNC_SECTION.RAFT_STEP);
  const beforeCommitIdx = countOf(RAFT_CHURN_SYNC_SECTION.RAFT_PUT_COMMIT_INDEX);
  trackRaftPropose(() => 1);
  trackRaftStep(() => 2);
  trackRaftPutCommitIndex(() => 3);
  trackRaftAfterCommitEffects(() => 4);
  t.ok(countOf(RAFT_CHURN_SYNC_SECTION.RAFT_STEP) > beforeStep,
    'raft_step sync section increments watchdog counter');
  t.ok(countOf(RAFT_CHURN_SYNC_SECTION.RAFT_PUT_COMMIT_INDEX) > beforeCommitIdx,
    'raft_put_commit_index sync section increments watchdog counter');

  // Live single-replica port: prove raft_propose & raft_after_commit_effects fire
  // and JSON.parse runs once per proposal.
  const portDb = new Database(':memory:');
  t.teardown(() => portDb.close());
  const beforePropose = countOf(RAFT_CHURN_SYNC_SECTION.RAFT_PROPOSE);
  const beforeEffects = countOf(RAFT_CHURN_SYNC_SECTION.RAFT_AFTER_COMMIT_EFFECTS);
  let effectsRan = 0;
  const port = createRaftRsOperationPort({
    [RAFT_OPERATION_PORT_REQUEST.GROUP_ID]: 'watchdog-port-group',
    [RAFT_OPERATION_PORT_REQUEST.PEER_ID]: 'r1',
    [RAFT_OPERATION_PORT_REQUEST.PEER_ADDRESS]: 'n1/partition/r1',
    [RAFT_OPERATION_PORT_REQUEST.BOOTSTRAP_PEER_IDS]: ['r1'],
    [RAFT_OPERATION_PORT_REQUEST.BOOTSTRAP_MEMBERSHIP]: genesisStamp(['r1'], {r1: 'n1'}),
    [RAFT_OPERATION_PORT_REQUEST.DURABLE_STORAGE]: portDb,
    [RAFT_OPERATION_PORT_REQUEST.TIMING]: {
      heartbeatMs: 50, electionMinMs: 150, electionMaxMs: 300, tickIntervalMs: 10,
    },
    [RAFT_OPERATION_PORT_REQUEST.DEFER_ELECTION]: true,
    [RAFT_OPERATION_PORT_REQUEST.SEND_TO_PEER]: async () => ({acknowledged: true}),
    [RAFT_OPERATION_PORT_REQUEST.RESOLVE_PEER_ADDRESS]: () => 'n1/partition/r1',
    [RAFT_OPERATION_PORT_REQUEST.APPLY_COMMITTED_ENTRY]: ({effects}) => {
      effects.afterCommit.push(() => {
        effectsRan += 1;
      });
    },
    [RAFT_OPERATION_PORT_REQUEST.APPLY_COMMITTED_ENTRY_MODE]:
      RAFT_COMMITTED_ENTRY_APPLY_MODE.SYNCHRONOUS,
  });
  t.teardown(async () => {
    port.close();
    await awaitPortBackgroundMaintenanceIdle(port);
  });
  await turnChainValue(port.campaign());

  let portParseCalls = 0;
  JSON.parse = (...args) => {
    portParseCalls += 1;
    return origJsonParse(...args);
  };
  try {
    await turnChainValue(port.propose({op: 'write', id: 42, timestamp: '3000-1-n1'}));
  } finally {
    JSON.parse = origJsonParse;
  }

  t.equal(effectsRan, 1, 'afterCommit effect executed');
  t.equal(portParseCalls, 1, 'real port decoded committed proposal exactly ONCE');
  t.ok(countOf(RAFT_CHURN_SYNC_SECTION.RAFT_PROPOSE) > beforePropose,
    'real port propose tagged raft_propose in watchdog');
  t.ok(countOf(RAFT_CHURN_SYNC_SECTION.RAFT_AFTER_COMMIT_EFFECTS) > beforeEffects,
    'real port commit effects tagged raft_after_commit_effects in watchdog');
});

test('a bulk committed apply slice yields through its elapsed-time clock', async (t) => {
  const clock = new VirtualTimeSource();
  class ReplicaClock extends RealTimeSource {
    now() {
      return clock.now();
    }

    setTimeout(callback, delayMs) {
      return clock.setTimeout(callback, delayMs);
    }
  }
  const applied = [];
  const entries = ['1', '2'].map((index) => ({
    index, term: '1', entryType: RAFT_RS_ENTRY_TYPE.NORMAL, data: 'a',
  }));
  const turn = applyCommittedEntrySlices({
    entries,
    maxNormalSlice: 1,
    clockSource: new ReplicaClock(),
    applySlice: ([entry]) => {
      applied.push(entry.index);
      clock.advance(20);
      return {ok: true};
    },
    onComplete: () => applied.length,
  });
  t.equal(turn.settled, false);
  t.same(applied, ['1']);
  t.equal(clock.pendingTimerCount(), 1, 'the second committed apply chunk waits on the group clock');
  clock.advance(0);
  t.equal(await turnChainValue(turn), 2);
  t.same(applied, ['1', '2']);

  const nativeOrder = await new Promise((resolve, reject) => {
    fs.stat(os.tmpdir(), (error) => {
      if (error) {
        reject(error);
        return;
      }
      const observed = [];
      let nowMs = 0;
      setTimeout(() => {
        observed.push('timers phase');
        resolve(observed);
      }, 0);
      turnChainValue(applyCommittedEntrySlices({
        entries,
        maxNormalSlice: 1,
        now: () => nowMs,
        applySlice: ([entry]) => {
          observed.push(entry.index);
          nowMs += 20;
          return {ok: true};
        },
        onComplete: () => undefined,
      })).catch(reject);
    });
  });
  t.same(nativeOrder, ['1', '2', 'timers phase'], 'native apply resumes in the Node check phase');
});

test('single-writer WAL maintenance + BEGIN IMMEDIATE prevents SQLITE_BUSY and ' +
  'SQLITE_BUSY_SNAPSHOT under concurrent off-thread WAL_CHECKPOINT_PASSIVE',
async (t) => {
  const dir = mkTmpDir(t, 'track-a-single-writer-wal-');
  const dbPath = path.join(dir, 'replica.db');
  const db = new Database(dbPath);
  t.teardown(() => {
    if (db.open) db.close();
  });
  db.pragma('auto_vacuum = INCREMENTAL');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('wal_autocheckpoint = 0');
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT)');

  const store = new RaftRsDurableStore(db);
  const insert = db.prepare('INSERT OR REPLACE INTO items (id, body) VALUES (?, ?)');
  const readCount = db.prepare('SELECT COUNT(*) AS n FROM items');
  const payload = 'v'.repeat(4096);

  // Seed & delete to create real freelist pages for single-writer vacuum.
  store.transaction(() => {
    for (let i = 1; i <= 200; i += 1) insert.run(i, payload);
  });
  store.transaction(() => {
    db.prepare('DELETE FROM items WHERE id <= 150').run();
  });
  const freelistBefore = db.pragma('freelist_count', {simple: true});
  t.ok(freelistBefore > 0, 'deleted rows produced reclaimable freelist pages');

  const clock = new VirtualTimeSource();
  const ownedVacuum = runSingleWriterIncrementalVacuumAsync(db, {
    pageBudget: 1, maxSteps: 2, timeSource: clock,
  });
  const freelistAfterFirstStep = db.pragma('freelist_count', {simple: true});
  t.ok(freelistAfterFirstStep < freelistBefore && freelistAfterFirstStep > 0,
    'one real incremental vacuum step leaves work on the replica freelist');
  t.equal(clock.pendingTimerCount(), 1, 'another vacuum step waits on the replica clock');
  clock.advance(0);
  const ownedVacuumResult = await ownedVacuum;
  t.equal(ownedVacuumResult.steps, 2);
  t.ok(ownedVacuumResult.remainingFreelistPages < freelistAfterFirstStep);

  // Hammer RaftRsDurableStore.transaction (SELECT-then-INSERT inside tx)
  // concurrently with off-thread WAL_CHECKPOINT_PASSIVE (allowTruncate=true).
  let busyErrors = 0;
  let workerRunning = true;
  const workerLoop = (async () => {
    for (let round = 0; round < 6; round += 1) {
      await runSnapshotWorkerTask(SNAPSHOT_WORKER_TASK.WAL_CHECKPOINT_PASSIVE, {
        sourceDbPath: dbPath,
        allowTruncate: true,
      });
      await runSingleWriterIncrementalVacuumAsync(db, {pageBudget: 64, maxSteps: 2});
    }
    workerRunning = false;
  })();

  let txCount = 0;
  while (workerRunning || txCount < 40) {
    txCount += 1;
    try {
      store.transaction(() => {
        readCount.get();
        insert.run(200 + txCount, payload);
      });
    } catch (error) {
      if (String(error?.code || '').startsWith('SQLITE_BUSY')) {
        busyErrors += 1;
      } else {
        throw error;
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  await workerLoop;

  t.equal(busyErrors, 0,
    'zero SQLITE_BUSY or SQLITE_BUSY_SNAPSHOT during concurrent off-thread WAL checkpoint + vacuum');
  const freelistAfter = db.pragma('freelist_count', {simple: true});
  t.ok(freelistAfter < freelistBefore,
    'single-writer bounded incremental_vacuum reclaimed freelist pages safely');
});
