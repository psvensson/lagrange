import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {describe, it} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import Database from 'better-sqlite3';

import {CONFIG_KEY} from '../../src/config/config-key-constants.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  readRaftDurabilityCensusSnapshot,
} from '../../src/diagnostics/raft-durability-census.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {RaftRsPeerIdentityRegistry} from '../../src/raft/raft-rs-peer-identity.js';
import {listCheckpointGenerations} from '../../src/raft/snapshot-checkpoint-store.js';
import {
  SNAPSHOT_WORKER_TASK,
  runSnapshotWorkerTask,
} from '../../src/raft/snapshot-io-worker.js';
import {resolveReplicaCheckpointsRoot} from '../../src/raft/snapshot-install.js';
import {pinCatchupInstallRoot} from '../../src/raft/snapshot-retention.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {
  PERSISTED_TERM_STATE,
  POLICY_DOMAIN,
  getPersistedTermReaderStats,
  hasBlockingWalTruncateReaders,
  observePersistedPartitionTerm,
  registerRetainedReaderCustody,
  resetPersistedTermReaders,
  resolveStorageIncarnation,
  unregisterRetainedReaderCustody,
} from '../../src/storage/retained-read-view-custody.js';
import {createPartitionServiceLifecycleMethods} from
  '../../src/partition/partition-service-lifecycle-methods.js';
import {
  RAFT_SNAPSHOT_CADENCE_DEFAULT,
  RAFT_SNAPSHOT_CADENCE_OUTCOME,
  canCompactPartitionRaftLog,
  createPartitionSnapshotCadence,
  evaluatePartitionSnapshotCadence,
} from '../../src/partition/partition-snapshot-cadence.js';
import {
  PARTITION_SERVICE_PARTICIPANT_TRANSACTION_CADENCE_METHODS,
} from '../../src/partition/partition-service-participant-transaction-cadence-methods.js';

describe('partition snapshot cadence', () => {
  describe('canCompactPartitionRaftLog', () => {
    it('returns false when service is falsy', () => {
      assert.equal(canCompactPartitionRaftLog(null), false);
      assert.equal(canCompactPartitionRaftLog(undefined), false);
    });

    it('returns true when raftBackend === null and service.raft.compactLog is a function', () => {
      const service = {
        raftBackend: null,
        raft: {
          compactLog: () => {},
        },
      };
      assert.equal(canCompactPartitionRaftLog(service), true);
    });

    it('returns false when raftBackend === null and service.raft has no compactLog', () => {
      const service = {
        raftBackend: null,
        raft: {},
      };
      assert.equal(canCompactPartitionRaftLog(service), false);
    });

    it('returns true when raftBackend !== null and raftBackend.compactLog is a function', () => {
      const service = {
        raftBackend: {
          compactLog: () => {},
        },
      };
      assert.equal(canCompactPartitionRaftLog(service), true);
    });

    it('returns true when compactDurableRaftLog is a function', () => {
      const service = {
        raftBackend: {},
        compactDurableRaftLog: () => {},
      };
      assert.equal(canCompactPartitionRaftLog(service), true);
    });

    it('returns true when raft.compactLog is a function and durable checkpointing is enabled', () => {
      const service = {
        raftBackend: {},
        raft: {
          compactLog: () => {},
        },
        durableCheckpointingEnabled: true,
      };
      assert.equal(canCompactPartitionRaftLog(service), true);
    });
  });

  describe('evaluatePartitionSnapshotCadence', () => {
    it('skips evaluation when compaction is unsupported', () => {
      const service = {};
      const outcome = evaluatePartitionSnapshotCadence(service);
      assert.equal(outcome.status, 'skipped');
      assert.equal(outcome.reason, 'cannot_compact');
    });

    it('skips evaluation when committed writes are below threshold', () => {
      const service = {
        raftBackend: null,
        raft: {compactLog: () => {}},
        committedWritesSinceSnapshot: 5,
        snapshotThreshold: 10,
      };
      const outcome = evaluatePartitionSnapshotCadence(service);
      assert.equal(outcome.status, 'skipped');
      assert.equal(outcome.reason, 'below_threshold');
    });

    it('compacts directly without wal_checkpoint when raftBackend === null', () => {
      let compactedIndex = null;
      let pragmaCalled = false;
      const service = {
        raftBackend: null,
        lastCommittedIndex: 42,
        committedWritesSinceSnapshot: 100,
        snapshotThreshold: 10,
        raft: {
          compactLog: (index) => {
            compactedIndex = index;
            return {compacted: true};
          },
        },
        db: {
          pragma: () => {
            pragmaCalled = true;
          },
        },
      };

      const outcome = evaluatePartitionSnapshotCadence(service);
      assert.equal(outcome.status, 'compacted');
      assert.equal(outcome.commitIndex, 42);
      assert.equal(compactedIndex, 42);
      assert.equal(pragmaCalled, false);
      assert.equal(service.lastCheckpointedCommitIndex, 42);
      assert.equal(service.committedWritesSinceSnapshot, 0);
    });

    it('invokes wal_checkpoint before compaction callback when raftBackend !== null', () => {
      const callOrder = [];
      let compactedIndex = null;
      const service = {
        raftBackend: {
          compactLog: (index) => {
            callOrder.push('compactLog');
            compactedIndex = index;
            return {compacted: true};
          },
        },
        lastCommittedIndex: 108,
        committedWritesSinceSnapshot: 15,
        snapshotThreshold: 10,
        db: {
          pragma: (sql) => {
            callOrder.push(`pragma:${sql}`);
          },
        },
      };

      const outcome = evaluatePartitionSnapshotCadence(service);
      assert.equal(outcome.status, 'compacted');
      assert.equal(outcome.commitIndex, 108);
      assert.equal(compactedIndex, 108);
      assert.deepEqual(callOrder, ['pragma:wal_checkpoint(TRUNCATE)', 'compactLog']);
      assert.equal(service.lastCheckpointedCommitIndex, 108);
      assert.equal(service.committedWritesSinceSnapshot, 0);
    });

    it('prefers compactDurableRaftLog if defined on service', () => {
      let callbackInvoked = null;
      const service = {
        raftBackend: {
          compactLog: () => {
            callbackInvoked = 'backend';
          },
        },
        compactDurableRaftLog: () => {
          callbackInvoked = 'service';
        },
        lastCommittedIndex: 200,
        snapshotThreshold: 5,
        committedWritesSinceSnapshot: 10,
        db: {pragma: () => {}},
      };

      const outcome = evaluatePartitionSnapshotCadence(service);
      assert.equal(outcome.status, 'compacted');
      assert.equal(callbackInvoked, 'service');
      assert.equal(service.lastCheckpointedCommitIndex, 200);
    });

    it('fails safely and catches wal_checkpoint failure without invoking compaction', () => {
      let compactionCalled = false;
      const service = {
        raftBackend: {
          compactLog: () => {
            compactionCalled = true;
          },
        },
        lastCommittedIndex: 50,
        snapshotThreshold: 5,
        committedWritesSinceSnapshot: 10,
        db: {
          pragma: () => {
            throw new Error('database is locked');
          },
        },
      };

      const outcome = evaluatePartitionSnapshotCadence(service);
      assert.equal(outcome.status, 'failed');
      assert.match(outcome.error, /database is locked/);
      assert.equal(compactionCalled, false);
      assert.equal(service.lastCheckpointedCommitIndex, undefined);
    });
  });

  describe('recordCommittedWriteForSnapshotCadence', () => {
    it('increments write count, records outcome, and warns on failure', () => {
      const warnings = [];
      const service = Object.create(
        PARTITION_SERVICE_PARTICIPANT_TRANSACTION_CADENCE_METHODS,
      );
      Object.assign(service, {
        partitionId: 'part-test-1',
        snapshotThreshold: 5,
        committedWritesSinceSnapshot: 3,
        lastCommittedIndex: 12,
        raftBackend: {
          compactLog: () => {
            throw new Error('disk full');
          },
        },
        db: {
          pragma: () => {},
        },
        logger: {
          warn: (msg, meta) => {
            warnings.push({msg, meta});
          },
        },
      });

      // Write count becomes 3 + 2 = 5, meeting threshold 5
      const outcome = service.recordCommittedWriteForSnapshotCadence(2);
      assert.equal(outcome.status, 'failed');
      assert.match(outcome.error, /disk full/);
      assert.equal(service.lastSnapshotCadenceOutcome, outcome);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].meta.partitionId, 'part-test-1');
    });

    it('increments write count and returns skipped if below threshold without warnings', () => {
      const warnings = [];
      const service = Object.create(
        PARTITION_SERVICE_PARTICIPANT_TRANSACTION_CADENCE_METHODS,
      );
      Object.assign(service, {
        partitionId: 'part-test-2',
        snapshotThreshold: 10,
        committedWritesSinceSnapshot: 1,
        raftBackend: null,
        raft: {compactLog: () => {}},
        logger: {
          warn: (msg, meta) => {
            warnings.push({msg, meta});
          },
        },
      });

      const outcome = service.recordCommittedWriteForSnapshotCadence(1);
      assert.equal(outcome.status, 'skipped');
      assert.equal(service.committedWritesSinceSnapshot, 2);
      assert.equal(service.lastSnapshotCadenceOutcome, outcome);
      assert.equal(warnings.length, 0);
    });
  });

  function seedCadenceFixture(t, partitionId = 'cadence-d3-p1') {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadence-d3-'));
    t.after(() => fs.rmSync(workDir, {recursive: true, force: true}));
    const dbPath = path.join(workDir, 'replica.db');
    const db = new Database(dbPath);
    t.after(() => {
      if (db.open) db.close();
    });
    const registry = new RaftRsPeerIdentityRegistry(db);
    const r1 = registry.registerReplica(`${partitionId}-r1`);
    const confState = {
      voters: [r1], learners: [], votersOutgoing: [], learnersNext: [], autoLeave: false,
    };
    const store = new RaftRsDurableStore(db);
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)');
    db.prepare('INSERT INTO items (id, val) VALUES (1, ?)').run('hello');
    store.transaction(() => {
      store.putBootstrapAppliedState(partitionId, confState, {
        bootstrapIndex: '0', admissionIndex: '0', membershipGenerationIndex: '0',
      });
      store.appendEntries(partitionId, [{
        index: '1', term: '1', entryType: 0,
        data: Buffer.from(JSON.stringify({sql: 'INSERT'})).toString('base64'),
      }]);
      store.putAppliedState(partitionId, '1', confState, undefined, '1');
      store.putHardState(partitionId, {term: '1', vote: r1, commit: '1'});
    });
    return {dbPath, db, partitionId, checkpointsRoot: resolveReplicaCheckpointsRoot(dbPath)};
  }

  describe('shutdown awaits in-flight snapshotCadence and guards closed-DB backup', () => {
    it('shutdown() awaits in-flight snapshotCadence tick before closing DB and logs zero errors', async (t) => {
      const {dbPath, db, partitionId, checkpointsRoot} = seedCadenceFixture(t);
      LoggingService.resetInstance();
      const logging = LoggingService.getInstance();
      logging.initialize({level: 'error'});
      const loggedErrors = [];
      const origForSub = logging.forSubsystem.bind(logging);
      logging.forSubsystem = (sub) => {
        const child = origForSub(sub);
        return {
          ...child,
          error: (msg, ctx) => loggedErrors.push({sub, msg, ctx}),
        };
      };
      t.after(() => LoggingService.resetInstance());

      let backupStarted;
      const backupEntered = new Promise((resolve) => {
        backupStarted = resolve;
      });
      let releaseBackup;
      const backupGate = new Promise((resolve) => {
        releaseBackup = resolve;
      });
      let dbOpenWhenBackupResumed = null;
      let sealCalls = 0;
      const runWorkerTask = async (task, payload) => {
        if (task === SNAPSHOT_WORKER_TASK.BACKUP_CHECKPOINT) {
          backupStarted();
          await backupGate;
          dbOpenWhenBackupResumed = db.open;
        }
        if (task === SNAPSHOT_WORKER_TASK.SEAL_CHECKPOINT) {
          sealCalls += 1;
        }
        return runSnapshotWorkerTask(task, payload);
      };

      const service = new EventEmitter();
      Object.assign(
        service,
        createPartitionServiceLifecycleMethods(),
        PARTITION_SERVICE_PARTICIPANT_TRANSACTION_CADENCE_METHODS,
        {
          partitionId,
          replicaId: `${partitionId}-r1`,
          tableName: 'items',
          dbPath,
          db,
          role: RAFT_ROLE.LEADER,
          isShutdown: false,
          isShuttingDown: false,
          initialized: true,
          leaderActivationGate: {shutdown: () => {}},
          logger: {info: () => {}, warn: () => {}, error: () => {}, debug: () => {}},
          stopPeriodicSizeUpdates: () => {},
          roleMutationHelper: {shutdown: () => {}},
          leaderNodeMutationHelper: {shutdown: () => {}},
          releasePendingCommittedWrites: () => {},
          pendingCDCEventDeliveries: new Set(),
          cdcSubscribers: new Map(),
          cdcSubscriberWrappers: new Map(),
          cdcSubscriberStates: new Map(),
          transport: null,
          unifiedAddress: `node-1/partition/${partitionId}-r1`,
          transportHandler: null,
        },
      );
      service.snapshotCadence = createPartitionSnapshotCadence({
        service, entryThreshold: 1, runWorkerTask,
      });

      const tickPromise = service.snapshotCadence.tick(Date.now());
      await backupEntered;
      assert.equal(service.snapshotCadence.isInFlight(), true);

      let shutdownResolved = false;
      const shutdownPromise = service.shutdown().then(() => {
        shutdownResolved = true;
      });
      // Give shutdown microtasks a chance to advance — it MUST wait on snapshotCadence!
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(shutdownResolved, false, 'shutdown waits for in-flight snapshotCadence tick');
      assert.equal(db.open, true, 'DB stays open while in-flight snapshotCadence tick drains');

      releaseBackup();
      const [tickOutcome] = await Promise.all([tickPromise, shutdownPromise]);
      assert.equal(dbOpenWhenBackupResumed, true, 'DB remained open until backup completed');
      assert.equal(sealCalls, 0, 'post-backup fence skips SEAL_CHECKPOINT on retiring shutdown');
      assert.equal(shutdownResolved, true, 'shutdown completed cleanly after cadence tick settled');
      assert.equal(db.open, false, 'DB closed after in-flight cadence tick finished');
      assert.equal(tickOutcome.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.NOT_LEADER);
      assert.deepEqual(listCheckpointGenerations(checkpointsRoot), [],
        'fenced shutdown tick never publishes checkpoint generation');
      assert.deepEqual(loggedErrors, [], 'zero cadence tick errors logged during shutdown');
    });

    it('closed-DB off-thread backup failure on retiring replica returns typed NOT_LEADER without logging error', async (t) => {
      const {dbPath, db, partitionId} = seedCadenceFixture(t, 'cadence-close-p1');
      LoggingService.resetInstance();
      const logging = LoggingService.getInstance();
      logging.initialize({level: 'error'});
      const loggedErrors = [];
      const origForSub = logging.forSubsystem.bind(logging);
      logging.forSubsystem = (sub) => {
        const child = origForSub(sub);
        return {
          ...child,
          error: (msg, ctx) => loggedErrors.push({sub, msg, ctx}),
        };
      };
      t.after(() => LoggingService.resetInstance());

      const service = {
        partitionId,
        tableName: 'items',
        dbPath,
        db,
        role: RAFT_ROLE.LEADER,
        isShutdown: false,
        isShuttingDown: false,
      };
      const runWorkerTask = async (task, payload) => {
        if (task === SNAPSHOT_WORKER_TASK.BACKUP_CHECKPOINT) {
          service.isShuttingDown = true;
          db.close();
          fs.rmSync(dbPath, {force: true});
        }
        return runSnapshotWorkerTask(task, payload);
      };

      const cadence = createPartitionSnapshotCadence({
        service, entryThreshold: 1, runWorkerTask,
      });
      const outcome = await cadence.tick(Date.now());
      assert.equal(outcome.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.NOT_LEADER);
      assert.deepEqual(loggedErrors, [],
        'closed-DB backup during teardown logs zero Partition snapshot cadence tick failed errors');
    });
  });

  describe('bounded default cadence thresholds and post-compaction WAL hygiene', () => {
    it('exports bounded default thresholds (16 MiB byte ceiling, 2,500 entry ceiling)', () => {
      assert.equal(RAFT_SNAPSHOT_CADENCE_DEFAULT.BYTE_THRESHOLD_BYTES, 16 * 1024 * 1024);
      assert.equal(RAFT_SNAPSHOT_CADENCE_DEFAULT.ENTRY_THRESHOLD, 2500);
    });

    it('B3-1: default ConfigurationManager snapshotThreshold (2500) is not shadowed by 10000', async (t) => {
      ConfigurationManager.resetInstance();
      ConfigurationManager.getInstance().initialize({});
      t.after(() => ConfigurationManager.resetInstance());

      assert.equal(
        ConfigurationManager.getInstance().get(CONFIG_KEY.RAFT_SNAPSHOT_THRESHOLD),
        2500,
        'ConfigurationManager canonical default matches 2500',
      );
      const {dbPath, db, partitionId} = seedCadenceFixture(t, 'cadence-b3-1-default-p1');
      const smallPayload = Buffer.from('{"k":1}', 'utf8').toString('base64');
      db.transaction(() => {
        const ins = db.prepare(
          'INSERT OR REPLACE INTO _raft_rs_log (group_id, log_index, term, entry_type, data) VALUES (?, ?, 1, 0, ?)',
        );
        for (let idx = 1; idx <= 2600; idx += 1) {
          ins.run(partitionId, idx, smallPayload);
        }
        db.prepare('UPDATE _raft_rs_hard_state SET commit_index = 2600 WHERE group_id = ?')
          .run(partitionId);
        db.prepare('UPDATE _raft_rs_applied_state SET applied_index = 2600 WHERE group_id = ?')
          .run(partitionId);
      })();

      const service = {
        partitionId,
        tableName: 'items',
        dbPath,
        db,
        role: RAFT_ROLE.LEADER,
        isShutdown: false,
        isShuttingDown: false,
      };
      // No entryThreshold override: exercises real production ConfigurationManager default.
      const cadence = createPartitionSnapshotCadence({service});
      const outcome = await cadence.tick(Date.now());
      assert.equal(outcome.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED,
        '2,600 small entries (< 64 MiB) must trigger compaction under default 2,500 threshold');
      assert.ok(outcome.compaction.removedEntryCount >= 2600);

      // evaluatePartitionSnapshotCadence also defaults to 2,500 (not 10,000).
      let compactedAt = null;
      const syncEval = evaluatePartitionSnapshotCadence({
        raftBackend: null,
        committedWritesSinceSnapshot: 2500,
        lastCommittedIndex: 2500,
        raft: {
          compactLog: (idx) => {
            compactedAt = idx;
            return {compacted: true};
          },
        },
      });
      assert.equal(syncEval.status, 'compacted');
      assert.equal(compactedAt, 2500);
    });

    it('B3-2: idle PERSISTED_TERM_READER allows WAL TRUNCATE while active QUERY_READ_VIEW blocks it', async (t) => {
      resetPersistedTermReaders();
      t.after(() => resetPersistedTermReaders());

      const {dbPath, db, partitionId} = seedCadenceFixture(t, 'cadence-b3-2-wal-p1');
      db.pragma('journal_mode = WAL');
      const payload = Buffer.from('W'.repeat(4096), 'utf8').toString('base64');
      const appendLogBatch = (fromIdx, toIdx) => {
        db.transaction(() => {
          const ins = db.prepare(
            'INSERT OR REPLACE INTO _raft_rs_log (group_id, log_index, term, entry_type, data) VALUES (?, ?, 1, 0, ?)',
          );
          for (let idx = fromIdx; idx <= toIdx; idx += 1) {
            ins.run(partitionId, idx, payload);
          }
          db.prepare('UPDATE _raft_rs_hard_state SET commit_index = ? WHERE group_id = ?')
            .run(toIdx, partitionId);
          db.prepare('UPDATE _raft_rs_applied_state SET applied_index = ? WHERE group_id = ?')
            .run(toIdx, partitionId);
        })();
      };

      // (a) Open a real cached idle PERSISTED_TERM_READER on this replica's dbPath.
      appendLogBatch(1, 30);
      const termIdentity = {
        dbPath,
        partitionId,
        replicaId: `${partitionId}-r1`,
      };
      const obsBefore = observePersistedPartitionTerm(termIdentity);
      assert.equal(obsBefore.state, PERSISTED_TERM_STATE.OBSERVED);
      assert.equal(obsBefore.term, 1);
      const opensBefore = getPersistedTermReaderStats().openCount;
      assert.equal(hasBlockingWalTruncateReaders(dbPath), false,
        'idle PERSISTED_TERM_READER must not block WAL truncation');

      const walPath = `${dbPath}-wal`;
      assert.ok(fs.existsSync(walPath) && fs.statSync(walPath).size > 0,
        'setup: replica -wal is non-empty before first compaction');

      const service = {
        partitionId,
        tableName: 'items',
        dbPath,
        db,
        role: RAFT_ROLE.LEADER,
        isShutdown: false,
        isShuttingDown: false,
      };
      const cadence = createPartitionSnapshotCadence({service, entryThreshold: 10});
      const outcome1 = await cadence.tick(Date.now());
      assert.equal(outcome1.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED);
      assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0,
        'idle PERSISTED_TERM_READER allows post-compaction wal_checkpoint(TRUNCATE) to 0 bytes');

      const obsAfter = observePersistedPartitionTerm(termIdentity);
      assert.equal(obsAfter.state, PERSISTED_TERM_STATE.OBSERVED,
        'cached PERSISTED_TERM_READER remains healthy after WAL truncation');
      assert.equal(obsAfter.term, 1);
      assert.equal(getPersistedTermReaderStats().openCount, opensBefore,
        'cached PERSISTED_TERM_READER handle was preserved, not closed and reopened');

      // (b) With an active QUERY_READ_VIEW registered on dbPath, TRUNCATE must be skipped.
      appendLogBatch(31, 60);
      assert.ok(fs.existsSync(walPath) && fs.statSync(walPath).size > 0,
        'setup: replica -wal is non-empty before second compaction');
      const viewId = 'test-query-read-view-b3-2';
      const incarnation = resolveStorageIncarnation({db, dbPath});
      registerRetainedReaderCustody({
        viewId,
        incarnation,
        policyDomain: POLICY_DOMAIN.QUERY_READ_VIEW,
        closeHandler: () => true,
      });
      t.after(() => unregisterRetainedReaderCustody(viewId));
      assert.equal(hasBlockingWalTruncateReaders(dbPath), true,
        'active QUERY_READ_VIEW must block WAL truncation');

      const walCountBefore = readRaftDurabilityCensusSnapshot().walCheckpoints.count;
      const outcome2 = await cadence.tick(Date.now());
      assert.equal(outcome2.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED);
      const walCountAfter = readRaftDurabilityCensusSnapshot().walCheckpoints.count;
      assert.equal(walCountAfter - walCountBefore, 1,
        'active QUERY_READ_VIEW runs PASSIVE only (1 checkpoint) and skips TRUNCATE');
      assert.ok(fs.existsSync(walPath) && fs.statSync(walPath).size > 0,
        'active QUERY_READ_VIEW preserves replica -wal (untruncated)');

      unregisterRetainedReaderCustody(viewId);
      assert.equal(hasBlockingWalTruncateReaders(dbPath), false);
    });

    it('truncates replica -wal and records durability census after async log compaction drain', async (t) => {
      const {dbPath, db, partitionId} = seedCadenceFixture(t, 'cadence-wal-hygiene-p1');
      db.pragma('journal_mode = WAL');
      const payload = Buffer.from('X'.repeat(4096), 'utf8').toString('base64');
      db.transaction(() => {
        const ins = db.prepare(
          'INSERT OR REPLACE INTO _raft_rs_log (group_id, log_index, term, entry_type, data) VALUES (?, ?, 1, 0, ?)',
        );
        for (let idx = 1; idx <= 40; idx += 1) {
          ins.run(partitionId, idx, payload);
        }
        db.prepare('UPDATE _raft_rs_hard_state SET commit_index = 40 WHERE group_id = ?')
          .run(partitionId);
        db.prepare('UPDATE _raft_rs_applied_state SET applied_index = 40 WHERE group_id = ?')
          .run(partitionId);
      })();
      const walPath = `${dbPath}-wal`;
      assert.ok(fs.existsSync(walPath) && fs.statSync(walPath).size > 0,
        'setup: replica -wal is non-empty before compaction');

      const beforeWalCheckpoints = readRaftDurabilityCensusSnapshot().walCheckpoints.count;
      const clock = new VirtualTimeSource();
      const firstWake = Promise.withResolvers();
      const scheduleTimeout = clock.setTimeout.bind(clock);
      clock.setTimeout = (callback, timeoutMs) => {
        firstWake.resolve(timeoutMs);
        return scheduleTimeout(callback, timeoutMs);
      };
      const service = {
        partitionId,
        tableName: 'items',
        dbPath,
        db,
        role: RAFT_ROLE.LEADER,
        isShutdown: false,
        isShuttingDown: false,
        providedTimeSource: clock,
      };
      const cadence = createPartitionSnapshotCadence({
        service, entryThreshold: 10, deleteChunkSize: 10,
      });
      let settled = false;
      const tick = cadence.tick(clock.now()).finally(() => {
        settled = true;
      });
      const wakeDelay = await Promise.race([firstWake.promise, tick.then(() => {
        assert.fail('partition drained a nonempty prefix without yielding on its clock');
      })]);
      assert.equal(wakeDelay, 0);
      const rows = db.prepare('SELECT COUNT(*) AS n FROM _raft_rs_log WHERE group_id = ?');
      assert.equal(rows.get(partitionId).n, 30, 'only the first chunk commits before the clock moves');
      const deadline = performance.now() + 2000;
      while (!settled && performance.now() < deadline) {
        clock.advance(0);
        await delay(1);
      }
      assert.ok(settled, 'the remaining chunks and worker checkpoint settle');
      const outcome = await tick;
      assert.equal(outcome.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED);
      assert.equal(outcome.logDrainComplete, true);
      assert.ok(outcome.compaction.removedEntryCount >= 40);

      const afterWalCheckpoints = readRaftDurabilityCensusSnapshot().walCheckpoints.count;
      assert.ok(afterWalCheckpoints > beforeWalCheckpoints,
        'post-compaction WAL checkpoint recorded in durability census');
      const walSizeAfter = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
      assert.equal(walSizeAfter, 0,
        'post-compaction WAL hygiene truncates unpinned replica -wal to 0 bytes');
    });

    it('W1.5 runs PASSIVE and busy_timeout=0 TRUNCATE off-thread with zero main-thread wal_checkpoint freeze', async (t) => {
      const {dbPath, db, partitionId} = seedCadenceFixture(t, 'cadence-wal-worker-p1');
      db.pragma('journal_mode = WAL');
      db.pragma('busy_timeout = 5000');
      const payload = Buffer.from('Z'.repeat(4096), 'utf8').toString('base64');
      const appendBatch = (fromIdx, toIdx) => {
        db.transaction(() => {
          const ins = db.prepare(
            'INSERT OR REPLACE INTO _raft_rs_log (group_id, log_index, term, entry_type, data) VALUES (?, ?, 1, 0, ?)',
          );
          for (let idx = fromIdx; idx <= toIdx; idx += 1) {
            ins.run(partitionId, idx, payload);
          }
          db.prepare('UPDATE _raft_rs_hard_state SET commit_index = ? WHERE group_id = ?')
            .run(toIdx, partitionId);
          db.prepare('UPDATE _raft_rs_applied_state SET applied_index = ? WHERE group_id = ?')
            .run(toIdx, partitionId);
        })();
      };
      appendBatch(1, 25);

      const mainPragmas = [];
      const origPragma = db.pragma.bind(db);
      db.pragma = (sql, options) => {
        mainPragmas.push(sql);
        return origPragma(sql, options);
      };
      const workerCalls = [];
      const service = {
        partitionId,
        tableName: 'items',
        dbPath,
        db,
        role: RAFT_ROLE.LEADER,
        isShutdown: false,
        isShuttingDown: false,
      };
      const cadence = createPartitionSnapshotCadence({
        service,
        entryThreshold: 10,
        runWorkerTask: async (task, taskPayload) => {
          const result = await runSnapshotWorkerTask(task, taskPayload);
          workerCalls.push({task, taskPayload, result});
          return result;
        },
      });
      const outcome1 = await cadence.tick(Date.now());
      assert.equal(outcome1.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED);
      assert.ok(workerCalls.some((c) => c.task === SNAPSHOT_WORKER_TASK.BACKUP_CHECKPOINT),
        'BACKUP_CHECKPOINT ran on worker');
      const walCall1 = workerCalls.find(
        (c) => c.task === SNAPSHOT_WORKER_TASK.WAL_CHECKPOINT_PASSIVE);
      assert.ok(walCall1, 'WAL_CHECKPOINT_PASSIVE ran on worker');
      assert.equal(walCall1.taskPayload.allowTruncate, true);
      assert.equal(walCall1.result.truncate?.busy, 0);
      assert.equal(
        mainPragmas.filter((sql) => sql.includes('wal_checkpoint')).length,
        0,
        'main thread never executed wal_checkpoint(PASSIVE) or wal_checkpoint(TRUNCATE)',
      );
      const walPath = `${dbPath}-wal`;
      assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0,
        'idle replica -wal truncated to 0 bytes off-thread');

      // Empirical regression witness for the 5,007 ms busy_timeout freeze:
      // an unregistered read-only connection acquiring a WAL read mark AFTER
      // compaction writes (so PASSIVE checkpoints all frames and reaches
      // TRUNCATE) must NOT stall the main V8 thread: off-thread busy_timeout=0
      // TRUNCATE immediately surfaces busy=1 in <15ms instead of blocking 5s.
      appendBatch(26, 50);
      mainPragmas.length = 0;
      workerCalls.length = 0;
      let unregisteredReader = null;
      t.after(() => {
        if (unregisteredReader?.open) unregisteredReader.close();
      });
      const contendedCadence = createPartitionSnapshotCadence({
        service,
        entryThreshold: 10,
        runWorkerTask: async (task, taskPayload) => {
          if (task === SNAPSHOT_WORKER_TASK.WAL_CHECKPOINT_PASSIVE) {
            unregisteredReader = new Database(dbPath, {readonly: true});
            unregisteredReader.exec('BEGIN');
            unregisteredReader.prepare('SELECT COUNT(*) AS n FROM items').get();
          }
          const result = await runSnapshotWorkerTask(task, taskPayload);
          workerCalls.push({task, taskPayload, result});
          return result;
        },
      });

      let maxLagMs = 0;
      let lastTick = performance.now();
      const heartbeat = setInterval(() => {
        const now = performance.now();
        const lag = now - lastTick - 5;
        if (lag > maxLagMs) maxLagMs = lag;
        lastTick = now;
      }, 5);
      const t0 = performance.now();
      let outcome2;
      try {
        outcome2 = await contendedCadence.tick(Date.now());
      } finally {
        clearInterval(heartbeat);
        if (unregisteredReader?.open) {
          unregisteredReader.exec('COMMIT');
          unregisteredReader.close();
        }
      }
      const elapsedMs = performance.now() - t0;
      assert.equal(outcome2.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED);
      const walCall2 = workerCalls.find(
        (c) => c.task === SNAPSHOT_WORKER_TASK.WAL_CHECKPOINT_PASSIVE);
      assert.ok(walCall2, 'worker WAL checkpoint ran while unregistered reader was active');
      assert.equal(walCall2.result.passive.busy, 0,
        'anti-vacuous: PASSIVE checkpointed all WAL frames so TRUNCATE path executed');
      assert.equal(walCall2.result.truncate?.busy, 1,
        'off-thread busy_timeout=0 TRUNCATE immediately surfaced busy=1 without blocking');
      assert.ok(maxLagMs < 100,
        `main-thread max lag (${maxLagMs.toFixed(1)} ms) stayed well below 5,000 ms busy_timeout`);
      assert.ok(elapsedMs < 1000,
        `tick completed in ${elapsedMs.toFixed(1)} ms without 5s busy_timeout freeze`);
      assert.equal(
        mainPragmas.filter((sql) => sql.includes('wal_checkpoint')).length,
        0,
        'zero main-thread wal_checkpoint calls during unregistered reader contention',
      );
    });

    it('W1.5 fences WAL_CHECKPOINT_PASSIVE dispatch when replica retires or catchup activates mid-compaction', async (t) => {
      const payload = Buffer.from('F'.repeat(1024), 'utf8').toString('base64');
      const seedWalEntries = (db, partitionId, fromIdx, toIdx) => {
        db.pragma('journal_mode = WAL');
        db.transaction(() => {
          const ins = db.prepare(
            'INSERT OR REPLACE INTO _raft_rs_log (group_id, log_index, term, entry_type, data) VALUES (?, ?, 1, 0, ?)',
          );
          for (let idx = fromIdx; idx <= toIdx; idx += 1) {
            ins.run(partitionId, idx, payload);
          }
          db.prepare('UPDATE _raft_rs_hard_state SET commit_index = ? WHERE group_id = ?')
            .run(toIdx, partitionId);
          db.prepare('UPDATE _raft_rs_applied_state SET applied_index = ? WHERE group_id = ?')
            .run(toIdx, partitionId);
        })();
      };

      // Case A: replica sets isShuttingDown during chunked log deletion -> no worker WAL dispatch.
      const fixA = seedCadenceFixture(t, 'cadence-wal-fence-retire-p1');
      seedWalEntries(fixA.db, fixA.partitionId, 1, 20);
      const serviceA = {
        partitionId: fixA.partitionId,
        tableName: 'items',
        dbPath: fixA.dbPath,
        db: fixA.db,
        role: RAFT_ROLE.LEADER,
        isShutdown: false,
        isShuttingDown: false,
      };
      let walWorkerCallsA = 0;
      const origPrepareA = fixA.db.prepare.bind(fixA.db);
      let trippedShutdown = false;
      fixA.db.prepare = (sql) => {
        if (!trippedShutdown && sql.includes('DELETE FROM _raft_rs_log')) {
          trippedShutdown = true;
          serviceA.isShuttingDown = true;
        }
        return origPrepareA(sql);
      };
      const cadenceA = createPartitionSnapshotCadence({
        service: serviceA,
        entryThreshold: 10,
        runWorkerTask: async (task, taskPayload) => {
          if (task === SNAPSHOT_WORKER_TASK.WAL_CHECKPOINT_PASSIVE) {
            walWorkerCallsA += 1;
          }
          return runSnapshotWorkerTask(task, taskPayload);
        },
      });
      const outcomeA = await cadenceA.tick(Date.now());
      assert.equal(trippedShutdown, true, 'anti-vacuous: shutdown tripped during log deletion');
      assert.equal(outcomeA.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED);
      assert.equal(walWorkerCallsA, 0,
        'retiring replica skips dispatching WAL_CHECKPOINT_PASSIVE to worker');

      // Case B: catchup install activates during chunked log deletion -> no worker WAL dispatch.
      const fixB = seedCadenceFixture(t, 'cadence-wal-fence-catchup-p1');
      seedWalEntries(fixB.db, fixB.partitionId, 1, 20);
      const serviceB = {
        partitionId: fixB.partitionId,
        tableName: 'items',
        dbPath: fixB.dbPath,
        db: fixB.db,
        role: RAFT_ROLE.LEADER,
        isShutdown: false,
        isShuttingDown: false,
      };
      let walWorkerCallsB = 0;
      let releaseCatchup = null;
      const origPrepareB = fixB.db.prepare.bind(fixB.db);
      let trippedCatchup = false;
      fixB.db.prepare = (sql) => {
        if (!trippedCatchup && sql.includes('DELETE FROM _raft_rs_log')) {
          trippedCatchup = true;
          releaseCatchup = pinCatchupInstallRoot(fixB.checkpointsRoot);
        }
        return origPrepareB(sql);
      };
      const cadenceB = createPartitionSnapshotCadence({
        service: serviceB,
        entryThreshold: 10,
        runWorkerTask: async (task, taskPayload) => {
          if (task === SNAPSHOT_WORKER_TASK.WAL_CHECKPOINT_PASSIVE) {
            walWorkerCallsB += 1;
          }
          return runSnapshotWorkerTask(task, taskPayload);
        },
      });
      try {
        const outcomeB = await cadenceB.tick(Date.now());
        assert.equal(trippedCatchup, true, 'anti-vacuous: catchup pin tripped during log deletion');
        assert.equal(outcomeB.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED);
        assert.equal(walWorkerCallsB, 0,
          'active catchup install skips dispatching WAL_CHECKPOINT_PASSIVE to worker');
      } finally {
        releaseCatchup?.();
        fixB.db.prepare = origPrepareB;
      }
    });
  });
});
