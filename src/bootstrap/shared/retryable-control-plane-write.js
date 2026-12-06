import {
  getControlPlaneRetryAfterMs,
  isRetryableControlPlaneError,
} from '../../control-plane/control-plane-error-classification.js';
import {
  NUM,
  TIME_MS,
} from '../../constants/index.js';
import {TRANSPORT_EVENT} from '../../constants/transport.js';
import {reportWaitBoundSpent} from '../../logging/wait-bound-spent.js';
import {
  mintControlPlaneWriteKey,
  releaseControlPlaneWriteIdentity,
} from '../../control-plane/control-plane-write-identity.js';

const DEFAULT_RETRY_TIMEOUT_MS = TIME_MS.SECOND * NUM.THIRTY; // ends-on: the control-plane write is accepted (non-retryable result)
const RETRYABLE_CONTROL_PLANE_WRITE_WAIT = Object.freeze({
  wait: 'runRetryableControlPlaneWrite.timeoutMs',
  awaited: 'retryable control-plane write accepted',
});
const DEFAULT_RETRY_BASE_DELAY_MS = NUM.HUNDRED;
const DEFAULT_RETRY_MAX_DELAY_MS = TIME_MS.SECOND;
const CONTROL_PLANE_WRITE_ABORTED_MSG = 'Retryable control-plane write aborted';

function abortReasonOf(signal) {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  return new Error(CONTROL_PLANE_WRITE_ABORTED_MSG);
}

function defaultSleep(delayMs, signal = null) {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener(TRANSPORT_EVENT.ABORT, onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener(TRANSPORT_EVENT.ABORT, onAbort, {once: true});
  });
}

function sleepWithAbort(sleep, delayMs, signal) {
  if (!signal) {
    return sleep(delayMs);
  }
  if (sleep === defaultSleep) {
    return defaultSleep(delayMs, signal);
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let onAbort = null;
    const finish = (cb, value) => {
      if (settled) return;
      settled = true;
      if (onAbort) signal.removeEventListener(TRANSPORT_EVENT.ABORT, onAbort);
      cb(value);
    };
    onAbort = () => finish(resolve);
    signal.addEventListener(TRANSPORT_EVENT.ABORT, onAbort, {once: true});
    Promise.resolve(sleep(delayMs, signal)).then(
      () => finish(resolve),
      (error) => finish(reject, error),
    );
  });
}

/**
 * Report a retryable write whose retry deadline is spent. The caller names
 * its write through `options.spentWait` / `options.scope` / `options.logger`.
 * @param {Object|Error} resultOrError - The last failed result or error.
 * @param {Object} spent - {options, attempt, timeoutMs, elapsedMs}.
 */
function reportControlPlaneWriteSpent(resultOrError, spent) {
  const options = spent.options;
  reportWaitBoundSpent(options.logger || null, {
    ...(options.spentWait || RETRYABLE_CONTROL_PLANE_WRITE_WAIT),
    boundMs: spent.timeoutMs,
    elapsedMs: spent.elapsedMs,
    lastObserved: () => ({
      attempts: spent.attempt,
      lastErrorCode: resultOrError?.code ?? resultOrError?.errorCode ?? null,
      lastError: resultOrError?.message ?? resultOrError?.error ?? null,
      retryAfterMs: getControlPlaneRetryAfterMs(resultOrError),
    }),
    scope: options.scope,
  });
}

function shouldRetryControlPlaneWrite(
  resultOrError,
  deadlineMs,
  now,
  spent,
) {
  if (spent.options?.signal?.aborted) {
    return false;
  }
  if (!isRetryableControlPlaneError(resultOrError)) {
    return false;
  }
  const nowMs = now();
  if (nowMs < deadlineMs) {
    return true;
  }
  reportControlPlaneWriteSpent(resultOrError, {
    ...spent,
    elapsedMs: nowMs - (deadlineMs - spent.timeoutMs),
  });
  return false;
}

async function delayRetryableControlPlaneWrite(
  deadlineMs,
  nextDelayMs,
  resultOrError,
  options = {},
) {
  const now = options.now;
  const remainingMs = Math.max(0, deadlineMs - now());
  if (remainingMs <= 0) {
    return nextDelayMs;
  }

  const retryAfterMs = getControlPlaneRetryAfterMs(resultOrError);
  const baseDelayMs = options.baseDelayMs;
  const maxDelayMs = options.maxDelayMs;
  const boundedDelayMs = Math.min(
    remainingMs,
    Math.min(
      maxDelayMs,
      Math.max(
        baseDelayMs,
        retryAfterMs > 0 ? retryAfterMs : nextDelayMs,
      ),
    ),
  );

  if (typeof options.onRetry === 'function') {
    options.onRetry({
      attempt: options.attempt,
      delayMs: boundedDelayMs,
      remainingMs,
      retryAfterMs: retryAfterMs > 0 ? retryAfterMs : null,
      resultOrError,
    });
  }

  await sleepWithAbort(options.sleep, boundedDelayMs, options.signal || null);

  return Math.min(
    maxDelayMs,
    Math.max(
      baseDelayMs,
      nextDelayMs * 2,
    ),
  );
}


// Every attempt is the same logical write. A caller-owned identity wins;
// otherwise this retry owner mints one identity and releases it when the loop
// terminates, so an ambiguous attempt can never become a second apply.
function loopWriteIdentity(options) {
  if (typeof options.idempotencyKey === 'string' &&
    options.idempotencyKey.length > 0) {
    return {identity: Object.freeze({idempotencyKey: options.idempotencyKey}),
      release: () => undefined};
  }
  if (typeof options.writeIdentity === 'string' &&
    options.writeIdentity.length > 0) {
    return {identity: Object.freeze({writeIdentity: options.writeIdentity}),
      release: () => undefined};
  }
  const writeIdentity = mintControlPlaneWriteKey();
  return {identity: Object.freeze({writeIdentity}),
    release: () => releaseControlPlaneWriteIdentity(writeIdentity)};
}

const DEFAULT_NOW_FN = () => Date.now();

function normalizeRetryMs(value, defaultValue, minValue) {
  return Number.isFinite(value) && value >= minValue ?
    Math.floor(value) :
    defaultValue;
}

function resolveRetryableWriteConfig(options = {}) {
  return {
    now: options.now ?? DEFAULT_NOW_FN,
    sleep: options.sleep ?? defaultSleep,
    timeoutMs: normalizeRetryMs(options.timeoutMs, DEFAULT_RETRY_TIMEOUT_MS, 0),
    baseDelayMs: normalizeRetryMs(options.baseDelayMs, DEFAULT_RETRY_BASE_DELAY_MS, 1),
    maxDelayMs: normalizeRetryMs(options.maxDelayMs, DEFAULT_RETRY_MAX_DELAY_MS, 1),
    signal: options.signal || null,
    onRetry: options.onRetry,
  };
}

async function runRetryableControlPlaneWrite(executor, options = {}) {
  const config = resolveRetryableWriteConfig(options);
  const {now, timeoutMs, baseDelayMs} = config;
  const deadlineMs = now() + timeoutMs;
  let nextDelayMs = baseDelayMs;
  let attempt = 0;
  const loopIdentity = loopWriteIdentity(options);
  const retryOptions = {
    baseDelayMs: config.baseDelayMs,
    maxDelayMs: config.maxDelayMs,
    now: config.now,
    onRetry: config.onRetry,
    signal: config.signal,
    sleep: config.sleep,
  };

  try {
    while (true) {
      if (config.signal?.aborted) {
        throw abortReasonOf(config.signal);
      }
      attempt += 1;
      let resultOrError;
      try {
        const result = await executor(loopIdentity.identity);
        if (result?.success !== false) {
          return result;
        }
        if (!shouldRetryControlPlaneWrite(result, deadlineMs, now, {
          options,
          attempt,
          timeoutMs,
        })) {
          return result;
        }
        resultOrError = result;
      } catch (error) {
        if (!shouldRetryControlPlaneWrite(error, deadlineMs, now, {
          options,
          attempt,
          timeoutMs,
        })) {
          throw error;
        }
        resultOrError = error;
      }
      nextDelayMs = await delayRetryableControlPlaneWrite(
        deadlineMs,
        nextDelayMs,
        resultOrError,
        {...retryOptions, attempt},
      );
    }
  } finally {
    loopIdentity.release();
  }
}

export {
  runRetryableControlPlaneWrite,
};
