/**
 * Log Retention Service Tests
 * Requirements: 27.8
 */

import Database from 'better-sqlite3';
import {test} from '../../src/test-helpers/tap.js';
import {
  SYSTEM_TABLE_NAME,
  SYSTEM_TABLE_SCHEMAS,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {generateCreateTableSQL} from '../../src/bootstrap/system-table-schema-sql.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {
  LogRetentionService,
  DEFAULT_CONFIG,
} from '../../src/logging/log-retention-service.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';

// Initialize configuration before tests
test('setup', async (t) => {
  ConfigurationManager.resetInstance();
  LogRetentionService.resetInstance();

  const config = ConfigurationManager.getInstance();
  config.initialize({node: {id: 'test-node'}});
  t.pass('configuration initialized');
});

test('LogRetentionService singleton', async (t) => {
  LogRetentionService.resetInstance();
  const instance1 = LogRetentionService.getInstance();
  const instance2 = LogRetentionService.getInstance();
  t.equal(instance1, instance2, 'should return the same instance');
  LogRetentionService.resetInstance();
});

test('LogRetentionService initialization', async (t) => {
  LogRetentionService.resetInstance();
  const service = LogRetentionService.getInstance();

  t.notOk(service.isInitialized(), 'should not be initialized before initialize()');

  service.initialize();

  t.ok(service.isInitialized(), 'should be initialized after initialize()');

  const stats = service.getStats();
  t.equal(stats.totalDeleted, 0, 'should have zero total deleted');
  t.equal(stats.cleanupCount, 0, 'should have zero cleanup count');
  t.notOk(stats.isRunning, 'should not be running');

  LogRetentionService.resetInstance();
});

test('LogRetentionService default config', async (t) => {
  t.equal(DEFAULT_CONFIG.retentionPeriodMs, 24 * 60 * 60 * 1000, 'should have 24 hour retention');
  t.equal(DEFAULT_CONFIG.cleanupIntervalMs, 5 * 60 * 1000, 'should have 5 minute interval');
  t.equal(DEFAULT_CONFIG.batchSize, 100, 'should have bounded batch size');
  t.equal(DEFAULT_CONFIG.maxDeletesPerRun, 1000, 'should have bounded max deletes per run');
  t.equal(DEFAULT_CONFIG.maxRetainedRows, 20000, 'should have bounded row-count backstop');
});

test('LogRetentionService setRetentionPeriod', async (t) => {
  LogRetentionService.resetInstance();
  const service = LogRetentionService.getInstance();
  service.initialize();

  service.setRetentionPeriod(24 * 60 * 60 * 1000); // 1 day

  const stats = service.getStats();
  t.equal(stats.retentionPeriodMs, 24 * 60 * 60 * 1000, 'should update retention period');

  LogRetentionService.resetInstance();
});

test('LogRetentionService setRetentionPeriod rejects negative', async (t) => {
  LogRetentionService.resetInstance();
  const service = LogRetentionService.getInstance();
  service.initialize();

  t.throws(() => {
    service.setRetentionPeriod(-1000);
  }, 'should reject negative retention period');

  LogRetentionService.resetInstance();
});

test('LogRetentionService runCleanup without engine throws error', async (t) => {
  LogRetentionService.resetInstance();
  const service = LogRetentionService.getInstance();
  service.initialize({isLogsLeader: () => true});

  try {
    await service.runCleanup();
    t.fail('should throw error');
  } catch (error) {
    t.ok(error.message.includes('not available'), 'should have error message');
    t.equal(error.code, 'SYSTEM_METADATA_GATEWAY_REQUIRED',
      'should expose typed gateway-required code');
    t.equal(error.outcome, 'owner_not_ready',
      'should expose owner_not_ready outcome');
  }

  LogRetentionService.resetInstance();
});

test('LogRetentionService runCleanup with mock engine - no logs to delete', async (t) => {
  LogRetentionService.resetInstance();

  const mockEngine = {
    executeQuery: async (sql) => {
      if (sql.includes('SELECT')) {
        return {success: true, results: [], count: 0};
      }
      return {success: true, affectedRows: 0};
    },
  };

  const service = LogRetentionService.getInstance();
  service.initialize({sqlQueryEngine: mockEngine, isLogsLeader: () => true});

  const result = await service.runCleanup();

  t.ok(result.success, 'should succeed');
  t.equal(result.deleted, 0, 'should delete 0 entries');
  t.ok(result.cutoffTime, 'should have cutoff time');

  LogRetentionService.resetInstance();
});

test('LogRetentionService runCleanup with mock engine - deletes logs', async (t) => {
  LogRetentionService.resetInstance();

  const mockLogs = [
    {log_id: 'log-1'},
    {log_id: 'log-2'},
    {log_id: 'log-3'},
  ];

  let selectCalled = false;
  let deleteCalled = false;

  const mockEngine = {
    executeQuery: async (sql, params) => {
      if (sql.includes('SELECT')) {
        if (sql.includes('OFFSET')) {
          return {success: true, results: [], count: 0};
        }
        selectCalled = true;
        return {success: true, results: mockLogs, count: 3};
      }
      if (sql.includes('DELETE')) {
        deleteCalled = true;
        t.ok(Array.isArray(params), 'delete should use parameterized ids');
        t.ok(params.includes('log-1'), 'should include log-1');
        t.ok(params.includes('log-2'), 'should include log-2');
        t.ok(params.includes('log-3'), 'should include log-3');
        return {success: true, affectedRows: 3};
      }
      return {success: true};
    },
  };

  const service = LogRetentionService.getInstance();
  service.initialize({sqlQueryEngine: mockEngine, isLogsLeader: () => true});

  const result = await service.runCleanup();

  t.ok(selectCalled, 'should call SELECT');
  t.ok(deleteCalled, 'should call DELETE');
  t.ok(result.success, 'should succeed');
  t.equal(result.deleted, 3, 'should delete 3 entries');

  const stats = service.getStats();
  t.equal(stats.totalDeleted, 3, 'should update total deleted');
  t.equal(stats.cleanupCount, 1, 'should update cleanup count');
  t.ok(stats.lastCleanupTime, 'should update last cleanup time');

  LogRetentionService.resetInstance();
});

test('LogRetentionService runCleanup prevents concurrent runs', async (t) => {
  LogRetentionService.resetInstance();

  let _queryCount = 0;
  const mockEngine = {
    executeQuery: async (_sql) => {
      _queryCount++;
      // Simulate slow query
      await new Promise((resolve) => setTimeout(resolve, 50));
      return {success: true, results: [], count: 0};
    },
  };

  const service = LogRetentionService.getInstance();
  service.initialize({sqlQueryEngine: mockEngine, isLogsLeader: () => true});

  // Start two cleanups concurrently
  const [result1, result2] = await Promise.all([
    service.runCleanup(),
    service.runCleanup(),
  ]);

  // One should succeed, one should fail
  const successes = [result1, result2].filter((r) => r.success);
  const failures = [result1, result2].filter((r) => !r.success);

  t.equal(successes.length, 1, 'one should succeed');
  t.equal(failures.length, 1, 'one should fail');
  t.ok(failures[0].error.includes('already in progress'), 'should indicate already running');

  LogRetentionService.resetInstance();
});

test('LogRetentionService runCleanup batches deletes', async (t) => {
  LogRetentionService.resetInstance();

  let selectCount = 0;
  let deleteCount = 0;

  const mockEngine = {
    executeQuery: async (sql) => {
      if (sql.includes('SELECT')) {
        selectCount++;
        // Return full batch first time, empty second time
        if (selectCount === 1) {
          return {
            success: true,
            results: Array(10).fill(null).map((_, i) => ({log_id: `log-${i}`})),
            count: 10,
          };
        }
        return {success: true, results: [], count: 0};
      }
      if (sql.includes('DELETE')) {
        deleteCount++;
        return {success: true, affectedRows: 10};
      }
      return {success: true};
    },
  };

  const service = new LogRetentionService({
    sqlQueryEngine: mockEngine,
    batchSize: 10,
    maxRetainedRows: 0,
    isLogsLeader: () => true,
  });
  service.initialize();

  const result = await service.runCleanup();

  t.ok(result.success, 'should succeed');
  t.equal(result.deleted, 10, 'should delete 10 entries');
  t.equal(selectCount, 2, 'should call SELECT twice (batch + check for more)');
  t.equal(deleteCount, 1, 'should call DELETE once');

  await service.shutdown();
});

test('LogRetentionService uses table policy retention period', async (t) => {
  LogRetentionService.resetInstance();

  const customRetentionMs = 24 * 60 * 60 * 1000; // 1 day
  let capturedCutoff = null;

  const mockEngine = {
    executeQuery: async (sql, params) => {
      if (sql.includes('SELECT') &&
          sql.includes('timestamp < ?') &&
          Array.isArray(params)) {
        capturedCutoff = params[0];
      }
      return {success: true, results: [], count: 0};
    },
  };

  const mockPolicyService = {
    getTablePolicy: (tableName) => {
      if (tableName === 'logs') {
        return {retentionPeriodMs: customRetentionMs};
      }
      return null;
    },
  };

  const service = LogRetentionService.getInstance();
  service.initialize({
    sqlQueryEngine: mockEngine,
    tablePolicyService: mockPolicyService,
    isLogsLeader: () => true,
  });

  const beforeCleanup = Date.now();
  await service.runCleanup();

  t.ok(capturedCutoff, 'should capture cutoff time');
  // Cutoff should be approximately now - 1 day
  const expectedCutoff = beforeCleanup - customRetentionMs;
  const tolerance = 1000; // 1 second tolerance
  t.ok(
    Math.abs(capturedCutoff - expectedCutoff) < tolerance,
    'should use policy retention period',
  );

  LogRetentionService.resetInstance();
});

test('LogRetentionService emits cleanup event', async (t) => {
  LogRetentionService.resetInstance();

  const mockEngine = {
    executeQuery: async () => ({success: true, results: [], count: 0}),
  };

  const service = LogRetentionService.getInstance();
  service.initialize({sqlQueryEngine: mockEngine, isLogsLeader: () => true});

  let eventReceived = false;
  service.on('cleanup', (data) => {
    eventReceived = true;
    t.ok(data.deleted !== undefined, 'should have deleted count');
    t.ok(data.duration !== undefined, 'should have duration');
    t.ok(data.cutoffTime !== undefined, 'should have cutoff time');
  });

  await service.runCleanup();

  t.ok(eventReceived, 'should emit cleanup event');

  LogRetentionService.resetInstance();
});

test('LogRetentionService shutdown', async (t) => {
  LogRetentionService.resetInstance();
  const service = LogRetentionService.getInstance();
  service.initialize();

  service.shutdown();

  t.notOk(service.isInitialized(), 'should not be initialized after shutdown');

  LogRetentionService.resetInstance();
});

test('LogRetentionService enforces maxRetainedRows row cap with real SQLite schema', async (t) => {
  const db = new Database(':memory:');
  t.teardown(() => db.close());
  const logsSchema = SYSTEM_TABLE_SCHEMAS.find(
    (schema) => schema.tableName === SYSTEM_TABLE_NAME.LOGS,
  );
  db.exec(generateCreateTableSQL(logsSchema));

  const nowMs = 1_700_000_000_000;
  const timeSource = new VirtualTimeSource({startMs: nowMs});
  const insertLog = db.prepare(
    'INSERT INTO logs (log_id, timestamp, level, node_id, message, created_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?)',
  );
  // Insert 12 fresh rows (all well within 24h TTL!) so ONLY maxRetainedRows triggers cleanup.
  for (let i = 1; i <= 12; i += 1) {
    insertLog.run(
      `log-${String(i).padStart(2, '0')}`,
      nowMs - (13 - i) * 1000,
      'INFO',
      'node-1',
      `msg-${i}`,
      nowMs - (13 - i) * 1000,
    );
  }

  const capturedSelectOptions = [];
  const sqliteEngine = {
    async executeQuery(sql, params = [], options = {}) {
      if (/^SELECT\b/iu.test(sql.trim())) {
        capturedSelectOptions.push(options);
        const results = db.prepare(sql).all(...params);
        return {success: true, results, count: results.length};
      }
      const info = db.prepare(sql).run(...params);
      return {success: true, affectedRows: info.changes};
    },
  };

  const service = new LogRetentionService({
    sqlQueryEngine: sqliteEngine,
    timeSource,
    retentionPeriodMs: 24 * 60 * 60 * 1000,
    batchSize: 3,
    maxDeletesPerRun: 5,
    maxRetainedRows: 4,
    isLogsLeader: () => true,
  });
  service.initialize();

  // First run is bounded by maxDeletesPerRun=5 (deletes 5 of 8 overflow rows).
  const firstRun = await service.runCleanup();
  t.equal(firstRun.success, true, 'first bounded cleanup should succeed');
  t.equal(firstRun.deleted, 5, 'first run should honor maxDeletesPerRun cap');
  t.equal(firstRun.overflowDeleted, 5, 'all 5 deletes should come from overflow backstop');

  // Second run removes the remaining 3 overflow rows, leaving the newest 4 rows.
  const secondRun = await service.runCleanup();
  t.equal(secondRun.success, true, 'second cleanup should succeed');
  t.equal(secondRun.deleted, 3, 'second run should delete remaining overflow rows');

  const remaining = db.prepare('SELECT log_id FROM logs ORDER BY timestamp ASC')
    .all()
    .map((row) => row.log_id);
  t.same(
    remaining,
    ['log-09', 'log-10', 'log-11', 'log-12'],
    'newest maxRetainedRows rows should be preserved',
  );
  t.ok(capturedSelectOptions.length > 0, 'select options should be captured');
  t.ok(
    capturedSelectOptions.every((opts) => opts?.preferLeader === true),
    'retention SELECT queries should explicitly request preferLeader: true',
  );
  service.shutdown();
});

test('LogRetentionService skips cleanup on non-leader and clears timers on shutdown', async (t) => {
  let queryCalls = 0;
  const mockEngine = {
    async executeQuery() {
      queryCalls += 1;
      return {success: true, results: []};
    },
  };
  const timeSource = new VirtualTimeSource({startMs: 1_700_000_000_000});
  const service = new LogRetentionService({
    sqlQueryEngine: mockEngine,
    timeSource,
    cdcIntegrationService: {canWriteSystemTableLocally: () => false},
  });
  service.initialize();
  service.startScheduler();
  t.ok(service.initialCleanupTimer !== null, 'initial timer should be scheduled');
  t.ok(service.cleanupTimer !== null, 'interval timer should be scheduled');

  const result = await service.runCleanup();
  t.equal(result.success, true, 'non-leader run should succeed without error');
  t.equal(result.skipped, true, 'non-leader run should be marked skipped');
  t.equal(result.reason, 'not_leader', 'non-leader skip reason should be explicit');
  t.equal(result.deleted, 0, 'non-leader should delete zero rows');
  t.equal(queryCalls, 0, 'non-leader should execute zero queries');

  service.shutdown();
  t.equal(service.initialCleanupTimer, null, 'initial timer should be cleared on shutdown');
  t.equal(service.cleanupTimer, null, 'interval timer should be cleared on shutdown');
});

test('LogRetentionService fails closed with authority_unavailable and warns when leadership checker is missing or throws', async (t) => {
  let queryCalls = 0;
  const mockEngine = {
    async executeQuery() {
      queryCalls += 1;
      return {success: true, results: []};
    },
  };
  const missingWarnings = [];
  const missingLogger = {
    log() {},
    warn(...args) {
      missingWarnings.push(args.join(' '));
    },
    error() {},
  };
  const missingCheckerService = new LogRetentionService({
    sqlQueryEngine: mockEngine,
    logger: missingLogger,
  });
  missingCheckerService.initialize();
  t.equal(missingCheckerService.canRunCleanupBatch(), false,
    'missing leadership checker must fail closed in canRunCleanupBatch');
  const missingResult = await missingCheckerService.runCleanup();
  t.equal(missingResult.success, true, 'missing checker returns structured skip result');
  t.equal(missingResult.skipped, true, 'missing checker marks run skipped');
  t.equal(missingResult.reason, 'authority_unavailable',
    'missing checker reports explicit authority_unavailable reason');
  t.equal(missingResult.deleted, 0, 'missing checker deletes zero rows');
  t.ok(missingWarnings.length >= 1, 'missing checker logs explicit warning');
  missingCheckerService.shutdown();

  const throwingWarnings = [];
  const throwingLogger = {
    log() {},
    warn(...args) {
      throwingWarnings.push(args.join(' '));
    },
    error() {},
  };
  const throwingCheckerService = new LogRetentionService({
    sqlQueryEngine: mockEngine,
    logger: throwingLogger,
    isLogsLeader: () => {
      throw new Error('leadership oracle unreachable');
    },
  });
  throwingCheckerService.initialize();
  t.equal(throwingCheckerService.canRunCleanupBatch(), false,
    'throwing leadership checker must fail closed in canRunCleanupBatch');
  const throwingResult = await throwingCheckerService.runCleanup();
  t.equal(throwingResult.success, true, 'throwing checker returns structured skip result');
  t.equal(throwingResult.skipped, true, 'throwing checker marks run skipped');
  t.equal(throwingResult.reason, 'authority_unavailable',
    'throwing checker reports explicit authority_unavailable reason');
  t.equal(throwingResult.deleted, 0, 'throwing checker deletes zero rows');
  t.ok(
    throwingWarnings.some((msg) => msg.includes('leadership oracle unreachable')),
    'throwing checker logs warning with failure detail',
  );
  t.equal(queryCalls, 0, 'neither missing nor throwing checker executes any cleanup query');
  throwingCheckerService.shutdown();
});

test('cleanup', async (t) => {
  LogRetentionService.resetInstance();
  ConfigurationManager.resetInstance();
  t.pass('cleanup complete');
});
