/**
 * A spent wait on the logs-table write path never writes back into the logs
 * table: with the logs partition down, every failed log write may report a
 * spent wait, and each report must leave the number of queued log writes
 * unchanged (console sink only), or the reports would feed the table that
 * just failed.
 */

import {test} from '../../src/test-helpers/tap.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LogsTableService} from '../../src/logging/logs-table-service.js';
import {buildSystemTableBatchUpsert} from
  '../../src/cdc/cdc-system-table-mutation-sql-helpers.js';
import {CDCIntegrationService} from
  '../../src/cdc/cdc-integration-service.js';
import {TABLES} from '../../src/constants/index.js';
import {
  WAIT_BOUND_SPENT_EVENT,
  WAIT_BOUND_SPENT_OUTCOME,
  WaitBoundSpentReporter,
} from '../../src/logging/wait-bound-spent.js';

const FAILED_LOG_WRITES = 25;

async function persistingLogger(t) {
  ConfigurationManager.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: 'test-node'}});
  LoggingService.resetInstance();
  const logger = LoggingService.getInstance();
  logger.initialize({nodeId: 'test-node', level: 'error'});
  const queued = [];
  await logger.onLogsTableReady((entry) => {
    queued.push(entry);
  });
  queued.length = 0;
  t.teardown(() => LoggingService.resetInstance());
  return {logger, queued};
}

function spent(scope, index) {
  return {
    wait: 'partition_execution_deadline',
    awaited: 'successful partition delivery before the execution deadline',
    boundMs: 1000,
    elapsedMs: 1000 + index,
    lastObserved: {attempt: index},
    scope,
  };
}

test('logs partition down: spent-wait reports of the logs path queue no ' +
  'log writes', async (t) => {
  const {logger, queued} = await persistingLogger(t);
  const reporter = new WaitBoundSpentReporter({now: () => 0});
  const logsScopes = [
    {partitionId: 'logs-p1', nodeId: 'n1'},
    {partitionId: 'logs-p7', nodeId: 'n1'},
    {tableName: 'logs', ownerName: 'logs-owner'},
  ];
  for (let index = 0; index < FAILED_LOG_WRITES; index += 1) {
    const scope = logsScopes[index % logsScopes.length];
    t.equal(reporter.report(logger, spent(scope, index)),
      WAIT_BOUND_SPENT_OUTCOME.LOGGED, 'still reported (console sink)');
  }
  t.equal(queued.length, 0, 'queued log writes did not grow');

  reporter.report(logger, spent({partitionId: 'nodes-p1'}, 0));
  t.equal(queued.length, 1,
    'a spent wait off the logs path still persists (the table path works)');
});

test('the logs sink\'s own spent retry budget is reported console-only and ' +
  'queues no log write', async (t) => {
  const {logger, queued} = await persistingLogger(t);
  const consoleOnly = [];
  logger.logConsoleOnly = (level, message, context) => {
    consoleOnly.push({level, message, context});
  };
  LogsTableService.resetInstance();
  let attempts = 0;
  const service = new LogsTableService({
    logsOwner: {
      async upsertLog() {
        attempts += 1;
        throw new Error('logs partition has no leader');
      },
      async upsertLogs() {
        attempts += 1;
        throw new Error('logs partition has no leader');
      },
    },
    maxRetries: 2,
    retryDelayMs: 1,
  });
  service.initialize();
  t.teardown(() => LogsTableService.resetInstance());
  await t.rejects(service.writeEntryWithRetry({
    logId: 'log-1', timestamp: 1, level: 'INFO', nodeId: 'n1',
    message: 'm', createdAt: 1,
  }), /no leader/, 'the exhausted write still throws as before');
  t.equal(attempts, 2, 'the retry count is unchanged');
  const spentLines = consoleOnly.filter(
    (line) => line.context?.event === WAIT_BOUND_SPENT_EVENT);
  t.equal(spentLines.length, 1, 'one console-only spent-wait ERROR');
  t.equal(spentLines[0].level, 'error');
  t.equal(spentLines[0].context.wait, 'LOGS_TABLE_DEFAULT.MAX_RETRIES');
  t.equal(spentLines[0].context.lastObserved.attempts, 2);
  t.equal(queued.length, 0, 'no log write queued by the report');
});

test('LogsTableService batches pending rows into one upsertLogs call and ' +
  'buildSystemTableUpsertManySql rejects services table', async (t) => {
  LogsTableService.resetInstance();
  const batches = [];
  let continuations = 0;
  const service = new LogsTableService({
    logsOwner: {
      async upsertLogs(rows) {
        batches.push(rows);
        return {success: true};
      },
    },
    flushChunkSize: 8,
    maxRetries: 1,
    setTimeoutFn(fn) {
      continuations += 1;
      return setTimeout(fn, 1000);
    },
    clearTimeoutFn(id) {
      clearTimeout(id);
    },
  });
  service.initialize();
  t.teardown(() => {
    service.shutdown?.();
    LogsTableService.resetInstance();
  });

  for (let index = 0; index < 5; index += 1) {
    service.pendingWrites.push({
      logId: `batch-log-${index}`,
      timestamp: 100 + index,
      level: 'INFO',
      nodeId: 'n1',
      message: `msg-${index}`,
      createdAt: 100 + index,
    });
  }

  await service.flush({maxEntries: 8, yieldPending: true});
  t.equal(batches.length, 1, 'all 5 queued rows flushed in one batch call');
  t.equal(batches[0].length, 5, 'single batch carried all 5 rows');
  t.equal(continuations, 0, 'no continuation scheduled when queue drained');

  const multiSql = buildSystemTableBatchUpsert(TABLES.LOGS, [
    {log_id: 'a', message: 'm1'},
    {log_id: 'b', message: 'm2'},
  ]);
  t.match(multiSql.sql, /INSERT OR REPLACE INTO logs/u);
  t.same(multiSql.params, ['a', 'm1', 'b', 'm2']);
  const cdcStub = Object.create(CDCIntegrationService.prototype);
  await t.rejects(
    cdcStub.upsertSystemTableRows(TABLES.SERVICES, [{service_id: 's1'}]),
    /services/iu,
    'multi-row upsert refuses TABLES.SERVICES',
  );
});

test('deliverySource and targetService naming logs-p1 route wait_bound_spent ' +
  'to console-only without queueing writes into logs', async (t) => {
  const {logger, queued} = await persistingLogger(t);
  const consoleOnly = [];
  logger.logConsoleOnly = (level, message, context) => {
    consoleOnly.push({level, message, context});
  };
  const reporter = new WaitBoundSpentReporter({now: () => 5000});

  const logsScopes = [
    {deliverySource: 'control-plane:write:logs', targetNodeId: 'node-2'},
    {deliverySource: 'control-plane:read:logs:batch-1', targetNodeId: 'node-2'},
    {deliverySource: 'transport:logs-writer'},
    {deliverySource: 'query:insert:logs', targetNodeId: 'node-2'},
    {deliverySource: 'cdc:insert:logs', targetNodeId: 'node-2'},
    {deliverySource: 'cdc_batch:logs:4', targetNodeId: 'node-2'},
    {deliverySource: 'target:node-2/partition/logs-p1', targetNodeId: 'node-2'},
    {targetService: 'node-2/partition/logs-p1', messageId: 'm-1'},
  ];
  for (let index = 0; index < logsScopes.length; index += 1) {
    t.equal(
      reporter.report(logger, spent(logsScopes[index], index)),
      WAIT_BOUND_SPENT_OUTCOME.LOGGED,
      `logs-origin scope #${index} is still reported console-only`,
    );
  }
  t.equal(queued.length, 0, '0 queued logs writes from logs-origin wait_bound_spent');
  t.equal(consoleOnly.length, logsScopes.length, 'all routed to console-only sink');

  // Uppercase LOGS statement execution failure also routes console-only
  // (SELECT keeps ast.table === 'LOGS' un-normalized, proving
  // resolveSystemTableName(ast?.table) === SYSTEM_TABLE_NAME.LOGS works).
  const {SQLQueryEngineStatementExecution} = await import(
    '../../src/query/sql-query-engine-statement-execution.js'
  );
  const {SqlParseCache} = await import('../../src/query/sql-parse-cache.js');
  const consoleCalls = [];
  const regularErrorCalls = [];
  const fakeEngine = Object.assign(
    Object.create(SQLQueryEngineStatementExecution.prototype),
    {
      nodeId: 'node-1',
      logger: {
        debug() {},
        info() {},
        warn() {},
        error(msg, ctx) {
          regularErrorCalls.push({msg, ctx});
        },
        logConsoleOnly(level, msg, ctx) {
          consoleCalls.push({level, msg, ctx});
        },
      },
      parseCache: new SqlParseCache(),
      resolveFormationAnswerForIngress: () => null,
      transactionCoordinator: {getTransaction: () => null},
      authorizeRuntimeServiceStatement: async () => null,
      evaluateQueryIngressPressure: () => null,
      executeSelect: async () => {
        throw new Error('logs-p1 unavailable');
      },
      buildCaughtQueryExecutionFailure: (err) => ({
        success: false,
        error: err.message,
      }),
    },
  );
  const uppercaseRes = await fakeEngine.executeQuery(
    'SELECT * FROM LOGS',
    [],
    {},
  );
  t.equal(uppercaseRes.success, false, 'uppercase LOGS failure still returns failure');
  t.equal(consoleCalls.length, 1,
    'uppercase LOGS execution failure routes through logConsoleOnly');
  t.equal(regularErrorCalls.length, 0,
    'uppercase LOGS execution failure does not call regular logger.error');

  const {defineMessageRouterPendingResponseLedger} = await import(
    '../../src/transport/message-router-pending-response-ledger.js'
  );
  class FakeRouter {}
  defineMessageRouterPendingResponseLedger(FakeRouter);
  let routerNowMs = 1000;
  let fireTimeout = null;
  const fakeRouter = Object.assign(new FakeRouter(), {
    nodeId: 'node-1',
    logger,
    nodeConnections: new Map(),
    pendingResponses: new Map(),
    retiredPendingResponses: new Map(),
    reconnectIntervalMs: 1000,
    messageTimeoutMs: 4000,
    nowFn: () => routerNowMs,
    stats: {messagesTimedOut: 0},
  });
  let rejectedError = null;
  const pending = {
    targetNodeId: 'node-2',
    deliverySource: 'control-plane:write:logs',
    responseContext: 'sql',
    timeoutId: null,
    clock: {
      now: () => routerNowMs,
      setTimeout: (fn) => {
        fireTimeout = fn;
        return 1;
      },
      clearTimeout() {},
    },
    reject: (err) => {
      rejectedError = err;
    },
  };
  fakeRouter.pendingResponses.set('msg-logs-1', pending);
  fakeRouter.armPendingResponseTimeout('msg-logs-1', 4000, pending);
  routerNowMs = 5000;
  fireTimeout();
  t.ok(rejectedError, 'pending response waiter still rejects on timeout');
  t.equal(queued.length, 0,
    'message-router timeout for control-plane:write:logs queues 0 logs writes');
  t.equal(
    consoleOnly.at(-1)?.context?.scope?.deliverySource,
    'control-plane:write:logs',
    'message-router timeout includes deliverySource in scope and goes console-only',
  );
});

test('LogsTableService sheds repetitive wait_bound_spent entries under pressure ' +
  'and logs a console-only drop summary', async (t) => {
  LogsTableService.resetInstance();
  let nowMs = 100_000;
  const consoleWarnings = [];
  const service = new LogsTableService({
    logsOwner: {
      async upsertLogs() {
        return {success: true};
      },
    },
    pressureHighWatermark: 1,
    maxPendingWrites: 50,
    now: () => nowMs,
  });
  service.logger = {
    log() {},
    warn(message, context) {
      consoleWarnings.push({message, context});
    },
    error() {},
  };
  service.initialize();
  t.teardown(() => {
    service.shutdown?.();
    LogsTableService.resetInstance();
  });

  // Put LogsTableService into pressure mode (deferred write window active).
  service.writeDeferredUntilMs = nowMs + 30_000;
  const makeWaitEntry = (index) => ({
    logId: `wb-${index}`,
    timestamp: nowMs,
    level: 'ERROR',
    nodeId: 'node-1',
    message: 'Wait bound spent',
    metadata: {
      event: 'wait_bound_spent',
      wait: 'MESSAGE_TIMEOUT_MS',
      scope: {partitionId: 'nodes-p1'},
    },
    createdAt: nowMs,
  });

  await service.writeLogEntry(makeWaitEntry(1));
  t.equal(service.pendingWrites.length, 1, 'first exemplar admitted under pressure');

  // Simulate flush clearing pendingWrites while pressure remains active: rate
  // limiter must still shed repetitive Wait bound spent entries within window.
  service.pendingWrites = [];
  await service.writeLogEntry(makeWaitEntry(2));
  await service.writeLogEntry(makeWaitEntry(3));
  t.equal(service.pendingWrites.length, 0,
    'repetitive Wait bound spent entries are shed across flushes within rate-limit window');
  t.equal(service.waitBoundSpentPressureDroppedCount, 2,
    'shed count recorded accurately');
  const shedSummaries = consoleWarnings.filter((entry) =>
    /wait_bound_spent/u.test(entry.message));
  t.equal(shedSummaries.length, 1,
    'throttled console-only drop summary emitted once for the burst');
  t.equal(shedSummaries[0].context.droppedSinceLastSummary, 1);

  // After the rate-limit window passes, a fresh exemplar is admitted again.
  nowMs += 11_000;
  await service.writeLogEntry(makeWaitEntry(4));
  t.equal(service.pendingWrites.length, 1,
    'fresh exemplar admitted after rate-limit window elapses');
});
