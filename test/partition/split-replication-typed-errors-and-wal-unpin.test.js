import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import Database from 'better-sqlite3';

import {VirtualTimeSource} from '../../src/time/time-source.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {
  removeReplicaStorageArtifacts,
  replicaStorageArtifactsAbsent,
} from '../../src/node/replica-storage-artifacts.js';
import {WORKFLOW_FAMILY} from '../../src/partition/partition-constants.js';
import {withFoundingStamp} from './partition-founding-stamp.js';
import {
  REPLICATION_FAILURE_REASON,
  assertSourceReplicationActive,
} from '../../src/partition/partition-replication-error.js';
import {
  openDetachedSplitSnapshotDatabase,
} from '../../src/partition/partition-split-snapshot-reader.js';
import {
  PARTITION_SERVICE_ERROR_MSG,
} from '../../src/partition/partition-service-constants.js';
import {
  createPartitionServiceSourceReplicationStartMethods,
} from '../../src/partition/partition-service-source-replication-start-methods.js';

test('Bug 1A: assertSourceReplicationActive emits distinct typed errors instead of metadata-required', () => {
  for (const family of [WORKFLOW_FAMILY.SPLIT, WORKFLOW_FAMILY.MERGE]) {
    assert.throws(
      () => assertSourceReplicationActive(
        {isShutdown: true, initialized: true, role: RAFT_ROLE.LEADER},
        {},
        family,
        RAFT_ROLE.LEADER,
      ),
      (error) => {
        assert.equal(error.reasonCode, REPLICATION_FAILURE_REASON.SERVICE_SHUTTING_DOWN);
        assert.notEqual(
          error.message, PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_STATE_REQUIRED,
        );
        assert.notEqual(
          error.message, PARTITION_SERVICE_ERROR_MSG.MERGE_REPLICATION_STATE_REQUIRED,
        );
        return true;
      },
    );

    assert.throws(
      () => assertSourceReplicationActive(
        {isShutdown: false, initialized: true, role: RAFT_ROLE.FOLLOWER},
        {},
        family,
        RAFT_ROLE.LEADER,
      ),
      (error) => {
        assert.equal(error.reasonCode, REPLICATION_FAILURE_REASON.LEADERSHIP_LOST);
        assert.match(error.message, /lost leadership/iu);
        return true;
      },
    );

    assert.throws(
      () => assertSourceReplicationActive(
        {isShutdown: false, initialized: true, role: RAFT_ROLE.LEADER},
        {quiesced: true, terminal: false},
        family,
        RAFT_ROLE.LEADER,
      ),
      (error) => {
        assert.equal(error.reasonCode, REPLICATION_FAILURE_REASON.WORKFLOW_TERMINAL_OR_QUIESCED);
        assert.match(error.message, /terminal or quiesced/iu);
        return true;
      },
    );
  }
});

test('Bug 1A: waitForSplitReplicationStart preserves typed start rejection reason', async () => {
  const methods = createPartitionServiceSourceReplicationStartMethods();
  const handle = {
    authorized: false,
    quiesced: false,
    terminal: false,
    runPromise: null,
    startPromise: Promise.resolve({
      success: false,
      error: 'Partition split replication start refused: mirror custody reservation denied',
      reasonCode: REPLICATION_FAILURE_REASON.CUSTODY_RESERVATION_REFUSED,
    }),
  };
  const service = {
    isShutdown: false,
    role: RAFT_ROLE.LEADER,
    splitReplication: handle,
  };

  const result = await methods.waitForSplitReplicationStart.call(service, handle);
  assert.equal(result.success, false);
  assert.equal(result.reasonCode, REPLICATION_FAILURE_REASON.CUSTODY_RESERVATION_REFUSED);
  assert.match(result.error, /custody reservation denied/iu);
});

test('Bug 1B: detached snapshot copy unpins SQLite WAL while preserving exact point-in-time rows', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-split-snap-'));
  const dbPath = path.join(tmpDir, 'source.db');
  const liveDb = new Database(dbPath);
  try {
    liveDb.pragma('journal_mode = WAL');
    liveDb.pragma('wal_autocheckpoint = 0');
    liveDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val INTEGER NOT NULL, payload TEXT)');
    const insert = liveDb.prepare('INSERT INTO items (id, val, payload) VALUES (?, ?, ?)');
    liveDb.transaction(() => {
      for (let i = 1; i <= 500; i += 1) {
        insert.run(i, i, `row-${i}`);
      }
    })();

    // Pin snapshot synchronously at the barrier BEFORE concurrent live mutations.
    const snapshot = openDetachedSplitSnapshotDatabase({dbPath, tableName: 'items'});
    let snapshotPathDuringBackfill = null;
    try {
      // Concurrent live mutations committed AFTER barrier, BEFORE materialize() runs!
      liveDb.transaction(() => {
        for (let i = 501; i <= 600; i += 1) {
          insert.run(i, i, `post-barrier-${i}`);
        }
        liveDb.prepare('UPDATE items SET val = val + 1000 WHERE id <= 50').run();
        liveDb.prepare('DELETE FROM items WHERE id BETWEEN 51 AND 100').run();
      })();

      await snapshot.materialize({
        yieldTurn: () => new Promise((resolve) => setImmediate(resolve)),
      });
      snapshotPathDuringBackfill = snapshot.snapshotPath;
      assert.ok(snapshotPathDuringBackfill && fs.existsSync(snapshotPathDuringBackfill),
        'detached snapshot file exists during backfill');

      // Write even more WAL traffic while detached snapshot is still open!
      liveDb.prepare('UPDATE items SET payload = ? WHERE id = 1').run('updated-during-backfill');

      // WAL checkpoint MUST NOT be pinned (`busy === 0`) while snapshot is open!
      const checkpoint = liveDb.pragma('wal_checkpoint(TRUNCATE)');
      assert.equal(checkpoint[0].busy, 0,
        'live SQLite WAL must not be pinned during detached snapshot backfill');

      // Verify detached snapshot contains the EXACT pre-barrier state!
      const rows = snapshot.prepare('SELECT id, val, payload FROM items ORDER BY id').all();
      assert.equal(rows.length, 500, 'exact 500 pre-barrier rows (no post-barrier inserts)');
      assert.equal(rows[0].val, 1, 'pre-barrier value preserved (immune to relative UPDATE double-apply)');
      assert.equal(rows[49].val, 50);
      assert.equal(rows[50].id, 51, 'post-barrier deleted rows remain intact in snapshot');
      assert.equal(rows[499].id, 500);
    } finally {
      snapshot.close();
    }

    assert.equal(fs.existsSync(snapshotPathDuringBackfill), false,
      'temporary detached snapshot file is unlinked on close');
  } finally {
    liveDb.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

test('a clocked split or merge source takes its local snapshot copy budget and turns on its clock',
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-clocked-snapshot-'));
    const dbPath = path.join(dir, 'source.db');
    const liveDb = new Database(dbPath);
    try {
      liveDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1), (2)');
      const timeSource = new VirtualTimeSource();
      // Charge each elapsed-time read eight milliseconds of this source's work.
      const ownerClock = {
        now() {
          timeSource.advance(8);
          return timeSource.now();
        },
        setTimeout: (...args) => timeSource.setTimeout(...args),
      };
      const service = new PartitionService(withFoundingStamp({
        nodeId: 'clocked-node', partitionId: 'items-p1', replicaId: 'items-p1-r1',
        replicaIds: ['items-p1-r1'], tableId: 'items', tableName: 'items',
        dbPath, timeSource: ownerClock,
      }));
      const snapshot = service.openSplitSnapshotDatabase();
      try {
        const copying = snapshot.materialize({yieldTurn: () => service.yieldSplitBackfillTurn()});
        for (let row = 0; row < 2; row += 1) {
          assert.equal(timeSource.pendingTimerCount(), 1, 'elapsed budget schedules an owned turn');
          timeSource.advance(0);
          await Promise.resolve();
          await Promise.resolve();
        }
        await copying;
        assert.equal(timeSource.pendingTimerCount(), 0);
        assert.deepEqual(snapshot.prepare('SELECT id FROM items ORDER BY id').pluck().all(), [1, 2]);
      } finally {
        snapshot.close();
      }
    } finally {
      liveDb.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

test('Bug 1B: materialize aborts mid-copy on leadership loss and cleans up temp file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-split-snap-abort-'));
  const dbPath = path.join(tmpDir, 'source.db');
  const liveDb = new Database(dbPath);
  try {
    liveDb.pragma('journal_mode = WAL');
    liveDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val INTEGER NOT NULL)');
    const insert = liveDb.prepare('INSERT INTO items (id, val) VALUES (?, ?)');
    liveDb.transaction(() => {
      for (let i = 1; i <= 4500; i += 1) {
        insert.run(i, i);
      }
    })();

    const snapshot = openDetachedSplitSnapshotDatabase({dbPath, tableName: 'items'});
    let checks = 0;
    await assert.rejects(
      () => snapshot.materialize({
        assertStillActive: () => {
          checks += 1;
          if (checks >= 2) {
            assertSourceReplicationActive(
              {isShutdown: false, initialized: true, role: RAFT_ROLE.FOLLOWER},
              {},
              WORKFLOW_FAMILY.SPLIT,
              RAFT_ROLE.LEADER,
            );
          }
        },
        yieldTurn: () => new Promise((resolve) => setImmediate(resolve)),
      }),
      (error) => {
        assert.equal(error.reasonCode, REPLICATION_FAILURE_REASON.LEADERSHIP_LOST);
        return true;
      },
    );
    snapshot.close();

    // WAL is unpinned and zero leftover snapshot files remain on disk.
    const checkpoint = liveDb.pragma('wal_checkpoint(TRUNCATE)');
    assert.equal(checkpoint[0].busy, 0, 'source WAL unpinned after mid-copy abort');
    const leftover = fs.readdirSync(tmpDir).filter((name) => name.includes('.split-snapshot-'));
    assert.deepEqual(leftover, [], 'no leaked temp snapshot files after abort');
  } finally {
    liveDb.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

test('Bug 1B: detached snapshot preserves 64-bit BigInt integers, quoted identifiers, and all SQLite types', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-split-snap-types-'));
  const dbPath = path.join(tmpDir, 'source.db');
  const tableName = 'my "weird" table';
  const liveDb = new Database(dbPath);
  const INT64_MIN = -9223372036854775808n;
  const INT64_MAX = 9223372036854775807n;
  const TWO_POW_53 = 9007199254740992n;
  const TWO_POW_53_PLUS_1 = 9007199254740993n;
  const expectedRows = [
    {
      'id "pk"': INT64_MIN,
      'select': -1n,
      'real_val': -123.456,
      'text_val': 'hello "world"',
      'blob_val': Buffer.from([0, 1, 127, 128, 255]),
      'null_val': null,
    },
    {
      'id "pk"': TWO_POW_53,
      'select': TWO_POW_53,
      'real_val': 3.141592653589793,
      'text_val': '',
      'blob_val': Buffer.alloc(0),
      'null_val': null,
    },
    {
      'id "pk"': TWO_POW_53_PLUS_1,
      'select': TWO_POW_53_PLUS_1,
      'real_val': 0.5,
      'text_val': 'unicode-lambda-\u03bb',
      'blob_val': Buffer.from([42]),
      'null_val': null,
    },
    {
      'id "pk"': INT64_MAX,
      'select': 0n,
      'real_val': null,
      'text_val': null,
      'blob_val': null,
      'null_val': null,
    },
  ];
  try {
    liveDb.pragma('journal_mode = WAL');
    liveDb.exec(
      'CREATE TABLE "my ""weird"" table" (' +
      '"id ""pk""" INTEGER PRIMARY KEY, ' +
      '"select" INTEGER NOT NULL, ' +
      'real_val REAL, text_val TEXT, blob_val BLOB, null_val TEXT)',
    );
    const insert = liveDb.prepare(
      'INSERT INTO "my ""weird"" table" ' +
      '("id ""pk""", "select", real_val, text_val, blob_val, null_val) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
    );
    liveDb.transaction(() => {
      for (const row of expectedRows) {
        insert.run(
          row['id "pk"'], row.select, row.real_val,
          row.text_val, row.blob_val, row.null_val,
        );
      }
    })();

    const snapshot = openDetachedSplitSnapshotDatabase({dbPath, tableName});
    try {
      await snapshot.materialize();
      const copiedRows = snapshot
        .prepare('SELECT "id ""pk""", "select", real_val, text_val, blob_val, null_val ' +
          'FROM "my ""weird"" table" ORDER BY "id ""pk"""')
        .safeIntegers(true)
        .all();
      assert.deepEqual(copiedRows, expectedRows);
    } finally {
      snapshot.close();
    }
  } finally {
    liveDb.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

test('Bug 1B: snapshot.close() during materialize() yieldTurn() does not throw and unlinks temp file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-split-snap-close-yield-'));
  const dbPath = path.join(tmpDir, 'source.db');
  const liveDb = new Database(dbPath);
  try {
    liveDb.pragma('journal_mode = WAL');
    liveDb.pragma('wal_autocheckpoint = 0');
    liveDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val INTEGER NOT NULL)');
    const insert = liveDb.prepare('INSERT INTO items (id, val) VALUES (?, ?)');
    liveDb.transaction(() => {
      for (let i = 1; i <= 4500; i += 1) {
        insert.run(i, i);
      }
    })();

    const snapshot = openDetachedSplitSnapshotDatabase({dbPath, tableName: 'items'});
    let snapshotPathSeen = null;
    let yieldCalls = 0;
    await snapshot.materialize({
      yieldTurn: async () => {
        yieldCalls += 1;
        snapshotPathSeen = snapshot.snapshotPath;
        assert.ok(snapshotPathSeen && fs.existsSync(snapshotPathSeen),
          'temp snapshot file exists at yield point');
        assert.doesNotThrow(() => snapshot.close(),
          'closing snapshot while iterator is paused in yieldTurn must not throw');
        assert.equal(fs.existsSync(snapshotPathSeen), false,
          'temp snapshot file is unlinked synchronously on close during yieldTurn');
        const checkpoint = liveDb.pragma('wal_checkpoint(TRUNCATE)');
        assert.equal(checkpoint[0].busy, 0,
          'live WAL is unpinned immediately when closed during yieldTurn');
      },
    });
    assert.equal(yieldCalls, 1, 'materialize exits cleanly after close in first yieldTurn');
    const leftover = fs.readdirSync(tmpDir).filter((name) => name.includes('.split-snapshot-'));
    assert.deepEqual(leftover, [], 'no temp snapshot files remain after close during yieldTurn');
  } finally {
    liveDb.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

test('Bug 1B: PartitionService startup and shutdown sweep orphaned split-snapshot leftovers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-split-snap-lifecycle-'));
  const dbPath = path.join(tmpDir, 'p1-r1.db');
  const siblingSnapshot = path.join(tmpDir, 'p1-r2.db.split-snapshot-sibling.db');
  const bootLeftovers = [
    `${dbPath}.split-snapshot-boot-orphan.db`,
    `${dbPath}.split-snapshot-boot-orphan.db-wal`,
    `${dbPath}.split-snapshot-boot-orphan.db-shm`,
  ];
  const shutdownLeftovers = [
    `${dbPath}.split-snapshot-shutdown-orphan.db`,
    `${dbPath}.split-snapshot-shutdown-orphan.db-journal`,
  ];
  for (const filePath of [...bootLeftovers, siblingSnapshot]) {
    fs.writeFileSync(filePath, 'stale');
  }

  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: 'test-node-snap'}});
  LoggingService.getInstance().initialize({level: 'error'});
  const service = new PartitionService(withFoundingStamp({
    partitionId: 'snap-lifecycle-p1',
    tableId: 'snap_items',
    tableName: 'snap_items',
    replicaId: 'p1-r1',
    replicaIds: ['p1-r1'],
    systemTableCache: new SystemTableCache(),
    schema: {
      columns: [
        {name: 'id', type: 'INTEGER', primaryKey: true},
        {name: 'val', type: 'TEXT'},
      ],
    },
    dbPath,
  }));
  try {
    await service.initialize();
    for (const filePath of bootLeftovers) {
      assert.equal(fs.existsSync(filePath), false,
        `startup should remove stale snapshot leftover ${path.basename(filePath)}`);
    }
    assert.equal(fs.existsSync(siblingSnapshot), true,
      'startup must not touch sibling replica snapshot files');

    for (const filePath of shutdownLeftovers) {
      fs.writeFileSync(filePath, 'stale-at-shutdown');
    }
    await service.shutdown();
    for (const filePath of shutdownLeftovers) {
      assert.equal(fs.existsSync(filePath), false,
        `shutdown should remove stale snapshot leftover ${path.basename(filePath)}`);
    }
    assert.equal(fs.existsSync(siblingSnapshot), true,
      'shutdown must not touch sibling replica snapshot files');
  } finally {
    if (!service.isShutdown) {
      await service.shutdown();
    }
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

test('Bug 1B: removeReplicaStorageArtifacts removes orphaned split-snapshot files so partition dir empties cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-split-snap-artifacts-'));
  const partitionDir = path.join(tmpDir, 'p1');
  fs.mkdirSync(partitionDir, {recursive: true});
  const dbPath = path.join(partitionDir, 'p1-r1.db');
  const snapshotBase = `${dbPath}.split-snapshot-crash-orphan.db`;
  const snapshotFiles = [
    snapshotBase,
    `${snapshotBase}-wal`,
    `${snapshotBase}-shm`,
  ];
  try {
    // Even if only a snapshot remnant remains, replicaStorageArtifactsAbsent must report false.
    fs.writeFileSync(snapshotBase, 'remnant');
    assert.equal(replicaStorageArtifactsAbsent(fs, dbPath), false,
      'orphaned split-snapshot file keeps replicaStorageArtifactsAbsent false');

    fs.writeFileSync(dbPath, 'db');
    fs.writeFileSync(`${dbPath}-wal`, 'wal');
    for (const filePath of snapshotFiles) {
      fs.writeFileSync(filePath, 'snap');
    }

    const checkedBeforeRemove = [];
    const removal = await removeReplicaStorageArtifacts(
      fs,
      dbPath,
      async (artifactPath) => {
        checkedBeforeRemove.push(artifactPath);
      },
    );

    assert.equal(removal.allAbsent, true, 'all base and split-snapshot artifacts removed');
    assert.equal(replicaStorageArtifactsAbsent(fs, dbPath), true);
    assert.deepEqual(
      checkedBeforeRemove.sort(),
      [dbPath, `${dbPath}-wal`, ...snapshotFiles].sort(),
      'beforeRemove fencing hook runs for every base and split-snapshot artifact',
    );
    assert.deepEqual(fs.readdirSync(partitionDir), [],
      'partition directory is completely empty for removeEmptyPartitionDirectory');
    assert.doesNotThrow(() => fs.rmdirSync(partitionDir),
      'empty partition directory removes cleanly');
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});
