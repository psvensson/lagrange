/**
 * Quest artifact-payload-absence-owner-fact-read: what of an artifact payload
 * store error's detail reaches a wire client through the lifecycle failure
 * description (failureResult, the one place a failure is described for the
 * wire). ONLY the typed retryable store-unavailable outcome carries detail,
 * and only the keys its client needs (`reason`, `retryAfterMs`, plus the
 * `ownerCode` and `path`/`stage` every classified failure carries); no table
 * name, cluster-wide counter or raw driver text, and no detail at all for any
 * other store error code. The error object itself keeps its full detail for
 * an in-process caller.
 *
 * REAL: ArtifactPayloadStoreError, failureResult. Nothing is substituted.
 */

import {test} from '../../src/test-helpers/tap.js';
import {
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ArtifactPayloadStoreError,
} from '../../src/service/artifact-payload-store-contract.js';
import {
  ServiceLifecycleCommandError,
  failureResult,
} from '../../src/service/service-lifecycle-command-failure.js';
import {
  SERVICE_LIFECYCLE_COMMAND,
} from '../../src/service/service-lifecycle-command-contract.js';

const COMMAND = SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT;
const DRIVER_TEXT = 'SQLITE_CONSTRAINT: UNIQUE failed: artifact_payloads';

function wireDetailOf(code, details) {
  return failureResult(
    new ArtifactPayloadStoreError(code, 'store failure', details), COMMAND)
    .detail;
}

test('the typed unavailable outcome carries exactly reason and retryAfterMs, ' +
  'not its table name', async (t) => {
  const error = new ArtifactPayloadStoreError(
    ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE, 'unavailable',
    {reason: 'owner_fact_read_failed', retryAfterMs: 250,
      tableName: 'artifact_payload_chunks'});

  const detail = failureResult(error, COMMAND).detail;

  t.same(Object.keys(detail).sort(),
    ['ownerCode', 'path', 'reason', 'retryAfterMs', 'stage']);
  t.equal(detail.ownerCode, ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE);
  t.equal(detail.reason, 'owner_fact_read_failed');
  t.equal(detail.retryAfterMs, 250);
  t.equal(error.detail.tableName, 'artifact_payload_chunks',
    'an in-process caller keeps the full detail on the error');
  t.end();
});

test('a store outcome without a hint carries no retryAfterMs key', async (t) => {
  const detail = wireDetailOf(ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
    {reason: 'owner_fact_apply_behind_commit', tableName: 'artifact_payloads'});

  t.same(Object.keys(detail).sort(), ['ownerCode', 'path', 'reason', 'stage']);
  t.end();
});

test('a failed query of the store leaks no driver text and no detail', async (t) => {
  const error = new ArtifactPayloadStoreError(
    ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED, 'artifact payload store query failed',
    {error: DRIVER_TEXT, reason: 'owner_fact_read_failed'});

  const result = failureResult(error, COMMAND);

  t.same(Object.keys(result.detail).sort(), ['ownerCode', 'path', 'stage']);
  t.notMatch(JSON.stringify(result), /SQLITE_CONSTRAINT/u,
    'the driver text is nowhere in the wire failure');
  t.equal(error.detail.error, DRIVER_TEXT,
    'an in-process caller keeps it on the error');
  t.end();
});

test('a quota refusal leaks no cluster-wide pending counters', async (t) => {
  const detail = wireDetailOf(
    ARTIFACT_PAYLOAD_ERROR_CODE.PENDING_UPLOAD_LIMIT_EXCEEDED,
    {maxPendingUploadBytes: 1, maxPendingUploads: 2, pendingBytes: 3,
      pendingCount: 4, requestedBytes: 5});

  t.same(Object.keys(detail).sort(), ['ownerCode', 'path', 'stage']);
  t.end();
});

test('every other store code carries no detail but its owner code', async (t) => {
  for (const code of Object.values(ARTIFACT_PAYLOAD_ERROR_CODE)) {
    if (code === ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE) continue;
    const detail = wireDetailOf(code, {payloadDigest: 'sha256:x', chunkNumber: 2});
    t.same(Object.keys(detail).sort(), ['ownerCode', 'path', 'stage'], code);
  }
  t.end();
});

test('a lifecycle command error keeps its own detail', async (t) => {
  const error = new ServiceLifecycleCommandError(
    'service_lifecycle_x', 'command', 'path', 'message', {serviceId: 'svc'});

  const detail = failureResult(error, COMMAND).detail;

  t.equal(detail.serviceId, 'svc');
  t.end();
});
