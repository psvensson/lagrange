import test from 'node:test';
import assert from 'node:assert/strict';

import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  LogsTableService,
  LOGS_TABLE_DEFAULT,
} from '../../src/logging/logs-table-service.js';
import {CONTROL_PLANE_ROLLOUT_REQUIRED} from
  '../../src/runtime/control-plane-rollout-controls.js';

const ROLLOUT_CONTROLS = Object.freeze({
  [CONTROL_PLANE_ROLLOUT_REQUIRED.LOGS_TABLE_SERVICE[0]]: true,
});

function createLogEntry(id, level, message = `msg-${id}`) {
  return {
    logId: `log-${id}`,
    timestamp: 1_700_000_000_000 + id,
    level,
    nodeId: 'node-1',
    message,
    createdAt: 1_700_000_000_000 + id,
  };
}

function createFakeClock(startMs = 1_700_000_000_000) {
  let nowMs = startMs;
  const scheduled = [];
  let intervalFn = null;
  let intervalMs = null;
  let nextHandle = 1;
  return {
    now: () => nowMs,
    advance(ms) {
      nowMs += ms;
    },
    setTimeoutFn(fn, delay) {
      const handle = {id: nextHandle++, fn, delay, cleared: false, unref() {}};
      scheduled.push(handle);
      return handle;
    },
    clearTimeoutFn(handle) {
      if (handle) handle.cleared = true;
    },
    setIntervalFn(fn, delay) {
      intervalFn = fn;
      intervalMs = delay;
      return {id: nextHandle++, cleared: false, unref() {}};
    },
    clearIntervalFn(handle) {
      if (handle) handle.cleared = true;
    },
    scheduled,
    triggerInterval() {
      return intervalFn?.();
    },
    getIntervalMs: () => intervalMs,
  };
}

test('LogsTableService defers timeout/leadership/raft errors and sheds non-critical logs under sustained saturation while preserving local Pino logs',
  async (t) => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    LogsTableService.resetInstance();
    const config = ConfigurationManager.getInstance();
    config.initialize({node: {id: 'node-1'}});

    const loggingService = LoggingService.getInstance();
    loggingService.initialize({
      nodeId: 'node-1',
      level: 'info',
      prettyPrint: false,
    });
    const localInfoMessages = [];
    const originalPinoInfo = loggingService.logger.info.bind(loggingService.logger);
    loggingService.logger.info = (...args) => {
      localInfoMessages.push(args);
      return originalPinoInfo(...args);
    };

    t.after(async () => {
      LogsTableService.resetInstance();
      LoggingService.resetInstance();
      ConfigurationManager.resetInstance();
    });

    const clock = createFakeClock();
    let failWrites = true;
    const writtenBatches = [];
    const logsOwner = {
      async upsertLogs(rows) {
        if (failWrites) {
          const error = new Error('Query timeout waiting for logs-p1 Raft proposal');
          error.code = 'QUERY_TIMEOUT';
          throw error;
        }
        writtenBatches.push(rows);
        return {success: true};
      },
    };

    const service = new LogsTableService({
      rolloutControls: ROLLOUT_CONTROLS,
      logsOwner,
      batchSize: 100,
      flushChunkSize: 10,
      retryDelayMs: 500,
      pressureMaxRetryDelayMs: 5000,
      saturationFailureThreshold: LOGS_TABLE_DEFAULT.SATURATION_FAILURE_THRESHOLD,
      saturationMaxRetryDelayMs: 30000,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
    });
    service.initialize({logsOwner});

    // Failures #1 and #2: defer immediately (no inline retry loop!), not yet in saturation shedding.
    await service.writeLogEntry(createLogEntry(1, 'INFO', 'info-1'));
    await service.writeLogEntry(createLogEntry(2, 'ERROR', 'err-1'));
    await service.flush({scheduleThroughWorkClass: false});
    assert.equal(service.getStats().consecutiveDeferredWriteFailures, 1);
    assert.equal(service.getStats().saturationModeActive, false);
    assert.equal(service.getStats().pendingWrites, 2, 'failure #1 retains batch');

    clock.advance(10_000);
    await service.flush({scheduleThroughWorkClass: false});
    assert.equal(service.getStats().consecutiveDeferredWriteFailures, 2);
    assert.equal(service.getStats().saturationModeActive, false);

    // Failure #3 hits saturationFailureThreshold=3 -> sheds INFO/WARN and backs off up to saturationMaxRetryDelayMs!
    clock.advance(10_000);
    await service.flush({scheduleThroughWorkClass: false});
    const saturatedStats = service.getStats();
    assert.equal(saturatedStats.saturationModeActive, true, 'saturation mode engages on 3rd failure');
    assert.equal(saturatedStats.saturationShedWrites, 1, 'INFO entry shed under saturation');
    assert.equal(saturatedStats.pendingWrites, 1, 'ERROR entry retained under saturation');

    // Newly arriving non-critical INFO/WARN logs are shed immediately from logs-p1,
    // while local LoggingService Pino stdout stream STILL emits them!
    loggingService.info('local-structured-info-preserved');
    await service.writeLogEntry(createLogEntry(3, 'INFO', 'shed-incoming-info'));
    await service.writeLogEntry(createLogEntry(4, 'WARN', 'shed-incoming-warn'));
    await service.writeLogEntry(createLogEntry(5, 'ERROR', 'keep-incoming-error'));

    const duringShedStats = service.getStats();
    assert.equal(duringShedStats.saturationShedWrites, 3, 'incoming INFO+WARN shed immediately');
    assert.equal(duringShedStats.pendingWrites, 2, 'only ERROR entries retained');
    assert.ok(
      localInfoMessages.some((args) =>
        args.some((arg) => typeof arg === 'string' && arg.includes('local-structured-info-preserved')),
      ),
      'local structured stdout/stderr logging MUST remain unaffected during logs-p1 saturation',
    );

    // Escalate several more failures -> retry delay caps at saturationMaxRetryDelayMs (30s).
    for (let i = 0; i < 6; i += 1) {
      clock.advance(60_000);
      await service.flush({scheduleThroughWorkClass: false});
    }
    const deferWindowMs = service.getStats().writeDeferredUntilMs - clock.now();
    assert.equal(deferWindowMs, 30000, 'saturation backoff must cap at saturationMaxRetryDelayMs');

    // Recover logs-p1: next flush succeeds, clears saturation mode, resumes INFO persistence.
    failWrites = false;
    clock.advance(60_000);
    const written = await service.flush({scheduleThroughWorkClass: false});
    assert.equal(written, 2, 'retained ERROR entries flush on recovery');
    assert.equal(service.getStats().saturationModeActive, false, 'saturation mode clears on recovery');
    assert.equal(service.getStats().consecutiveWriteFailures, 0);

    await service.writeLogEntry(createLogEntry(6, 'INFO', 'info-after-recovery'));
    assert.equal(service.getStats().pendingWrites, 1, 'INFO accepted again after recovery');
    await service.shutdown();
  });

test('LogsTableService periodic flush timer enforces bounded flushChunkSize and wires operational retention lifecycle',
  async (t) => {
    ConfigurationManager.resetInstance();
    LogsTableService.resetInstance();
    const config = ConfigurationManager.getInstance();
    config.initialize({node: {id: 'node-1'}});

    t.after(() => {
      LogsTableService.resetInstance();
      ConfigurationManager.resetInstance();
    });

    const clock = createFakeClock();
    const writtenCounts = [];
    const logsOwner = {
      async upsertLogs(rows) {
        writtenCounts.push(rows.length);
        return {success: true};
      },
    };
    const fakeGateway = {
      readAuthoritativeRows: async () => ({success: false, error: 'unused'}),
      deleteSystemTableRow: async () => ({success: true}),
      executeQuery: async () => ({success: true, results: []}),
    };
    const fakeCdc = {
      canWriteSystemTableLocally: () => false,
    };

    const service = new LogsTableService({
      rolloutControls: ROLLOUT_CONTROLS,
      logsOwner,
      batchSize: 100,
      flushChunkSize: 3,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
    });
    service.initialize({
      logsOwner,
      cdcIntegrationService: fakeCdc,
      controlPlaneSystemTableGateway: fakeGateway,
    });

    assert.ok(
      service.retentionCoordinator !== null,
      'operational retention lifecycle should start when gateway and cdcIntegrationService are provided',
    );
    assert.equal(service.retentionCoordinator.getStats().started, true);

    // Queue 7 entries; a single periodic interval tick must flush at most flushChunkSize=3!
    for (let i = 1; i <= 7; i += 1) {
      await service.writeLogEntry(createLogEntry(i, 'INFO', `chunk-${i}`));
    }
    clock.triggerInterval();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writtenCounts, [3], 'periodic flush must bound each tick to flushChunkSize');
    assert.equal(service.getStats().pendingWrites, 4, 'remaining entries stay queued for continuation');

    const coordinator = service.retentionCoordinator;
    await service.shutdown();
    assert.equal(service.retentionCoordinator, null);
    assert.equal(coordinator.getStats().started, false, 'shutdown must stop retention lifecycle');
  });
