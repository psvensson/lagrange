import {NUM} from '../constants/index.js';

const LOG_LEVELS = Object.freeze([
  'trace',
  'debug',
  'info',
  'warn',
  'error',
  'fatal',
]);

const LOGGING_DEFAULT = Object.freeze({
  NODE_ID: 'unknown',
  LEVEL: 'info',
  MAX_BUFFER_SIZE: NUM.THOUSAND,
  PRETTY_PRINT: false,
  SHOW_METRICS_IN_CONSOLE: false,
  PERSIST_METRICS_LOGS: false,
  METRICS_DEFAULT_RESOLUTION_MS: NUM.THIRTY_THOUSAND,
  METRICS_DETAILED_WINDOW_ENABLED: false,
  METRICS_DETAILED_WINDOW_TTL_MS: 300000,
});

const LOGGING_DIAGNOSTICS_DEFAULT = Object.freeze({
  TOP_LIMIT: NUM.TEN,
  MAX_SUBSYSTEM_CARDINALITY: NUM.THOUSAND,
  MAX_METRIC_TAG_CARDINALITY: NUM.HUNDRED,
});

const LOGGING_PRETTY = Object.freeze({
  TARGET: 'pino-pretty',
  TRANSLATE_TIME: 'SYS:standard',
  COLORIZE: true,
  SINGLE_LINE: true,
});

const LOGGING_LOG_MSG = Object.freeze({
  LOGS_TABLE_READY: 'Logs table ready, flushing buffer',
  LOGS_TABLE_SERVICE_INITIALIZED: 'LogsTableService initialized',
  LOGS_TABLE_SERVICE_SHUTDOWN: 'LogsTableService shutdown',
  logsDroppedByBackpressure: (dropped, maxPendingWrites) =>
    `LogsTableService dropped ${dropped} logs (maxPendingWrites=${maxPendingWrites})`,
  logsShedBySaturation: (shedCount, consecutiveFailures, retryAfterMs) =>
    `LogsTableService shed ${shedCount} non-critical logs under logs-p1 saturation ` +
    `(consecutiveFailures=${consecutiveFailures}, retryAfterMs=${retryAfterMs})`,
  logsWriteDeferred: (retryAfterMs, pendingWrites) =>
    `LogsTableService deferred background writes for ${retryAfterMs}ms ` +
    `(pendingWrites=${pendingWrites})`,
  connectedLoggingService: (count) =>
    `Connected to LoggingService, flushed ${count} buffered entries`,
});

const LOGGING_ERROR_MSG = Object.freeze({
  LOGGING_SERVICE_REQUIRED: 'LoggingService must be initialized first',
  WRITE_ENTRY_FAILED: 'Failed to write log entry after retries:',
  PERIODIC_FLUSH_FAILED: 'Periodic flush failed:',
  OWNER_REQUIRED: 'LogsTableService requires logsOwner',
  NO_WRITE_MECHANISM: 'No write mechanism available for logs table',
});

const LOG_QUERY_DEFAULT = Object.freeze({
  DEFAULT_LIMIT: NUM.HUNDRED,
  MAX_LIMIT: NUM.THOUSAND * NUM.TEN,
  DEFAULT_TIME_RANGE_MS: 60 * 60 * NUM.THOUSAND,
});

const LOG_LEVEL_ORDER = Object.freeze({
  TRACE: 0,
  DEBUG: 1,
  INFO: 2,
  WARN: 3,
  ERROR: 4,
  FATAL: 5,
});

const LOG_QUERY_LOG_MSG = Object.freeze({
  INITIALIZED: 'LogQueryService initialized',
  SHUTDOWN: 'LogQueryService shutdown',
  QUERY_EXECUTION_FAILED: 'LogQueryService query execution failed',
});

const LOG_QUERY_ERROR_MSG = Object.freeze({
  ENGINE_NOT_AVAILABLE: 'SQL query engine not available',
  invalidOrderBy: (orderBy) => `Invalid orderBy column: ${orderBy}`,
  invalidOrderDir: (orderDir) => `Invalid orderDir value: ${orderDir}`,
});

const LOG_QUERY_ERROR_CODE = Object.freeze({
  ENGINE_NOT_AVAILABLE: 'ENGINE_NOT_AVAILABLE',
  QUERY_FAILED: 'QUERY_FAILED',
});

const LOG_RETENTION_HOURS_DEFAULT = 24;
const LOG_RETENTION_CLEANUP_MINUTES_DEFAULT = 5;
const LOG_RETENTION_MAX_ROWS_DEFAULT = 20000;

const LOG_RETENTION_DEFAULT = Object.freeze({
  RETENTION_PERIOD_MS: LOG_RETENTION_HOURS_DEFAULT * 60 * 60 * NUM.THOUSAND,
  CLEANUP_INTERVAL_MS: LOG_RETENTION_CLEANUP_MINUTES_DEFAULT * 60 * NUM.THOUSAND,
  BATCH_SIZE: NUM.HUNDRED,
  MAX_DELETES_PER_RUN: NUM.THOUSAND,
  MAX_RETAINED_ROWS: LOG_RETENTION_MAX_ROWS_DEFAULT,
});

const LOG_RETENTION_LOG_MSG = Object.freeze({
  INITIALIZED: 'LogRetentionService initialized',
  SHUTDOWN: 'LogRetentionService shutdown',
  SCHEDULER_START: (intervalMs) =>
    `Starting log retention scheduler (interval: ${intervalMs}ms)`,
  SCHEDULER_STOPPED: 'Log retention scheduler stopped',
  RUNNING_CLEANUP: (cutoffIso) => `Running log cleanup (cutoff: ${cutoffIso})`,
  CLEANUP_COMPLETED: (deleted, durationMs) =>
    `Log cleanup completed: ${deleted} entries deleted in ${durationMs}ms`,
  RETENTION_SET: (periodMs) => `Retention period set to ${periodMs}ms`,
});

const LOG_RETENTION_ERROR_MSG = Object.freeze({
  INITIAL_CLEANUP_FAILED: 'Initial cleanup failed:',
  SCHEDULED_CLEANUP_FAILED: 'Scheduled cleanup failed:',
  CLEANUP_FAILED: 'Log cleanup failed:',
  LEADERSHIP_CHECK_FAILED: 'Log retention leadership check failed:',
  LEADERSHIP_CHECKER_MISSING: 'Log retention leadership checker not configured',
  CLEANUP_IN_PROGRESS: 'Cleanup already in progress',
  ENGINE_NOT_AVAILABLE: 'SQL query engine not available',
  RETENTION_PERIOD_NEGATIVE: 'Retention period must be non-negative',
});

const LOGS_TABLE_DEFAULT = Object.freeze({
  BATCH_SIZE: NUM.HUNDRED,
  FLUSH_INTERVAL_MS: NUM.FIVE * NUM.THOUSAND,
  FLUSH_CHUNK_SIZE: 50,
  MAX_UPSERT_BATCH_ROWS: 50,
  FLUSH_YIELD_MS: NUM.FIVE,
  MAX_RETRIES: NUM.THREE,
  RETRY_DELAY_MS: NUM.THOUSAND,
  MAX_PENDING_WRITES: NUM.TEN_THOUSAND,
  PRESSURE_HIGH_WATERMARK: 512,
  PRESSURE_RETAINED_PENDING_WRITES: 128,
  PRESSURE_DEFER_BACKOFF_MULTIPLIER: 2,
  PRESSURE_MAX_RETRY_DELAY_MS: NUM.TEN * NUM.THOUSAND,
  SATURATION_FAILURE_THRESHOLD: NUM.THREE,
  SATURATION_MAX_RETRY_DELAY_MS: NUM.THIRTY_THOUSAND,
  BACKPRESSURE_WARNING_INTERVAL: NUM.THOUSAND,
  STARTUP_THROTTLED_BACKGROUND_FLUSH_THRESHOLD: NUM.HUNDRED,
  STARTUP_THROTTLED_BACKGROUND_FLUSH_CHUNK_SIZE: 1,
  STARTUP_THROTTLED_BACKGROUND_FLUSH_YIELD_MS: 50,
  BACKGROUND_FLUSH_CHUNK_SIZE: NUM.TEN * 2,
  BACKGROUND_FLUSH_YIELD_MS: NUM.FIVE,
});

const LOGGING_SUBSYSTEM = Object.freeze({
  MAIN: 'main',
  CONFIG: 'config',
});

// Readiness planning transition diagnostics are high-frequency operational
// traces (architecture/contracts/authority-and-recovery.md): they emit to the
// local structured log sink and never persist into Raft-replicated logs-p1.
const READINESS_ADMISSION_LOG_MSG = Object.freeze({
  ADMISSION_TRANSITION: 'Readiness planning admission transition',
  PUBLICATION_REFUSED: 'Readiness planning publication refused',
});

const NON_PERSISTED_DIAGNOSTIC_LOG_MESSAGES = Object.freeze(new Set([
  READINESS_ADMISSION_LOG_MSG.ADMISSION_TRANSITION,
  READINESS_ADMISSION_LOG_MSG.PUBLICATION_REFUSED,
]));

export {
  LOG_LEVELS,
  LOGGING_DEFAULT,
  LOGGING_DIAGNOSTICS_DEFAULT,
  LOGGING_ERROR_MSG,
  LOGGING_LOG_MSG,
  LOGGING_PRETTY,
  LOGGING_SUBSYSTEM,
  LOG_LEVEL_ORDER,
  LOG_QUERY_DEFAULT,
  LOG_QUERY_ERROR_CODE,
  LOG_QUERY_ERROR_MSG,
  LOG_QUERY_LOG_MSG,
  LOG_RETENTION_DEFAULT,
  LOG_RETENTION_ERROR_MSG,
  LOG_RETENTION_LOG_MSG,
  LOGS_TABLE_DEFAULT,
  NON_PERSISTED_DIAGNOSTIC_LOG_MESSAGES,
  READINESS_ADMISSION_LOG_MSG,
};
