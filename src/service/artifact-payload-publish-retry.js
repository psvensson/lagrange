/**
 * The publish client's one retry: the typed retryable store-unavailable
 * outcome of PUBLISH SERVICE ARTIFACT (the artifact payload store could not
 * read its owner fact, see artifact-payload-store-owner-fact-read.js) is
 * retried a fixed number of times, each wait bounded by the outcome's
 * retry-after hint (a fixed default wait when it carries none, a fixed
 * ceiling always). The server never retries and never maps the outcome to absence.
 *
 * The three commands the client sends (begin, chunk, seal) are each
 * idempotent by primary key and guarded state, which is what makes repeating
 * one after an unavailable owner fact safe. Nothing else is retried: any
 * other failure, and the exhausted outcome itself, reaches the caller as the
 * original error.
 *
 * The outcome is recognised from what the PostgreSQL wire already carries: the
 * ErrorResponse detail field holds the lifecycle failure detail as JSON
 * (`ownerCode` is the store's code, `reason` the owner-fact reason,
 * `retryAfterMs` its hint). A wrapping client keeps the driver error as
 * `cause`.
 *
 * This module owns the policy (which outcome, how many calls, which wait);
 * the attempts themselves run under the call retry owner, MessageRetryHandler.
 * The owner is given a logger that emits nothing, because the outcome reaches
 * the caller as the same typed error it reached before (the CLI prints it on
 * stderr). The owner's diagnostics are worded for message delivery and are
 * not this client's to emit on a result channel such as the CLI's stdout.
 */

import {MessageRetryHandler, RetryStatus} from
  '../message-group/message-retry-handler.js';
import {ARTIFACT_PAYLOAD_ERROR_CODE} from './artifact-payload-store-contract.js';

const STORE_UNAVAILABLE_RETRY = Object.freeze({
  MAX_ATTEMPTS: 5,
  HINTLESS_WAIT_MS: 500,
  CEILING_WAIT_MS: 5000,
});
const MAX_CAUSE_DEPTH = 3;
// The detail of an error that carries none of the typed outcome: absent, not a
// JSON object, or not JSON at all. It names no code, so nothing is retried.
const NO_OUTCOME_DETAIL = Object.freeze({});
const TYPE_OBJECT = 'object';
const TYPE_STRING = 'string';
// The retry owner's logger: every level is silent (see the module comment).
const SILENT_RETRY_LOGGER = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
});

function parsedDetailOf(error) {
  const detail = error?.detail;
  if (detail !== null && typeof detail === TYPE_OBJECT) return detail;
  if (typeof detail !== TYPE_STRING) return NO_OUTCOME_DETAIL;
  try {
    const parsed = JSON.parse(detail);
    return parsed !== null && typeof parsed === TYPE_OBJECT ?
      parsed : NO_OUTCOME_DETAIL;
  } catch {
    return NO_OUTCOME_DETAIL;
  }
}

function isStoreUnavailableDetail(detail) {
  return detail?.ownerCode === ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE &&
    typeof detail.reason === TYPE_STRING && detail.reason.length > 0;
}

/**
 * The typed store-unavailable outcome a failed PUBLISH carries.
 * @param {*} error - The error the SQL client threw.
 * @return {Object|null} The failure detail ({ownerCode, reason, retryAfterMs?,
 *   ...}), or null when the error is not that outcome.
 */
function storeUnavailableDetailOf(error) {
  let candidate = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && candidate; depth += 1) {
    const detail = parsedDetailOf(candidate);
    if (isStoreUnavailableDetail(detail)) return detail;
    candidate = candidate.cause;
  }
  return null;
}

function waitBoundMsOf(detail) {
  const hint = detail.retryAfterMs;
  const waitMs = Number.isSafeInteger(hint) && hint > 0 ?
    hint : STORE_UNAVAILABLE_RETRY.HINTLESS_WAIT_MS;
  return Math.min(waitMs, STORE_UNAVAILABLE_RETRY.CEILING_WAIT_MS);
}

/**
 * Build the default `retryExecute` of the publish client.
 * @param {Object} [timeSource] - The clock the waits run on ({now,
 *   setTimeout}); unsupplied, the host clock.
 * @return {Function} (fn, label) => Promise<result>, repeating `fn` while it
 *   fails with the typed store-unavailable outcome, at most MAX_ATTEMPTS
 *   calls in all.
 */
function createStoreUnavailableRetry(timeSource) {
  const retryOwner = new MessageRetryHandler({
    logger: SILENT_RETRY_LOGGER,
    timeSource,
  });
  return async function retryStoreUnavailable(fn, label) {
    const outcome = await retryOwner.executeWithRetry(
      async () => ({success: true, answer: await fn()}),
      {
        messageId: label,
        maxAttempts: STORE_UNAVAILABLE_RETRY.MAX_ATTEMPTS,
        isRetryable: (error) => storeUnavailableDetailOf(error) !== null,
        retryDelayMs: (_failedAttempts, error) =>
          waitBoundMsOf(storeUnavailableDetailOf(error)),
      },
    );
    if (outcome.status !== RetryStatus.SUCCESS) throw outcome.lastError;
    return outcome.result.answer;
  };
}

export {STORE_UNAVAILABLE_RETRY, createStoreUnavailableRetry};
