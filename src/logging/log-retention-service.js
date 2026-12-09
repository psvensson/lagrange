/**
 * Log Retention Service - Automatic cleanup of old log entries.
 * Uses table policies and a bounded row-count backstop to keep logs-p1 bounded.
 * Requirements: 27.8
 */

import {EventEmitter} from 'events';
import {ConfigurationManager} from '../config/configuration-manager.js';
import {CONFIG_KEY} from '../config/config-constants.js';
import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {createControlPlaneRuntimeBundle} from
  '../control-plane/control-plane-runtime-bundle.js';
import {PRESSURE_WORK_CLASS} from '../control-plane/pressure-governor.js';
import {
  createSystemMetadataGatewayRequiredError,
} from '../control-plane/system-metadata-access-error.js';
import {resolveTimeSource} from '../time/time-source.js';
import {
  LOG_RETENTION_DEFAULT,
  LOG_RETENTION_ERROR_MSG,
  LOG_RETENTION_LOG_MSG,
} from './logging-constants.js';

const SERVICE_NAME = 'LogRetentionService';
const WRITE_OPERATION = 'write';
const LOG_RETENTION_ERROR_CODE = Object.freeze({
  SELECT_FAILED: 'LOG_RETENTION_SELECT_FAILED',
  DELETE_FAILED: 'LOG_RETENTION_DELETE_FAILED',
});
const LOG_RETENTION_FAILURE_DETAIL = Object.freeze({
  SELECT_UNAVAILABLE: 'Failed to read expired log entries',
  DELETE_FAILED: 'Failed to delete expired log entries',
});
const LOG_RETENTION_CLEANUP_GATE = Object.freeze({
  RUN: 'run',
  SKIP_STOPPED: 'stopped',
  SKIP_NOT_LEADER: 'not_leader',
  SKIP_AUTHORITY_UNAVAILABLE: 'authority_unavailable',
});
const LOG_RETENTION_LEADERSHIP_STATE = Object.freeze({
  LEADER: 'leader',
  NOT_LEADER: 'not_leader',
  UNAVAILABLE: 'unavailable',
});

const INITIAL_CLEANUP_DELAY_MS = 5000;
const CLEANUP_EVENT_NAME = 'cleanup';
const SQL_PLACEHOLDER = '?';
const SQL_LIST_SEPARATOR = ', ';
const BACKGROUND_WORK_OPTIONS = Object.freeze({
  workClass: PRESSURE_WORK_CLASS.BACKGROUND,
});
const BACKGROUND_LEADER_READ_OPTIONS = Object.freeze({
  workClass: PRESSURE_WORK_CLASS.BACKGROUND,
  preferLeader: true,
});

const DEFAULT_CONFIG = Object.freeze({
  retentionPeriodMs: LOG_RETENTION_DEFAULT.RETENTION_PERIOD_MS,
  cleanupIntervalMs: LOG_RETENTION_DEFAULT.CLEANUP_INTERVAL_MS,
  batchSize: LOG_RETENTION_DEFAULT.BATCH_SIZE,
  maxDeletesPerRun: LOG_RETENTION_DEFAULT.MAX_DELETES_PER_RUN,
  maxRetainedRows: LOG_RETENTION_DEFAULT.MAX_RETAINED_ROWS,
});

const retentionLogMessages = Object.freeze({
  initialized: LOG_RETENTION_LOG_MSG.INITIALIZED,
  shutdown: LOG_RETENTION_LOG_MSG.SHUTDOWN,
  schedulerStart: LOG_RETENTION_LOG_MSG.SCHEDULER_START,
  schedulerStopped: LOG_RETENTION_LOG_MSG.SCHEDULER_STOPPED,
  runningCleanup: LOG_RETENTION_LOG_MSG.RUNNING_CLEANUP,
  cleanupCompleted: LOG_RETENTION_LOG_MSG.CLEANUP_COMPLETED,
  retentionSet: LOG_RETENTION_LOG_MSG.RETENTION_SET,
});

function createLogRetentionQueryError(code, defaultDetail, queryResult = null) {
  const detail =
    typeof queryResult?.error === 'string' && queryResult.error.length > 0 ?
      queryResult.error :
      defaultDetail;
  const error = new Error(detail);
  error.code = code;
  if (typeof queryResult?.errorCode === 'string') {
    error.sourceErrorCode = queryResult.errorCode;
  }
  error.retryable = true;
  return error;
}

function extractSelectedLogRows(selectResult) {
  if (selectResult?.success !== true) {
    throw createLogRetentionQueryError(
      LOG_RETENTION_ERROR_CODE.SELECT_FAILED,
      LOG_RETENTION_FAILURE_DETAIL.SELECT_UNAVAILABLE,
      selectResult,
    );
  }
  if (Array.isArray(selectResult.results)) {
    return selectResult.results;
  }
  if (Array.isArray(selectResult.rows)) {
    return selectResult.rows;
  }
  throw createLogRetentionQueryError(
    LOG_RETENTION_ERROR_CODE.SELECT_FAILED,
    LOG_RETENTION_FAILURE_DETAIL.SELECT_UNAVAILABLE,
    selectResult,
  );
}

function resolvePositiveRetentionOption(explicitValue, configValue, defaultValue) {
  if (Number.isFinite(explicitValue) && explicitValue > 0) {
    return Math.floor(explicitValue);
  }
  if (Number.isFinite(configValue) && configValue > 0) {
    return Math.floor(configValue);
  }
  return defaultValue;
}

function resolveNonNegativeRetentionOption(explicitValue, defaultValue) {
  if (Number.isFinite(explicitValue) && explicitValue >= 0) {
    return Math.floor(explicitValue);
  }
  return defaultValue;
}

function bindLogsLeadershipChecker(options) {
  if (options.isLogsLeader) {
    return options.isLogsLeader;
  }
  const cdc = options.cdcIntegrationService;
  if (cdc) {
    return () => cdc.canWriteSystemTableLocally(SYSTEM_TABLE_NAME.LOGS) === true;
  }
  return null;
}

function resolveLogRetentionSettings(options, config) {
  return {
    retentionPeriodMs: resolvePositiveRetentionOption(
      options.retentionPeriodMs,
      config.get(CONFIG_KEY.LOGGING_RETENTION_PERIOD_MS),
      LOG_RETENTION_DEFAULT.RETENTION_PERIOD_MS,
    ),
    cleanupIntervalMs: resolvePositiveRetentionOption(
      options.cleanupIntervalMs,
      config.get(CONFIG_KEY.LOGGING_CLEANUP_INTERVAL_MS),
      LOG_RETENTION_DEFAULT.CLEANUP_INTERVAL_MS,
    ),
    batchSize: resolvePositiveRetentionOption(
      options.batchSize,
      config.get(CONFIG_KEY.LOGGING_CLEANUP_BATCH_SIZE),
      LOG_RETENTION_DEFAULT.BATCH_SIZE,
    ),
    maxDeletesPerRun: resolvePositiveRetentionOption(
      options.maxDeletesPerRun,
      config.get(CONFIG_KEY.LOGGING_MAX_DELETES_PER_RUN),
      LOG_RETENTION_DEFAULT.MAX_DELETES_PER_RUN,
    ),
    maxRetainedRows: resolveNonNegativeRetentionOption(
      options.maxRetainedRows,
      LOG_RETENTION_DEFAULT.MAX_RETAINED_ROWS,
    ),
  };
}

function unrefTimer(handle) {
  handle?.unref?.();
}

/**
 * LogRetentionService manages automatic cleanup of old and excess log entries.
 * It uses table policies and a bounded row-count backstop.
 */
class LogRetentionService extends EventEmitter {
  static instance = null;

  /**
   * Create a new LogRetentionService.
   * @param {Object} options - Configuration options.
   * @private
   */
  constructor(options = {}) {
    super();

    this.sqlQueryEngine = options.sqlQueryEngine ?? null;
    this.tablePolicyService = options.tablePolicyService ?? null;
    this.controlPlaneSystemTableGateway =
      options.controlPlaneSystemTableGateway ?? null;
    this.logsLeadershipChecker = bindLogsLeadershipChecker(options);
    this.timeSource = resolveTimeSource(options);

    const config = ConfigurationManager.getInstance();
    const settings = resolveLogRetentionSettings(options, config);
    this.retentionPeriodMs = settings.retentionPeriodMs;
    this.cleanupIntervalMs = settings.cleanupIntervalMs;
    this.batchSize = settings.batchSize;
    this.maxDeletesPerRun = settings.maxDeletesPerRun;
    this.maxRetainedRows = settings.maxRetainedRows;

    // State
    this.initialized = false;
    this.stopped = false;
    this.initialCleanupTimer = null;
    this.cleanupTimer = null;
    this.isRunning = false;
    this.lastCleanupTime = null;
    this.totalDeleted = 0;
    this.totalOverflowDeleted = 0;
    this.cleanupCount = 0;

    // Logging (use console to avoid recursion)
    this.logger = options.logger ?? console;
  }

  /**
   * Get the singleton instance.
   * @return {LogRetentionService} The log retention service instance.
   */
  static getInstance() {
    if (!LogRetentionService.instance) {
      LogRetentionService.instance = new LogRetentionService();
    }
    return LogRetentionService.instance;
  }

  /**
   * Reset the singleton instance (for testing).
   */
  static resetInstance() {
    if (LogRetentionService.instance) {
      LogRetentionService.instance.shutdown();
    }
    LogRetentionService.instance = null;
  }

  /**
   * Initialize the log retention service.
   * @param {Object} options - Initialization options.
   * @param {Object} options.sqlQueryEngine - SQL query engine.
   * @param {Object} options.tablePolicyService - Table policy service.
   */
  initialize(options = {}) {
    if (this.initialized) {
      return;
    }

    this.stopped = false;
    if (options.sqlQueryEngine) {
      this.sqlQueryEngine = options.sqlQueryEngine;
    }
    if (options.tablePolicyService) {
      this.tablePolicyService = options.tablePolicyService;
    }
    if (options.controlPlaneSystemTableGateway) {
      this.controlPlaneSystemTableGateway = options.controlPlaneSystemTableGateway;
    }
    const checker = bindLogsLeadershipChecker(options);
    if (checker) {
      this.logsLeadershipChecker = checker;
    }

    this.initialized = true;
    this.logger.log(retentionLogMessages.initialized);
  }

  resolveLeadershipState() {
    if (!this.logsLeadershipChecker) {
      this.logger.warn(LOG_RETENTION_ERROR_MSG.LEADERSHIP_CHECKER_MISSING);
      return LOG_RETENTION_LEADERSHIP_STATE.UNAVAILABLE;
    }
    try {
      return this.logsLeadershipChecker() === true ?
        LOG_RETENTION_LEADERSHIP_STATE.LEADER :
        LOG_RETENTION_LEADERSHIP_STATE.NOT_LEADER;
    } catch (error) {
      this.logger.warn(
        LOG_RETENTION_ERROR_MSG.LEADERSHIP_CHECK_FAILED,
        error?.message ?? String(error),
      );
      return LOG_RETENTION_LEADERSHIP_STATE.UNAVAILABLE;
    }
  }

  canRunCleanupBatch() {
    return !this.stopped &&
      this.resolveLeadershipState() === LOG_RETENTION_LEADERSHIP_STATE.LEADER;
  }

  resolveCleanupGate() {
    if (this.stopped) {
      return LOG_RETENTION_CLEANUP_GATE.SKIP_STOPPED;
    }
    const state = this.resolveLeadershipState();
    if (state === LOG_RETENTION_LEADERSHIP_STATE.LEADER) {
      return LOG_RETENTION_CLEANUP_GATE.RUN;
    }
    return state === LOG_RETENTION_LEADERSHIP_STATE.UNAVAILABLE ?
      LOG_RETENTION_CLEANUP_GATE.SKIP_AUTHORITY_UNAVAILABLE :
      LOG_RETENTION_CLEANUP_GATE.SKIP_NOT_LEADER;
  }

  /**
   * Start the automatic cleanup scheduler.
   */
  startScheduler() {
    if (this.cleanupTimer) {
      return;
    }

    this.stopped = false;
    this.logger.log(retentionLogMessages.schedulerStart(this.cleanupIntervalMs));

    // Run initial cleanup after a short delay
    this.initialCleanupTimer = this.timeSource.setTimeout(() => {
      this.initialCleanupTimer = null;
      if (this.stopped) {
        return;
      }
      this.runCleanup().catch((error) => {
        this.logger.error(LOG_RETENTION_ERROR_MSG.INITIAL_CLEANUP_FAILED, error.message);
      });
    }, INITIAL_CLEANUP_DELAY_MS);
    unrefTimer(this.initialCleanupTimer);

    // Schedule periodic cleanup
    this.cleanupTimer = this.timeSource.setInterval(() => {
      if (this.stopped) {
        return;
      }
      this.runCleanup().catch((error) => {
        this.logger.error(LOG_RETENTION_ERROR_MSG.SCHEDULED_CLEANUP_FAILED, error.message);
      });
    }, this.cleanupIntervalMs);
    unrefTimer(this.cleanupTimer);
  }

  /**
   * Stop the automatic cleanup scheduler.
   */
  stopScheduler() {
    if (this.initialCleanupTimer) {
      this.timeSource.clearTimeout(this.initialCleanupTimer);
      this.initialCleanupTimer = null;
    }
    if (this.cleanupTimer) {
      this.timeSource.clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
      this.logger.log(retentionLogMessages.schedulerStopped);
    }
  }

  /**
   * Run a cleanup cycle (time-based expiration + bounded row-count backstop).
   * @return {Promise<Object>} Cleanup result.
   */
  async runCleanup() {
    if (this.isRunning) {
      return {
        success: false,
        error: LOG_RETENTION_ERROR_MSG.CLEANUP_IN_PROGRESS,
        deleted: 0,
      };
    }
    const cleanupGate = this.resolveCleanupGate();
    if (cleanupGate !== LOG_RETENTION_CLEANUP_GATE.RUN) {
      return {
        success: true,
        skipped: true,
        reason: cleanupGate,
        deleted: 0,
      };
    }

    this.isRunning = true;
    const startTime = this.timeSource.now();

    try {
      const retentionPeriodMs = await this.getRetentionPeriod();
      const cutoffTime = this.timeSource.now() - retentionPeriodMs;

      this.logger.log(
        retentionLogMessages.runningCleanup(new Date(cutoffTime).toISOString()),
      );

      const timeExpiredDeleted = await this.runTimeExpiredDeleteLoop(cutoffTime);
      const remainingBudget = Math.max(0, this.maxDeletesPerRun - timeExpiredDeleted);
      const overflowDeleted = remainingBudget > 0 && this.maxRetainedRows > 0 ?
        await this.runOverflowDeleteLoop(remainingBudget) :
        0;
      const totalDeleted = timeExpiredDeleted + overflowDeleted;

      const duration = this.timeSource.now() - startTime;
      this.lastCleanupTime = this.timeSource.now();
      this.totalDeleted += totalDeleted;
      this.totalOverflowDeleted += overflowDeleted;
      this.cleanupCount += 1;

      this.logger.log(
        retentionLogMessages.cleanupCompleted(totalDeleted, duration),
      );

      this.emit(CLEANUP_EVENT_NAME, {
        deleted: totalDeleted,
        timeExpiredDeleted,
        overflowDeleted,
        duration,
        cutoffTime,
      });

      return {
        success: true,
        deleted: totalDeleted,
        timeExpiredDeleted,
        overflowDeleted,
        duration,
        cutoffTime,
      };
    } catch (error) {
      this.logger.error(LOG_RETENTION_ERROR_MSG.CLEANUP_FAILED, error.message);
      throw error;
    } finally {
      this.isRunning = false;
    }
  }

  async runTimeExpiredDeleteLoop(cutoffTime) {
    let deleted = 0;
    let iterations = 0;
    const maxIterations = Math.ceil(this.maxDeletesPerRun / this.batchSize);

    while (iterations < maxIterations && this.canRunCleanupBatch()) {
      const batchLimit = Math.min(this.batchSize, this.maxDeletesPerRun - deleted);
      if (batchLimit <= 0) {
        break;
      }
      const deletedInBatch = await this.deleteExpiredLogs(cutoffTime, batchLimit);
      deleted += deletedInBatch;
      iterations += 1;
      if (deletedInBatch < batchLimit) {
        break;
      }
    }
    return deleted;
  }

  async runOverflowDeleteLoop(budget) {
    let deleted = 0;
    let iterations = 0;
    const maxIterations = Math.ceil(budget / this.batchSize);

    while (iterations < maxIterations && this.canRunCleanupBatch()) {
      const batchLimit = Math.min(this.batchSize, budget - deleted);
      if (batchLimit <= 0) {
        break;
      }
      const deletedInBatch = await this.deleteOverflowLogs(
        this.maxRetainedRows,
        batchLimit,
      );
      deleted += deletedInBatch;
      iterations += 1;
      if (deletedInBatch < batchLimit) {
        break;
      }
    }
    return deleted;
  }

  requireGateway() {
    const gateway = this.getControlPlaneSystemTableGateway();
    if (!gateway) {
      throw createSystemMetadataGatewayRequiredError({
        serviceName: SERVICE_NAME,
        tableName: SYSTEM_TABLE_NAME.LOGS,
        operation: WRITE_OPERATION,
        message: LOG_RETENTION_ERROR_MSG.ENGINE_NOT_AVAILABLE,
      });
    }
    return gateway;
  }

  async deleteSelectedLogRows(gateway, selectedRows) {
    if (selectedRows.length === 0) {
      return 0;
    }
    const placeholders = selectedRows.map(() => SQL_PLACEHOLDER).join(SQL_LIST_SEPARATOR);
    const logIds = selectedRows.map((row) => row.log_id);
    const deleteSQL =
      `DELETE FROM ${SYSTEM_TABLE_NAME.LOGS} WHERE log_id IN (${placeholders})`;
    const deleteResult = await gateway.executeQuery(
      deleteSQL,
      logIds,
      BACKGROUND_WORK_OPTIONS,
    );
    if (deleteResult?.success !== true) {
      throw createLogRetentionQueryError(
        LOG_RETENTION_ERROR_CODE.DELETE_FAILED,
        LOG_RETENTION_FAILURE_DETAIL.DELETE_FAILED,
        deleteResult,
      );
    }
    return typeof deleteResult.affectedRows === 'number' ?
      deleteResult.affectedRows :
      selectedRows.length;
  }

  /**
   * Delete old log entries.
   * @param {number} cutoffTime - Timestamp before which to delete.
   * @param {number} limit - Maximum number to delete.
   * @return {Promise<number>} Number of entries deleted.
   * @private
   */
  async deleteExpiredLogs(cutoffTime, limit) {
    const gateway = this.requireGateway();
    const selectSQL =
      `SELECT log_id FROM ${SYSTEM_TABLE_NAME.LOGS}` +
      ' WHERE timestamp < ? ORDER BY timestamp ASC LIMIT ?';
    const selectResult = await gateway.executeQuery(
      selectSQL,
      [cutoffTime, limit],
      BACKGROUND_LEADER_READ_OPTIONS,
    );
    const selectedRows = extractSelectedLogRows(selectResult);
    return this.deleteSelectedLogRows(gateway, selectedRows);
  }

  /**
   * Delete oldest log entries exceeding the bounded row-count cap.
   * @param {number} maxRetainedRows - Maximum log rows to retain.
   * @param {number} limit - Maximum number to delete in this batch.
   * @return {Promise<number>} Number of overflow entries deleted.
   * @private
   */
  async deleteOverflowLogs(maxRetainedRows, limit) {
    const gateway = this.requireGateway();
    const selectSQL =
      `SELECT log_id FROM ${SYSTEM_TABLE_NAME.LOGS}` +
      ' ORDER BY timestamp DESC, log_id DESC LIMIT ? OFFSET ?';
    const selectResult = await gateway.executeQuery(
      selectSQL,
      [limit, maxRetainedRows],
      BACKGROUND_LEADER_READ_OPTIONS,
    );
    const selectedRows = extractSelectedLogRows(selectResult);
    return this.deleteSelectedLogRows(gateway, selectedRows);
  }

  /**
   * Get the retention period from table policy or default.
   * @return {Promise<number>} Retention period in milliseconds.
   * @private
   */
  async getRetentionPeriod() {
    if (this.tablePolicyService) {
      try {
        const policy =
          await this.tablePolicyService.getTablePolicy(
            SYSTEM_TABLE_NAME.LOGS,
          );
        if (policy && policy.retentionPeriodMs) {
          return policy.retentionPeriodMs;
        }
      } catch (policyErr) {
        this.logger.warn(
          LOG_RETENTION_ERROR_MSG.CLEANUP_FAILED, policyErr.message,
        );
      }
    }

    return this.retentionPeriodMs;
  }

  /**
   * Set the retention period.
   * @param {number} periodMs - Retention period in milliseconds.
   */
  setRetentionPeriod(periodMs) {
    if (periodMs < 0) {
      throw new Error(LOG_RETENTION_ERROR_MSG.RETENTION_PERIOD_NEGATIVE);
    }
    this.retentionPeriodMs = periodMs;
    this.logger.log(retentionLogMessages.retentionSet(periodMs));
  }

  /**
   * Get service statistics.
   * @return {Object} Service statistics.
   */
  getStats() {
    return {
      initialized: this.initialized,
      isRunning: this.isRunning,
      lastCleanupTime: this.lastCleanupTime,
      totalDeleted: this.totalDeleted,
      totalOverflowDeleted: this.totalOverflowDeleted,
      cleanupCount: this.cleanupCount,
      retentionPeriodMs: this.retentionPeriodMs,
      cleanupIntervalMs: this.cleanupIntervalMs,
      maxRetainedRows: this.maxRetainedRows,
    };
  }

  /**
   * Check if the service is initialized.
   * @return {boolean} True if initialized.
   */
  isInitialized() {
    return this.initialized;
  }

  /**
   * Shutdown the service.
   */
  shutdown() {
    this.stopped = true;
    this.stopScheduler();
    this.initialized = false;
    this.removeAllListeners();
    this.logger.log(retentionLogMessages.shutdown);
  }

  /**
   * @return {ControlPlaneSystemTableGateway|null}
   * @private
   */
  getControlPlaneSystemTableGateway() {
    if (this.controlPlaneSystemTableGateway) {
      return this.controlPlaneSystemTableGateway;
    }
    if (!this.sqlQueryEngine) {
      return null;
    }
    this.controlPlaneSystemTableGateway = createControlPlaneRuntimeBundle({
      getSqlQueryEngine: () => this.sqlQueryEngine,
    }).controlPlaneSystemTableGateway;
    return this.controlPlaneSystemTableGateway;
  }
}

export {
  LogRetentionService,
  DEFAULT_CONFIG,
};
