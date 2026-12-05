/**
 * Quest artifact-payload-absence-owner-fact-read: the publish client's one
 * retry. The typed retryable store-unavailable outcome of PUBLISH SERVICE
 * ARTIFACT is repeated a fixed number of times, each wait bounded by the
 * outcome's retry-after hint; nothing else is retried; an injected
 * retryExecute replaces the default.
 *
 * REAL: publishArtifactThroughLifecycleSql with its default retry and the
 * retry owner it runs under (MessageRetryHandler); the lifecycle failure
 * projection (failureResult) that builds the detail the PostgreSQL wire
 * carries; ArtifactPayloadStoreError.
 * SUBSTITUTED: the SQL client (a scripted execute that answers the three
 * commands begin, chunk and seal), the wire (the failure detail is JSON on a
 * driver-shaped error exactly as pgwire-message-builders serializes it, and
 * pgwire-result-mapper is not run), and the clock (an injected time source
 * whose setTimeout records the bound it was asked for and never sleeps).
 */

import {test} from '../../src/test-helpers/tap.js';
import {
  ARTIFACT_PAYLOAD_STATE,
} from '../../src/bootstrap/system-table-artifact-schema-definitions.js';
import {
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ArtifactPayloadStoreError,
  sha256DigestOf,
} from '../../src/service/artifact-payload-store-contract.js';
import {
  publishArtifactThroughLifecycleSql,
} from '../../src/service/artifact-payload-publish-client.js';
import {
  STORE_UNAVAILABLE_RETRY,
} from '../../src/service/artifact-payload-publish-retry.js';
import {
  failureResult,
} from '../../src/service/service-lifecycle-command-failure.js';
import {
  SERVICE_LIFECYCLE_COMMAND,
} from '../../src/service/service-lifecycle-command-contract.js';

const BYTES = Buffer.from('publish-client-retry-payload', 'utf8');
const ARTIFACT_DIGEST = sha256DigestOf(Buffer.from('artifact', 'utf8'));
const PAYLOAD_DIGEST = sha256DigestOf(BYTES);
const CHUNK_SIZE_BYTES = 16;
const CHUNK_COUNT = Math.ceil(BYTES.length / CHUNK_SIZE_BYTES);
const OWNER_FACT_REASON = 'owner_fact_read_failed';
const SQLSTATE_INTERNAL_ERROR = 'XX000';

/**
 * The error a driver raises for a failed PUBLISH: the lifecycle failure
 * projection of a store error, its detail as the JSON the ErrorResponse
 * detail field carries.
 * @param {string} storeCode - The store error code.
 * @param {Object} details - The store error details.
 * @return {Error} The driver-shaped error.
 */
function wireErrorOf(storeCode, details) {
  const failure = failureResult(
    new ArtifactPayloadStoreError(storeCode, 'store failure', details),
    SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT);
  return Object.assign(new Error(failure.error), {
    code: SQLSTATE_INTERNAL_ERROR,
    detail: JSON.stringify(failure.detail),
  });
}

function unavailableError(details = {reason: OWNER_FACT_REASON}) {
  return wireErrorOf(ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE, details);
}

function rowOf(action) {
  return {
    already_sealed: false,
    artifact_digest: ARTIFACT_DIGEST,
    chunk_count: CHUNK_COUNT,
    chunk_number: action.chunk_number,
    media_type: 'application/wasm',
    payload_digest: PAYLOAD_DIGEST,
    state: action.action === 'seal' ?
      ARTIFACT_PAYLOAD_STATE.SEALED : ARTIFACT_PAYLOAD_STATE.UPLOADING,
    total_size: BYTES.length,
  };
}

/**
 * A scripted SQL client: fails the first `failures[action]` calls of an action
 * with `failureOf(action)`, answers every other call with the action's row.
 * @param {Object} failures - {begin, chunk, seal}: failing calls per action.
 * @param {Function} failureOf - (action) => the error thrown.
 * @return {Object} {execute, calls}.
 */
function scriptedClient(failures, failureOf) {
  const calls = [];
  const failed = {begin: 0, chunk: 0, seal: 0};
  return {
    calls,
    async execute(_statement, [serialized]) {
      const action = JSON.parse(serialized);
      calls.push(action.action);
      if (failed[action.action] < (failures[action.action] ?? 0)) {
        failed[action.action] += 1;
        throw failureOf(action.action);
      }
      return {rows: [rowOf(action)]};
    },
  };
}

function recordingClock() {
  const waits = [];
  return {
    waits,
    timeSource: {
      now: () => 0,
      setTimeout(callback, ms) {
        waits.push(ms);
        callback();
      },
    },
  };
}

async function thrownBy(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

const CONSOLE_LEVELS = ['log', 'info', 'debug', 'warn', 'error'];

/**
 * Run `body` and record every console line it writes to stdout or stderr. The
 * console is where all three fallbacks write: the logging service before it
 * is initialized (console.log), the retry owner without a logger, and the
 * spent-bound reporter through the logging service. The test runner locks
 * process.stdout.write itself, so the console methods are what is recorded;
 * each line still reaches its stream.
 * @param {Function} body - async () => void.
 * @return {Promise<string[]>} The lines written, in order.
 */
async function consoleLinesDuring(body) {
  const written = [];
  const originals = CONSOLE_LEVELS.map((level) => console[level]);
  CONSOLE_LEVELS.forEach((level, index) => {
    console[level] = (...parts) => {
      written.push(`${level}: ${parts.map(String).join(' ')}`);
      return originals[index].apply(console, parts);
    };
  });
  try {
    await body();
  } finally {
    CONSOLE_LEVELS.forEach((level, index) => {
      console[level] = originals[index];
    });
  }
  return written;
}

function publish(client, extra = {}) {
  return publishArtifactThroughLifecycleSql({
    artifactDigest: ARTIFACT_DIGEST,
    bytes: BYTES,
    chunkSizeBytes: CHUNK_SIZE_BYTES,
    execute: client.execute,
    ...extra,
  });
}

test('the typed store-unavailable outcome of begin, a chunk and seal is ' +
  'retried within the hint and the publish completes', async (t) => {
  const client = scriptedClient({begin: 1, chunk: 1, seal: 2},
    () => unavailableError({reason: OWNER_FACT_REASON, retryAfterMs: 40}));
  const {timeSource, waits} = recordingClock();

  const published = await publish(client, {timeSource});

  t.equal(published.state, ARTIFACT_PAYLOAD_STATE.SEALED, 'the payload sealed');
  t.same(waits, [40, 40, 40, 40], 'each wait is the outcome\'s own hint');
  t.same(client.calls, [
    'begin', 'begin',
    'chunk', 'chunk', ...Array(CHUNK_COUNT - 1).fill('chunk'),
    'seal', 'seal', 'seal',
  ], 'only the failed commands were repeated');
  t.end();
});

test('a driver error wrapped by the SQL client keeps the outcome as its ' +
  'cause and is retried', async (t) => {
  const client = scriptedClient({seal: 1}, () => Object.assign(
    new Error('PostgreSQL lifecycle query rejected (XX000)'),
    {cause: unavailableError({reason: OWNER_FACT_REASON, retryAfterMs: 7})}));
  const {timeSource, waits} = recordingClock();

  const published = await publish(client, {timeSource});

  t.equal(published.state, ARTIFACT_PAYLOAD_STATE.SEALED);
  t.same(waits, [7]);
  t.end();
});

test('the wait is the fallback without a hint and never above the ceiling',
  async (t) => {
    const fallback = recordingClock();
    await publish(scriptedClient({seal: 1}, () => unavailableError()),
      {timeSource: fallback.timeSource});
    t.same(fallback.waits, [STORE_UNAVAILABLE_RETRY.HINTLESS_WAIT_MS],
      'no hint: the fixed hintless wait');

    const ceiling = recordingClock();
    await publish(scriptedClient({seal: 1}, () => unavailableError({
      reason: OWNER_FACT_REASON,
      retryAfterMs: STORE_UNAVAILABLE_RETRY.CEILING_WAIT_MS * 100,
    })), {timeSource: ceiling.timeSource});
    t.same(ceiling.waits, [STORE_UNAVAILABLE_RETRY.CEILING_WAIT_MS],
      'a larger hint: the fixed ceiling');
    t.end();
  });

test('a persistently unavailable owner fact is retried a fixed number of ' +
  'times and then reaches the caller as the original error', async (t) => {
  const failures = [];
  const client = scriptedClient({seal: 1000}, () => {
    failures.push(unavailableError({reason: OWNER_FACT_REASON, retryAfterMs: 5}));
    return failures.at(-1);
  });
  const {timeSource, waits} = recordingClock();

  t.equal(await thrownBy(publish(client, {timeSource})), failures.at(-1),
    'the last attempt\'s original typed error is what the caller sees');

  const sealCalls = client.calls.filter((action) => action === 'seal').length;
  t.equal(sealCalls, STORE_UNAVAILABLE_RETRY.MAX_ATTEMPTS,
    'seal was attempted exactly MAX_ATTEMPTS times');
  t.equal(waits.length, STORE_UNAVAILABLE_RETRY.MAX_ATTEMPTS - 1,
    'one wait between consecutive attempts, none after the last');
  t.end();
});

test('nothing but the typed store-unavailable outcome is retried', async (t) => {
  const others = [
    ['an absence conclusion',
      () => wireErrorOf(ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_MISSING,
        {chunkNumber: 1})],
    ['a store-unavailable code without an owner-fact reason',
      () => wireErrorOf(ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE, {})],
    ['another store code that carries an owner-fact reason and a hint',
      () => Object.assign(new Error('x'), {
        detail: JSON.stringify({
          ownerCode: ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
          reason: OWNER_FACT_REASON,
          retryAfterMs: 5,
        }),
      })],
    ['a failed query of the store (nothing of it reaches the wire)',
      () => wireErrorOf(ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
        {error: 'driver text', reason: OWNER_FACT_REASON})],
    ['an error with no detail', () => new Error('connection refused')],
    ['an error whose detail is not JSON',
      () => Object.assign(new Error('x'), {detail: 'not json'})],
  ];
  for (const [name, failureOf] of others) {
    const failure = failureOf();
    const client = scriptedClient({seal: 1}, () => failure);
    const {timeSource, waits} = recordingClock();
    const thrown = await thrownBy(publish(client, {timeSource}));
    t.equal(thrown, failure, `${name}: reaches the caller unchanged`);
    t.equal(client.calls.filter((action) => action === 'seal').length, 1,
      `${name}: seal attempted once`);
    t.same(waits, [], `${name}: no wait`);
  }
  t.end();
});

// The caller gets the error and nothing else: the CLI's stdout (its result)
// and stderr (where it prints that error) carry no line of the retry's own.
test('the retry writes nothing to stdout or stderr on a non-retryable ' +
  'failure or a spent bound', async (t) => {
  const failing = [
    ['a non-retryable failure', 1, () => new Error('connection refused')],
    ['a spent bound', 1000,
      () => unavailableError({reason: OWNER_FACT_REASON, retryAfterMs: 5})],
  ];
  for (const [name, sealFailures, failureOf] of failing) {
    const client = scriptedClient({seal: sealFailures}, failureOf);
    const {timeSource} = recordingClock();
    let thrown = null;
    const written = await consoleLinesDuring(async () => {
      thrown = await thrownBy(publish(client, {timeSource}));
    });
    t.ok(thrown, `${name}: the publish failed`);
    t.same(written, [], `${name}: nothing was written`);
  }
  t.end();
});

test('an injected retryExecute replaces the default retry', async (t) => {
  const client = scriptedClient({seal: 1}, () => unavailableError());
  const {timeSource, waits} = recordingClock();
  const labels = [];

  const thrown = await thrownBy(publish(client, {
    retryExecute: async (fn, label) => {
      labels.push(label);
      return fn();
    },
    timeSource,
  }));

  t.ok(thrown, 'the injected pass-through does not retry the typed outcome');

  t.same(waits, [], 'the default retry never waited');
  t.equal(labels.at(-1), 'publish-seal', 'the injected policy saw the seal');
  t.end();
});
