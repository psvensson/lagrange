/**
 * Quest scenario-b-publish-one-retry-owner: the Scenario B deployment
 * publishes its artifact under exactly one retry owner, the publish client's
 * bounded retry of the typed store-unavailable outcome.
 *
 * Measured defect (lab campaign b-cap-lagrange r002 on cfc0daf6f): the seal of
 * PUBLISH SERVICE ARTIFACT answered the typed outcome once (reason
 * owner_fact_not_leader, SQLSTATE XX000); the deployment's injected
 * retryExecute replaced the client's retry and did not recognise the outcome,
 * so setup failed on the first answer.
 *
 * REAL: deployLagrangeScenarioBServices and everything it runs up to INSTALL
 * SERVICE (the harness publish path, its provisioning retry owner), the
 * publish client and its default retry (STORE_UNAVAILABLE_RETRY,
 * MessageRetryHandler), the lifecycle failure projection (failureResult),
 * ArtifactPayloadStoreError, and for the wire hop the PostgreSQL-wire protocol
 * handler and session plus the pg driver's own Connection decoding, which
 * turns the ErrorResponse into the error pg rejects a query with and the
 * lab's admin client rethrows unchanged.
 * SUBSTITUTED: the compiled package (one manifest, a few payload bytes); the
 * PostgreSQL client (a scripted executeSql that answers PUBLISH SERVICE
 * ARTIFACT from the request and refuses INSTALL SERVICE with a permanent
 * SQLSTATE, which ends the run once publish is past); the socket under the
 * protocol handler; the engine adapter under it (it answers the lifecycle
 * failure result); the outcome's retry-after hint is 1 ms so the client's
 * real clock never waits long (r002 carried no hint; the hint only bounds the
 * wait).
 */

import {EventEmitter, once} from 'node:events';
import {Readable} from 'node:stream';

import pg from 'pg';

import {test} from '../../src/test-helpers/tap.js';
import {ARTIFACT_PAYLOAD_STATE} from
  '../../src/bootstrap/system-table-artifact-schema-definitions.js';
import {
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ArtifactPayloadStoreError,
  sha256DigestOf,
} from '../../src/service/artifact-payload-store-contract.js';
import {STORE_UNAVAILABLE_RETRY} from
  '../../src/service/artifact-payload-publish-retry.js';
import {failureResult} from '../../src/service/service-lifecycle-command-failure.js';
import {SERVICE_LIFECYCLE_COMMAND} from
  '../../src/service/service-lifecycle-command-contract.js';
import {PG_ERROR_CODE} from '../../src/runtime/pgwire-protocol-constants.js';
import {PgWireProtocolHandler} from
  '../../src/runtime/pgwire-protocol-handler.js';
import {PgWireSession} from '../../src/runtime/pgwire-session.js';
import {
  SQL_STATE,
  deployLagrangeScenarioBServices,
} from '../../examples/scenario-b-risk-decision/scenario-b-service-deployment.js';

const PAYLOAD = Buffer.from('scenario-b-publish-typed-unavailable', 'utf8');
const ARTIFACT_DIGEST = sha256DigestOf(Buffer.from('scenario-b-artifact', 'utf8'));
const PAYLOAD_DIGEST = sha256DigestOf(PAYLOAD);
const PUBLISH_SQL_PREFIX = 'PUBLISH SERVICE ARTIFACT';
const INSTALL_SQL_PREFIX = 'INSTALL SERVICE';
const INSTALL_NOT_UNDER_TEST = 'install is not under test';
const HINT_MS = 1;
// The typed detail keys the publish client's retry reads.
const TYPED_DETAIL_KEYS = Object.freeze(['ownerCode', 'reason', 'stage']);

function storeUnavailableFailure() {
  return failureResult(
    new ArtifactPayloadStoreError(ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
      'the artifact payload owner fact is unavailable',
      {reason: 'owner_fact_not_leader', retryAfterMs: HINT_MS,
        tableName: 'artifact_payload_chunks'}),
    SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT);
}

// The driver-shaped error of the r002 answer (SQLSTATE as main sends it).
function notLeaderWireError() {
  const failure = storeUnavailableFailure();
  return Object.assign(new Error(failure.error), {
    code: PG_ERROR_CODE.INTERNAL_ERROR,
    detail: JSON.stringify(failure.detail),
  });
}

function compiledPackage() {
  return {
    artifactDigest: ARTIFACT_DIGEST,
    componentBytes: PAYLOAD,
    packages: {'related-account-risk': {records: {manifest: {}}}},
  };
}

function publishRow(action) {
  return {
    already_sealed: false,
    artifact_digest: ARTIFACT_DIGEST,
    chunk_count: action.chunk_count ?? 1,
    chunk_number: action.chunk_number,
    media_type: 'application/wasm',
    payload_digest: PAYLOAD_DIGEST,
    state: action.action === 'seal' ?
      ARTIFACT_PAYLOAD_STATE.SEALED : ARTIFACT_PAYLOAD_STATE.UPLOADING,
    total_size: PAYLOAD.length,
  };
}

/**
 * A scripted PostgreSQL client: the seal fails `sealFailures` times with
 * `sealError()`, then succeeds; INSTALL SERVICE is refused with a permanent
 * SQLSTATE.
 * @param {number} sealFailures - Failing seal answers before success.
 * @param {Function} [sealError] - Builds the error of one failing seal.
 * @return {Object} {executeSql, calls}.
 */
function scriptedClient(sealFailures, sealError = notLeaderWireError) {
  const calls = [];
  let failedSeals = 0;
  return {
    calls,
    async executeSql(sql, params) {
      if (sql.startsWith(PUBLISH_SQL_PREFIX)) {
        const action = JSON.parse(params[0]);
        calls.push(action.action);
        if (action.action === 'seal' && failedSeals < sealFailures) {
          failedSeals += 1;
          throw sealError();
        }
        return {rows: [publishRow(action)]};
      }
      if (sql.startsWith(INSTALL_SQL_PREFIX)) {
        calls.push('install');
        throw Object.assign(new Error(INSTALL_NOT_UNDER_TEST),
          {code: SQL_STATE.UNDEFINED_TABLE});
      }
      throw new Error(`unexpected statement ${sql}`);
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

function deploy(client) {
  return deployLagrangeScenarioBServices({
    executeSql: client.executeSql,
    compiled: compiledPackage(),
  });
}

function sealCalls(client) {
  return client.calls.filter((call) => call === 'seal').length;
}

test('w-harness-publish-survives-not-leader-seal: one typed not-leader answer ' +
  'at seal is retried and the deployment proceeds to INSTALL', async (t) => {
  const client = scriptedClient(1);
  const error = await thrownBy(deploy(client));
  t.ok(error?.message.endsWith(INSTALL_NOT_UNDER_TEST),
    'the run ends at INSTALL, after the publish completed');
  t.equal(sealCalls(client), 2, 'the seal was repeated once');
  t.end();
});

test('w-one-retry-owner: an outcome that lasts the whole bound is retried ' +
  'exactly the publish client\'s bound and no other layer adds attempts',
async (t) => {
  // The seal fails exactly the client's bound of times; one more attempt
  // would succeed and run on to INSTALL, so any attempt another layer adds
  // shows in the count, the outcome and the calls, not in a timeout.
  const client = scriptedClient(STORE_UNAVAILABLE_RETRY.MAX_ATTEMPTS);
  const error = await thrownBy(deploy(client));
  t.equal(JSON.parse(error?.detail ?? '{}').ownerCode,
    ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
    'the typed outcome reaches the deployment caller');
  t.equal(sealCalls(client), STORE_UNAVAILABLE_RETRY.MAX_ATTEMPTS,
    'seal attempts equal the publish client\'s bound');
  t.notOk(client.calls.includes('install'), 'nothing after publish ran');
  t.end();
});

/**
 * The bytes the real protocol handler writes for one lifecycle failure.
 * @param {Object} failure - The lifecycle failure result.
 * @return {Promise<Array<Buffer>>} The written messages.
 */
async function wireAnswerOf(failure) {
  const written = [];
  const handler = new PgWireProtocolHandler({
    adapter: {execute: async () => failure},
    logger: {debug() {}, error() {}, info() {}, warn() {}},
    socket: Object.assign(new EventEmitter(), {
      destroy() {},
      end() {},
      write(message) {
        written.push(Buffer.from(message));
        return true;
      },
    }),
  });
  handler._session = new PgWireSession({sessionId: 'w-typed-detail'});
  await handler._executeAndSend(`${PUBLISH_SQL_PREFIX} $1`, ['{}']);
  return written;
}

/**
 * Decode backend messages with the pg driver's own Connection, as a client
 * socket would deliver them.
 * @param {Array<Buffer>} written - Backend message bytes.
 * @return {Promise<Array<Object>>} The decoded error messages.
 */
async function decodedByDriver(written) {
  const stream = Readable.from(written);
  const connection = new pg.Connection({stream});
  const messages = [];
  connection.on('errorMessage', (message) => messages.push(message));
  connection.attachListeners(stream);
  await once(stream, 'end');
  return messages;
}

function typedDetailOf(detail) {
  return Object.fromEntries(TYPED_DETAIL_KEYS.map((key) => [key, detail[key]]));
}

test('w-typed-detail-reaches-wire-client: the typed detail crosses the ' +
  'PostgreSQL wire to the driver error that the publish client retry reads',
async (t) => {
  const failure = storeUnavailableFailure();
  const messages = await decodedByDriver(await wireAnswerOf(failure));
  t.equal(messages.length, 1, 'the driver decodes one error message');
  const driverError = messages[0];
  t.ok(driverError instanceof pg.DatabaseError,
    'it is the DatabaseError pg rejects a query with');
  // The SQLSTATE is not a claim of this Quest; it is recorded only.
  t.comment(`SQLSTATE on the wire: ${driverError.code}`);
  t.same(typedDetailOf(JSON.parse(driverError.detail)),
    typedDetailOf(failure.detail),
    'ownerCode, reason and stage reach the client unchanged');
  t.equal(JSON.parse(driverError.detail).ownerCode,
    ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
    'the ownerCode is the store-unavailable code');

  // The reading path: that decoded error, thrown once by the client at seal,
  // is recognised by the publish client's retry and repeated.
  const client = scriptedClient(1, () => driverError);
  const error = await thrownBy(deploy(client));
  t.equal(sealCalls(client), 2,
    'the publish client retried the seal on the decoded driver error');
  t.ok(error?.message.endsWith(INSTALL_NOT_UNDER_TEST),
    'the run ends at INSTALL, after the publish completed');
  t.end();
});
