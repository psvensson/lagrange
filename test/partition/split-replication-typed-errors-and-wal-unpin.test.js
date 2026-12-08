import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import Database from 'better-sqlite3';

import {RAFT_ROLE} from '../../src/raft/constants.js';
import {WORKFLOW_FAMILY} from '../../src/partition/partition-constants.js';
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
