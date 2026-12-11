import {
  APPLICATION_DATABASE_ERROR_CODE,
  APPLICATION_DATABASE_ERROR_MSG,
  APPLICATION_DATABASE_FAILURE_PROVENANCE,
  APPLICATION_DATABASE_LIMIT,
  APPLICATION_DATABASE_TRANSACTION_OUTCOME,
  APPLICATION_DATABASE_TRANSACTION_SETTLEMENT,
} from './query/application-database-constants.js';
import {
  createApplicationDatabaseError,
  isCoreBrandedApplicationDatabaseError,
} from './query/application-database-error.js';
import {projectEngineFailureCause} from
  './query/application-database-result.js';
import {
  snapshotEmbeddedEnvironment,
  snapshotEmbeddedFactoryConfiguration,
} from './embedded-lagrange-input.js';
import {reserveProcessRuntime} from './lagrange-runtime-process-claim.js';
import {reportWaitBoundSpent} from './logging/wait-bound-spent.js';

const EMBEDDED_RUNTIME_STATE = Object.freeze({
  CREATED: 'created',
  FAILED: 'failed',
  STARTED: 'started',
  STARTING: 'starting',
  STOPPED: 'stopped',
  STOPPING: 'stopping',
});
const STARTUP_MODULE_SPECIFIER = './lagrange-runtime-startup.js';
const AbortControllerConstructor = AbortController;
const LOCAL_STR_START = 'start';
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const promiseThen = Promise.prototype.then;
const reflectApply = Reflect.apply;
const dateNow = Date.now;
const EMBEDDED_STOP_WAIT = objectFreeze({
  wait: 'APPLICATION_DATABASE_LIMIT.STOP_TIMEOUT_MS',
  awaited: 'embedded runtime shutdownRuntime() settled',
});

function normalizeStartupFailure(error) {
  if (isCoreBrandedApplicationDatabaseError(error)) {
    return error;
  }
  return createApplicationDatabaseError(
    APPLICATION_DATABASE_ERROR_CODE.RUNTIME_START_FAILED,
    APPLICATION_DATABASE_ERROR_MSG.RUNTIME_START_FAILED,
    {
      cause: projectEngineFailureCause(error),
      operation: LOCAL_STR_START,
      provenance: APPLICATION_DATABASE_FAILURE_PROVENANCE.TRANSACTION_ADMISSION,
      transactionOutcome:
        APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED,
      transactionSettlement:
        APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.NOT_STARTED,
      storageRetrySafe: false,
    },
  );
}

function createStopTimeout() {
  return createApplicationDatabaseError(
    APPLICATION_DATABASE_ERROR_CODE.RUNTIME_STOP_TIMEOUT,
    APPLICATION_DATABASE_ERROR_MSG.RUNTIME_STOP_TIMEOUT,
  );
}

/**
 * Report the spent embedded stop bound (the library facade has no logger of
 * its own; the reporter falls back to the process logging service).
 * @param {number} stopTimeoutMs
 * @param {number} startedAtMs
 * @param {string} state - Handle state when the bound was spent.
 */
function reportEmbeddedStopSpent(stopTimeoutMs, startedAtMs, state) {
  reportWaitBoundSpent(null, {
    wait: EMBEDDED_STOP_WAIT.wait,
    awaited: EMBEDDED_STOP_WAIT.awaited,
    boundMs: stopTimeoutMs,
    elapsedMs: dateNow() - startedAtMs,
    lastObserved: {handleState: state},
  });
}

function createEmbeddedLagrangeHandle(options) {
  const {
    configurationSnapshot,
    environmentSnapshot,
    startRuntime,
    stopTimeoutMs = APPLICATION_DATABASE_LIMIT.STOP_TIMEOUT_MS,
  } = options;
  const cliArgs = objectFreeze(objectCreate(null));
  let state = EMBEDDED_RUNTIME_STATE.CREATED;
  let runtime = null;
  let startPromise = null;
  let stopPromise = null;
  let stopRequested = false;
  let startupAbortController = null;
  let processClaim = null;

  const handle = objectFreeze({openApplicationDatabase, start, stop});

  async function start() {
    if (state === EMBEDDED_RUNTIME_STATE.STARTED) return handle;
    if (state === EMBEDDED_RUNTIME_STATE.STARTING) return startPromise;
    if (state !== EMBEDDED_RUNTIME_STATE.CREATED) {
      throw createApplicationDatabaseError(
        APPLICATION_DATABASE_ERROR_CODE.RUNTIME_STOPPED,
        APPLICATION_DATABASE_ERROR_MSG.RUNTIME_STOPPED,
      );
    }
    processClaim = reserveProcessRuntime();
    if (!processClaim) {
      state = EMBEDDED_RUNTIME_STATE.FAILED;
      throw createApplicationDatabaseError(
        APPLICATION_DATABASE_ERROR_CODE.RUNTIME_ACTIVE,
        APPLICATION_DATABASE_ERROR_MSG.RUNTIME_ACTIVE,
      );
    }
    state = EMBEDDED_RUNTIME_STATE.STARTING;
    startupAbortController = new AbortControllerConstructor();
    startPromise = (async () => {
      try {
        runtime = await startRuntime({
          cliArgs,
          configuration: configurationSnapshot,
          environment: environmentSnapshot,
          processClaim,
          signal: startupAbortController.signal,
        });
        state = EMBEDDED_RUNTIME_STATE.STARTED;
        if (stopRequested) {
          await stop();
          throw createApplicationDatabaseError(
            APPLICATION_DATABASE_ERROR_CODE.RUNTIME_STOPPED,
            APPLICATION_DATABASE_ERROR_MSG.RUNTIME_STOPPED,
          );
        }
        return handle;
      } catch (error) {
        if (stopRequested) {
          state = EMBEDDED_RUNTIME_STATE.STOPPED;
        } else if (state !== EMBEDDED_RUNTIME_STATE.STOPPED) {
          state = EMBEDDED_RUNTIME_STATE.FAILED;
        }
        throw normalizeStartupFailure(error);
      }
    })();
    return startPromise;
  }

  async function stop() {
    if (state === EMBEDDED_RUNTIME_STATE.STOPPED) return;
    if (state === EMBEDDED_RUNTIME_STATE.STOPPING) return stopPromise;
    if (state === EMBEDDED_RUNTIME_STATE.CREATED) {
      state = EMBEDDED_RUNTIME_STATE.STOPPED;
      return;
    }
    if (state === EMBEDDED_RUNTIME_STATE.STARTING) {
      stopRequested = true;
      startupAbortController.abort(createApplicationDatabaseError(
        APPLICATION_DATABASE_ERROR_CODE.RUNTIME_STOPPED,
        APPLICATION_DATABASE_ERROR_MSG.RUNTIME_STOPPED,
      ));
      return reflectApply(promiseThen, startPromise, [
        undefined,
        () => undefined,
      ]);
    }
    if (state === EMBEDDED_RUNTIME_STATE.FAILED) return;

    state = EMBEDDED_RUNTIME_STATE.STOPPING;
    const cleanup = reflectApply(promiseThen, runtime.shutdownRuntime(), [
      (value) => {
        state = EMBEDDED_RUNTIME_STATE.STOPPED;
        return value;
      },
      (error) => {
        state = EMBEDDED_RUNTIME_STATE.STOPPED;
        throw error;
      },
    ]);
    const stopStartedAtMs = dateNow();
    stopPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          reportEmbeddedStopSpent(stopTimeoutMs, stopStartedAtMs, state);
          reject(createStopTimeout());
        },
        stopTimeoutMs,
      );
      reflectApply(promiseThen, cleanup, [
        () => {
          clearTimeout(timer);
          resolve();
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      ]);
    });
    return stopPromise;
  }

  function openApplicationDatabase(options) {
    if (state !== EMBEDDED_RUNTIME_STATE.STARTED) {
      const code = state === EMBEDDED_RUNTIME_STATE.CREATED ||
        state === EMBEDDED_RUNTIME_STATE.STARTING ?
        APPLICATION_DATABASE_ERROR_CODE.RUNTIME_NOT_STARTED :
        APPLICATION_DATABASE_ERROR_CODE.RUNTIME_STOPPED;
      throw createApplicationDatabaseError(
        code,
        APPLICATION_DATABASE_ERROR_MSG[code],
      );
    }
    return runtime.openApplicationDatabase(options);
  }

  return handle;
}

function createEmbeddedLagrange(options = {}) {
  return createEmbeddedLagrangeHandle({
    configurationSnapshot: snapshotEmbeddedFactoryConfiguration(options),
    environmentSnapshot: snapshotEmbeddedEnvironment(),
    async startRuntime(options) {
      const {startLagrangeRuntime} =
        await import(STARTUP_MODULE_SPECIFIER);
      return startLagrangeRuntime(options);
    },
  });
}

export {createEmbeddedLagrange, createEmbeddedLagrangeHandle};
