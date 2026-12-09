import {
  LOGGING_ERROR_MSG,
  LOGGING_LOG_MSG,
} from './logging-constants.js';
import {
  LOCAL_NUM_ZERO,
  LOCAL_NUM_ONE,
  LOCAL_STR_CONNECTION_TO_NODE,
  LOCAL_STR_CLOSED,
  DEFERRABLE_WRITE_ERROR_CODES,
  DEFERRABLE_WRITE_ERROR_FRAGMENTS,
  MIN_YIELD_MS,
  MIN_SLEEP_MS,
} from './logs-table-service-constants.js';
import {
  WAIT_BOUND_SPENT_SINK,
  reportWaitBoundSpent,
} from './wait-bound-spent.js';

const LOGS_TABLE_WRITE_RETRIES_WAIT = Object.freeze({
  wait: 'LOGS_TABLE_DEFAULT.MAX_RETRIES',
  awaited: 'one log entry written to the logs table',
});

/**
 * Report the logs sink's own spent retry budget. It is part of the logs
 * sink, so it is written to the console sink only: a line written back into
 * the logs table that just refused a write would queue another write.
 * @param {Object} service - The logs-table service.
 * @param {Error|null} lastError - The last write failure.
 * @private
 */
function reportWriteRetriesSpent(service, lastError) {
  reportWaitBoundSpent(service.logger, {
    ...LOGS_TABLE_WRITE_RETRIES_WAIT,
    boundMs: null,
    sink: WAIT_BOUND_SPENT_SINK.CONSOLE_ONLY,
    lastObserved: () => ({
      attempts: service.maxRetries,
      retryDelayMs: service.retryDelayMs,
      lastError: lastError?.message ?? null,
      lastErrorCode: lastError?.code ?? null,
      pendingWrites: service.pendingWrites?.length ?? null,
    }),
  });
}

/**
 * Determine whether one logs-table write failure should defer the owner
 * instead of retrying every buffered entry inline.
 * @param {Error} error
 * @return {boolean}
 * @private
 */
function shouldDeferWriteError(error) {
  if (!error) {
    return false;
  }
  if (error?.deferRetry === true ||
      DEFERRABLE_WRITE_ERROR_CODES.has(error?.code)) {
    return true;
  }
  if (Number.isFinite(error?.retryAfterMs) &&
      error.retryAfterMs > LOCAL_NUM_ZERO) {
    return true;
  }
  const message = error?.message || String(error);
  if (message.includes(LOCAL_STR_CONNECTION_TO_NODE) &&
      message.includes(LOCAL_STR_CLOSED)) {
    return true;
  }
  return DEFERRABLE_WRITE_ERROR_FRAGMENTS.some((fragment) =>
    message.includes(fragment),
  );
}

const logsTableServiceFlushHelperMethods = {
  /**
   * Schedule a continuation flush for pending queued entries.
   * @private
   */
  scheduleContinuationFlush(delayOverrideMs = this.flushYieldMs) {
    if (this.isShuttingDown === true) {
      return;
    }
    const delayMs = Number.isFinite(delayOverrideMs) &&
      delayOverrideMs >= MIN_YIELD_MS ?
      Math.floor(delayOverrideMs) :
      this.flushYieldMs;
    const dueAtMs = this.now() + delayMs;
    if (this.flushContinuationTimer &&
        Number.isFinite(this.flushContinuationDueAtMs) &&
        this.flushContinuationDueAtMs <= dueAtMs) {
      return;
    }

    if (this.flushContinuationTimer) {
      this.clearTimeoutFn(this.flushContinuationTimer);
    }

    this.flushContinuationDueAtMs = dueAtMs;
    this.flushContinuationTimer = this.setTimeoutFn(() => {
      this.flushContinuationTimer = null;
      this.flushContinuationDueAtMs = null;
      this.flush({
        maxEntries: this.flushChunkSize,
        yieldPending: true,
      }).catch((error) => {
        console.error(LOGGING_ERROR_MSG.PERIODIC_FLUSH_FAILED, error.message);
      });
    }, delayMs);

    if (this.flushContinuationTimer.unref) {
      this.flushContinuationTimer.unref();
    }
  },

  /**
   * Write a batch of entries with retry logic.
   * @param {Array<Object>} entries - Log entries to write.
   * @return {Promise<boolean>} True if write succeeded.
   * @private
   */
  async writeBatchWithRetry(entries) {
    return this.writeEntryWithRetry(entries);
  },

  /**
   * Write a single entry or batch of entries with retry logic.
   * @param {Object|Array<Object>} entryOrEntries - Log entry or batch to write.
   * @return {Promise<boolean>} True if write succeeded.
   * @private
   */
  async writeEntryWithRetry(entryOrEntries) {
    const entries = Array.isArray(entryOrEntries) ?
      entryOrEntries :
      [entryOrEntries];
    let lastError = null;

    for (let attempt = LOCAL_NUM_ZERO; attempt < this.maxRetries; attempt++) {
      try {
        await this.writeEntriesToTable(entries);
        return true;
      } catch (error) {
        lastError = error;
        if (this.isShuttingDown === true || this.shouldDeferWriteError(error)) {
          throw error;
        }
        if (attempt < this.maxRetries - LOCAL_NUM_ONE) {
          await this.sleep(this.retryDelayMs * (attempt + LOCAL_NUM_ONE));
        }
      }
    }

    reportWriteRetriesSpent(this, lastError);
    const error = lastError || new Error(LOGGING_ERROR_MSG.WRITE_ENTRY_FAILED);
    throw error;
  },

  /**
   * Check whether logs-table writes are currently in a defer window.
   * @return {boolean}
   * @private
   */
  isWriteDeferred() {
    if (!Number.isFinite(this.writeDeferredUntilMs) ||
        this.writeDeferredUntilMs <= LOCAL_NUM_ZERO) {
      return false;
    }
    if (this.now() >= this.writeDeferredUntilMs) {
      this.writeDeferredUntilMs = LOCAL_NUM_ZERO;
      return false;
    }
    return true;
  },

  /**
   * Return remaining defer time for the logs-table writer.
   * @return {number}
   * @private
   */
  getRemainingWriteDeferMs() {
    if (!this.isWriteDeferred()) {
      return LOCAL_NUM_ZERO;
    }
    return Math.max(MIN_SLEEP_MS, this.writeDeferredUntilMs - this.now());
  },

  /**
   * Resolve one defer delay after a transient logs-table write failure.
   * @param {Error} error
   * @return {number}
   * @private
   */
  resolveWriteDeferMs(error) {
    const baseRetryAfterMs = Number.isFinite(error?.retryAfterMs) &&
      error.retryAfterMs > 0 ?
      Math.max(MIN_SLEEP_MS, Math.floor(error.retryAfterMs)) :
      Math.max(MIN_SLEEP_MS, this.retryDelayMs);
    const exponent = Math.max(0, this.consecutiveDeferredWriteFailures - 1);
    const scaledRetryAfterMs =
      baseRetryAfterMs * (this.pressureDeferBackoffMultiplier ** exponent);
    const maxRetryDelayMs = this.isSaturationSheddingActive() ?
      this.saturationMaxRetryDelayMs :
      this.pressureMaxRetryDelayMs;
    return Math.min(
      maxRetryDelayMs,
      Math.max(MIN_SLEEP_MS, Math.floor(scaledRetryAfterMs)),
    );
  },

  /**
   * Requeue the remaining batch and pause the logs-table writer briefly after
   * one transient control-plane failure. Under sustained logs-p1 saturation,
   * shed non-critical (< ERROR) log batches instead of piling up retries.
   * @param {Array<Object>} entries
   * @param {Error} error
   * @private
   */
  deferPendingWrites(entries, error) {
    if (this.isShuttingDown === true) {
      this.pendingWrites.length = LOCAL_NUM_ZERO;
      return;
    }
    this.consecutiveDeferredWriteFailures += LOCAL_NUM_ONE;
    this.consecutiveWriteFailures += LOCAL_NUM_ONE;
    const saturationActive = this.isSaturationSheddingActive();
    let entriesToRequeue = Array.isArray(entries) ? entries : [];
    let saturationShedCount = LOCAL_NUM_ZERO;
    if (saturationActive) {
      const shedResult = this.shedNonCriticalEntriesForSaturation(entriesToRequeue);
      entriesToRequeue = shedResult.retainedEntries;
      saturationShedCount = shedResult.shedCount;
    }
    const requeuedEntries = entriesToRequeue.length;
    if (requeuedEntries > LOCAL_NUM_ZERO) {
      this.pendingWrites = entriesToRequeue.concat(this.pendingWrites);
    }
    const droppedEntries = saturationShedCount + this.trimPendingWritesUnderPressure();
    const retryAfterMs = this.resolveWriteDeferMs(error);
    const desiredUntilMs = this.now() + retryAfterMs;
    this.writeDeferredUntilMs = Math.max(
      this.writeDeferredUntilMs || LOCAL_NUM_ZERO,
      desiredUntilMs,
    );
    this.scheduleContinuationFlush(retryAfterMs);
    if (saturationActive && saturationShedCount > LOCAL_NUM_ZERO) {
      console.warn(
        LOGGING_LOG_MSG.logsShedBySaturation(
          saturationShedCount,
          this.consecutiveWriteFailures,
          retryAfterMs,
        ),
        {
          shedCount: saturationShedCount,
          totalSaturationShedWrites: this.saturationShedWrites,
          consecutiveWriteFailures: this.consecutiveWriteFailures,
          consecutiveDeferredWriteFailures: this.consecutiveDeferredWriteFailures,
          retryAfterMs,
          pendingWrites: this.pendingWrites.length,
        },
      );
    }
    console.warn(
      LOGGING_LOG_MSG.logsWriteDeferred(
        retryAfterMs,
        this.pendingWrites.length,
      ),
      {
        error: error?.message || String(error),
        retryAfterMs,
        pendingWrites: this.pendingWrites.length,
        retainedPressureBacklogCap: this.getRetainedPressureBacklogCap(),
        maxPendingWrites: this.maxPendingWrites,
        isWriting: false,
        requeuedEntries,
        droppedEntries,
        saturationModeActive: saturationActive,
        saturationShedWrites: this.saturationShedWrites,
      },
    );
  },

  /**
   * Start the periodic flush timer.
   * @private
   */
  startFlushTimer() {
    if (this.flushTimer) {
      return;
    }

    this.flushTimer = this.setIntervalFn(() => {
      this.flush({
        maxEntries: this.flushChunkSize,
        yieldPending: true,
      }).catch((error) => {
        console.error(LOGGING_ERROR_MSG.PERIODIC_FLUSH_FAILED, error.message);
      });
    }, this.flushIntervalMs);

    // Don't prevent process exit
    if (this.flushTimer.unref) {
      this.flushTimer.unref();
    }
  },

  /**
   * Stop the periodic flush timer.
   * @private
   */
  stopFlushTimer() {
    if (this.flushTimer) {
      this.clearIntervalFn(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.flushContinuationTimer) {
      this.clearTimeoutFn(this.flushContinuationTimer);
      this.flushContinuationTimer = null;
    }
    this.flushContinuationDueAtMs = null;
  },

  /**
   * Sleep for a specified duration.
   * @param {number} ms - Milliseconds to sleep.
   * @return {Promise<void>}
   * @private
   */
  sleep(ms) {
    return new Promise((resolve) => this.setTimeoutFn(resolve, ms));
  },
};

const {
  scheduleContinuationFlush,
  writeBatchWithRetry,
  writeEntryWithRetry,
  isWriteDeferred,
  getRemainingWriteDeferMs,
  resolveWriteDeferMs,
  deferPendingWrites,
  startFlushTimer,
  stopFlushTimer,
  sleep,
} = logsTableServiceFlushHelperMethods;

export {
  scheduleContinuationFlush,
  writeBatchWithRetry,
  writeEntryWithRetry,
  isWriteDeferred,
  getRemainingWriteDeferMs,
  shouldDeferWriteError,
  resolveWriteDeferMs,
  deferPendingWrites,
  startFlushTimer,
  stopFlushTimer,
  sleep,
};
