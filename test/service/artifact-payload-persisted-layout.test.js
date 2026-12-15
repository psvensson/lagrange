/**
 * Persisted chunk-layout regression tests for the cluster-owned artifact
 * payload store (src/service/artifact-payload-store.js).
 *
 * Verifies:
 *  - New writes keep ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES (256 KiB).
 *  - One store-owned layout validator reads and verifies earlier
 *    format-revision-1 (1 MiB) sealed records across boundary sizes
 *    (262144, 262145, 524288, 1048576, 1048577 bytes) and preserves
 *    same-digest idempotency across both old (1 MiB) and new (256 KiB)
 *    publish clients where supported.
 *  - Complete layout, per-chunk digests, total size, extra-chunk absence,
 *    and final digest are verified; malformed and conflicting rows fail
 *    closed typed.
 *  - Abandoned and in-flight UPLOADING uploads never mix chunk layouts and
 *    recover cleanly through reclaimAbandonedUploads.
 */

import {createHash} from 'node:crypto';

import {test} from '../../src/test-helpers/tap.js';
import {
  ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ArtifactPayloadStoreError,
} from '../../src/service/artifact-payload-store.js';
import {
  publishArtifactThroughLifecycleSql,
} from '../../src/service/artifact-payload-publish-client.js';
import {
  createPayloadStoreFixture,
  healthyStore,
} from '../test-helpers/artifact-payload-store-fixture.js';

const MEDIA_TYPE = 'application/wasm';
const OTHER_MEDIA_TYPE = 'application/octet-stream';
const OTHER_ARTIFACT_SEED = 'other-artifact-identity-seed';
const PRIOR_V1_CHUNK_SIZE = 1024 * 1024;
const LAYOUT_BOUNDARY_SIZES = Object.freeze([
  262_144,
  262_145,
  524_288,
  1_048_576,
  1_048_577,
]);
const INSERT_CHUNK_DIRECT_SQL =
  'INSERT INTO artifact_payload_chunks (payload_digest, chunk_number, ' +
  'chunk_digest, chunk_size, chunk_bytes_base64) VALUES (?, ?, ?, ?, ?)';

function sha256Of(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function artifactDigestOf(seed) {
  return sha256Of(Buffer.from(seed, 'utf8'));
}

function chunkSlicesOf(bytes, chunkSize) {
  const slices = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    slices.push(bytes.subarray(offset, offset + chunkSize));
  }
  return slices;
}

function allPayloadRows(database) {
  return database.prepare(
    'SELECT * FROM artifact_payloads ORDER BY payload_digest',
  ).all();
}

function allChunkRows(database) {
  return database.prepare(
    'SELECT * FROM artifact_payload_chunks ORDER BY payload_digest, chunk_number',
  ).all();
}

function insertChunkRowDirect(database, payloadDigest, chunkBytes, number) {
  database.prepare(INSERT_CHUNK_DIRECT_SQL).run(
    payloadDigest, number, sha256Of(chunkBytes), chunkBytes.length,
    chunkBytes.toString('base64'),
  );
}

async function expectTypedFailure(t, promise, code, message) {
  await promise.then(
    () => t.fail(`${message}: expected a typed rejection`),
    (error) => {
      t.ok(error instanceof ArtifactPayloadStoreError,
        `${message}: ArtifactPayloadStoreError`);
      t.equal(error.code, code, `${message}: code ${code}`);
    },
  );
}

function makeLifecycleExecuteForStore(store) {
  return async (_sql, [rawParam]) => {
    const req = JSON.parse(rawParam);
    if (req.action === 'begin') {
      const begun = await store.beginStagedPayload({
        artifactDigest: req.artifact_digest,
        chunkCount: req.chunk_count,
        mediaType: req.media_type,
        payloadDigest: req.payload_digest,
        totalSize: req.total_size,
      });
      return {
        rows: [{
          action: 'begin',
          already_sealed: begun.alreadySealed,
          artifact_digest: begun.payload.artifactDigest,
          chunk_count: begun.payload.chunkCount,
          media_type: begun.payload.mediaType,
          payload_digest: begun.payload.payloadDigest,
          sealed_at: begun.alreadySealed ? String(begun.payload.sealedAt) : null,
          state: begun.payload.state,
          total_size: begun.payload.totalSize,
        }],
      };
    }
    if (req.action === 'chunk') {
      const stored = await store.putStagedChunk({
        artifactDigest: req.artifact_digest,
        chunkBytes: req.chunk_bytes,
        chunkDigest: req.chunk_digest,
        chunkNumber: req.chunk_number,
        chunkSize: req.chunk_size,
        payloadDigest: req.payload_digest,
      });
      return {
        rows: [{
          action: 'chunk',
          already_sealed: stored.alreadySealed,
          artifact_digest: stored.payload.artifactDigest,
          chunk_count: stored.chunkCount,
          chunk_number: stored.chunkNumber,
          media_type: stored.payload.mediaType,
          payload_digest: stored.payloadDigest,
          state: stored.state,
          total_size: stored.totalSize,
        }],
      };
    }
    const sealed = await store.sealStagedPayload({
      artifactDigest: req.artifact_digest,
      chunkCount: req.chunk_count,
      mediaType: req.media_type,
      payloadDigest: req.payload_digest,
      totalSize: req.total_size,
    });
    return {
      rows: [{
        action: 'seal',
        already_sealed: sealed.alreadySealed,
        artifact_digest: sealed.payload.artifactDigest,
        chunk_count: sealed.payload.chunkCount,
        media_type: sealed.payload.mediaType,
        payload_digest: sealed.payload.payloadDigest,
        sealed_at: String(sealed.payload.sealedAt),
        state: sealed.payload.state,
        total_size: sealed.payload.totalSize,
      }],
    };
  };
}

test('single layout validator reads prior 1 MiB sealed records, keeps 256 KiB ' +
  'for new writes, and preserves same-digest idempotency across publish clients',
async (t) => {
  for (const size of LAYOUT_BOUNDARY_SIZES) {
    const fixture = createPayloadStoreFixture({chunkSizeBytes: PRIOR_V1_CHUNK_SIZE});
    const bytes = Buffer.alloc(size, 0x68);
    const artifactDigest = artifactDigestOf(`prior-v1-${size}`);
    const payloadDigest = sha256Of(bytes);
    const request = {artifactDigest, bytes, mediaType: MEDIA_TYPE, payloadDigest};

    const written = await fixture.store.putPayload(request);
    t.equal(written.chunkCount, Math.ceil(size / PRIOR_V1_CHUNK_SIZE),
      `size=${size} seeded with prior 1 MiB chunk count`);
    const payloadRowsBefore = allPayloadRows(fixture.database);
    const chunkRowsBefore = allChunkRows(fixture.database);

    const candidateStore = healthyStore(fixture, {
      chunkSizeBytes: ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
    });
    const cold = await candidateStore.getSealedPayload(payloadDigest);
    t.ok(cold.bytes.equals(bytes), `size=${size} cold read returns exact bytes`);

    const retry = await candidateStore.putPayload(request);
    t.equal(retry.alreadySealed, true, `size=${size} putPayload replay alreadySealed`);
    t.equal(retry.chunkCount, written.chunkCount, `size=${size} preserves stored chunkCount`);
    t.same(allPayloadRows(fixture.database), payloadRowsBefore,
      `size=${size} payload row untouched`);
    t.same(allChunkRows(fixture.database), chunkRowsBefore,
      `size=${size} chunk rows untouched`);

    const execute = makeLifecycleExecuteForStore(candidateStore);
    const newClientReplay = await publishArtifactThroughLifecycleSql({
      artifactDigest, bytes, execute, mediaType: MEDIA_TYPE,
    });
    t.equal(newClientReplay.alreadySealed, true,
      `size=${size} new publish client replay alreadySealed`);
    const oldClientReplay = await publishArtifactThroughLifecycleSql({
      artifactDigest, bytes, chunkSizeBytes: PRIOR_V1_CHUNK_SIZE, execute,
      mediaType: MEDIA_TYPE,
    });
    t.equal(oldClientReplay.alreadySealed, true,
      `size=${size} old publish client replay alreadySealed`);

    const freshFixture = createPayloadStoreFixture({
      chunkSizeBytes: ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
    });
    const freshPut = await freshFixture.store.putPayload(request);
    t.equal(freshPut.chunkCount, Math.ceil(size / ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES),
      `size=${size} new write uses 256 KiB chunks`);
    const freshRead = await freshFixture.store.getSealedPayload(payloadDigest);
    t.ok(freshRead.bytes.equals(bytes), `size=${size} fresh 256 KiB round trip`);

    const freshClientFixture = createPayloadStoreFixture({
      chunkSizeBytes: ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
    });
    const oldClientFresh = publishArtifactThroughLifecycleSql({
      artifactDigest, bytes, chunkSizeBytes: PRIOR_V1_CHUNK_SIZE,
      execute: makeLifecycleExecuteForStore(freshClientFixture.store),
      mediaType: MEDIA_TYPE,
    });
    if (size <= ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES) {
      const published = await oldClientFresh;
      t.equal(published.alreadySealed, false, `size=${size} old client fresh <=256 KiB seals`);
      t.equal(published.chunkCount, 1);
    } else {
      await expectTypedFailure(
        t, oldClientFresh, ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
        `size=${size} old 1 MiB client refused for fresh >256 KiB write`,
      );
      t.equal(allPayloadRows(freshClientFixture.database).length, 0,
        `size=${size} refused old client writes zero payload rows`);
    }
    fixture.database.close();
    freshFixture.database.close();
    freshClientFixture.database.close();
  }
  t.end();
});

test('layout validator refuses malformed and conflicting prior-layout sealed rows',
  async (t) => {
    const size = 1_048_577;
    const bytes = Buffer.alloc(size, 0x6b);
    const artifactDigest = artifactDigestOf('layout-negative-cases');
    const payloadDigest = sha256Of(bytes);
    const request = {artifactDigest, bytes, mediaType: MEDIA_TYPE, payloadDigest};

    // Corrupt chunk_count (3 matches neither 256 KiB -> 5 nor 1 MiB -> 2).
    const corruptCount = createPayloadStoreFixture({chunkSizeBytes: PRIOR_V1_CHUNK_SIZE});
    await corruptCount.store.putPayload(request);
    corruptCount.database.prepare('UPDATE artifact_payloads SET chunk_count = 3').run();
    const corruptCandidate = healthyStore(corruptCount, {
      chunkSizeBytes: ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
    });
    await expectTypedFailure(
      t, corruptCandidate.getSealedPayload(payloadDigest),
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
      'sealed row with unsupported chunk_count refuses cold read',
    );
    await expectTypedFailure(
      t, corruptCandidate.putPayload(request),
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      'sealed row with unsupported chunk_count refuses putPayload replay',
    );
    await expectTypedFailure(
      t, corruptCandidate.sealStagedPayload({artifactDigest, payloadDigest}),
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
      'sealed row with unsupported chunk_count refuses sealStagedPayload',
    );
    corruptCount.database.close();

    // Tampered total_size on 1 MiB sealed payload.
    const tamperedSize = createPayloadStoreFixture({chunkSizeBytes: PRIOR_V1_CHUNK_SIZE});
    await tamperedSize.store.putPayload(request);
    tamperedSize.database.prepare('UPDATE artifact_payloads SET total_size = ?').run(size + 1);
    await expectTypedFailure(
      t, healthyStore(tamperedSize, {chunkSizeBytes: ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES})
        .getSealedPayload(payloadDigest),
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
      'tampered total_size on 1 MiB sealed payload refuses cold read',
    );
    tamperedSize.database.close();

    // Extra chunk row on 1 MiB sealed payload.
    const extraChunk = createPayloadStoreFixture({chunkSizeBytes: PRIOR_V1_CHUNK_SIZE});
    await extraChunk.store.putPayload(request);
    insertChunkRowDirect(extraChunk.database, payloadDigest, Buffer.from('extra'), 2);
    await expectTypedFailure(
      t, healthyStore(extraChunk, {chunkSizeBytes: ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES})
        .getSealedPayload(payloadDigest),
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
      'extra chunk row on 1 MiB sealed payload refuses cold read',
    );
    extraChunk.database.close();

    // Mixed chunk size stored inside 1 MiB sealed layout.
    const mixedChunk = createPayloadStoreFixture({chunkSizeBytes: PRIOR_V1_CHUNK_SIZE});
    await mixedChunk.store.putPayload(request);
    const wrongSizeChunk = bytes.subarray(0, ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES);
    mixedChunk.database.prepare(
      'UPDATE artifact_payload_chunks SET chunk_digest = ?, chunk_size = ?, ' +
      'chunk_bytes_base64 = ? WHERE chunk_number = 0',
    ).run(
      sha256Of(wrongSizeChunk), wrongSizeChunk.length,
      wrongSizeChunk.toString('base64'),
    );
    await expectTypedFailure(
      t, healthyStore(mixedChunk, {chunkSizeBytes: ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES})
        .getSealedPayload(payloadDigest),
      ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_SIZE_MISMATCH,
      '256 KiB chunk stored inside 1 MiB sealed layout refuses cold read',
    );
    mixedChunk.database.close();

    // Conflicting identity against a sealed 1 MiB payload.
    const identityConflict = createPayloadStoreFixture({chunkSizeBytes: PRIOR_V1_CHUNK_SIZE});
    await identityConflict.store.putPayload(request);
    const conflictCandidate = healthyStore(identityConflict, {
      chunkSizeBytes: ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
    });
    await expectTypedFailure(
      t, conflictCandidate.putPayload({...request, mediaType: OTHER_MEDIA_TYPE}),
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      'different mediaType against sealed 1 MiB payload refuses',
    );
    await expectTypedFailure(
      t, conflictCandidate.putPayload({
        ...request, artifactDigest: artifactDigestOf(OTHER_ARTIFACT_SEED),
      }),
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      'different artifactDigest against sealed 1 MiB payload refuses',
    );
    await expectTypedFailure(
      t, conflictCandidate.beginStagedPayload({
        artifactDigest, chunkCount: '2', mediaType: MEDIA_TYPE,
        payloadDigest, totalSize: size,
      }),
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      'numeric string chunkCount against sealed 1 MiB payload refuses INVALID_ARGUMENT',
    );
    identityConflict.database.close();

    // Numeric string chunkCount against a matching UPLOADING row also refuses INVALID_ARGUMENT.
    const stringUpload = createPayloadStoreFixture({
      chunkSizeBytes: ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
    });
    await stringUpload.store.beginStagedPayload({
      artifactDigest, chunkCount: 5, mediaType: MEDIA_TYPE,
      payloadDigest, totalSize: size,
    });
    await expectTypedFailure(
      t, stringUpload.store.beginStagedPayload({
        artifactDigest, chunkCount: '5', mediaType: MEDIA_TYPE,
        payloadDigest, totalSize: size,
      }),
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      'numeric string chunkCount against UPLOADING 256 KiB row refuses INVALID_ARGUMENT',
    );
    stringUpload.database.close();
    t.end();
  });

test('abandoned and in-flight 1 MiB UPLOADING rows never mix chunk layouts ' +
  'and recover cleanly through reclaim',
async (t) => {
  const size = 1_048_577;
  const bytes = Buffer.alloc(size, 0x6c);
  const artifactDigest = artifactDigestOf('layout-abandoned-upload');
  const payloadDigest = sha256Of(bytes);
  const request = {artifactDigest, bytes, mediaType: MEDIA_TYPE, payloadDigest};

  const abandoned = createPayloadStoreFixture({chunkSizeBytes: PRIOR_V1_CHUNK_SIZE});
  const oldSlices = chunkSlicesOf(bytes, PRIOR_V1_CHUNK_SIZE);
  const newSlices = chunkSlicesOf(bytes, ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES);
  await abandoned.store.beginStagedPayload({
    artifactDigest, chunkCount: oldSlices.length, mediaType: MEDIA_TYPE,
    payloadDigest, totalSize: size,
  });
  await abandoned.store.putStagedChunk({
    artifactDigest, chunkBytes: oldSlices[0].toString('base64'),
    chunkDigest: sha256Of(oldSlices[0]), chunkNumber: 0,
    chunkSize: oldSlices[0].length, payloadDigest,
  });
  const abandonedCandidate = healthyStore(abandoned, {
    chunkSizeBytes: ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
  });
  await expectTypedFailure(
    t, abandonedCandidate.putPayload(request),
    ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
    '256 KiB putPayload refuses to adopt abandoned 1 MiB UPLOADING row',
  );
  await expectTypedFailure(
    t, abandonedCandidate.beginStagedPayload({
      artifactDigest, chunkCount: oldSlices.length, mediaType: MEDIA_TYPE,
      payloadDigest, totalSize: size,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
    '1 MiB beginStagedPayload refuses resuming 1 MiB UPLOADING row on 256 KiB store',
  );
  await expectTypedFailure(
    t, abandonedCandidate.putStagedChunk({
      artifactDigest, chunkBytes: newSlices[1].toString('base64'),
      chunkDigest: sha256Of(newSlices[1]), chunkNumber: 1,
      chunkSize: newSlices[1].length, payloadDigest,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
    '256 KiB putStagedChunk refuses mixing into abandoned 1 MiB UPLOADING row',
  );
  // Even if all 1 MiB chunks were staged before stop, 256 KiB store refuses sealing old layout.
  await abandoned.store.putStagedChunk({
    artifactDigest, chunkBytes: oldSlices[1].toString('base64'),
    chunkDigest: sha256Of(oldSlices[1]), chunkNumber: 1,
    chunkSize: oldSlices[1].length, payloadDigest,
  });
  await expectTypedFailure(
    t, abandonedCandidate.sealStagedPayload({artifactDigest, payloadDigest}),
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
    '256 KiB store refuses sealing an unsealed 1 MiB UPLOADING row',
  );
  t.equal(allChunkRows(abandoned.database).length, 2,
    'refused mixed-layout operations leave chunk rows unchanged');

  // Reclaiming the abandoned 1 MiB upload deletes its rows and unblocks fresh 256 KiB upload.
  abandoned.nowRef.now += 60_000;
  const reclaimed = await abandonedCandidate.reclaimAbandonedUploads({
    minAgeMs: 1_000, payloadDigest,
  });
  t.equal(reclaimed.reclaimedCount, 1, 'abandoned 1 MiB upload reclaimed');
  t.equal(allChunkRows(abandoned.database).length, 0, 'abandoned 1 MiB chunks removed');
  const resealed = await abandonedCandidate.putPayload(request);
  t.equal(resealed.alreadySealed, false, 'fresh 256 KiB upload seals after reclaim');
  t.equal(resealed.chunkCount, 5, 're-uploaded payload uses 256 KiB chunks');
  t.ok((await abandonedCandidate.getSealedPayload(payloadDigest)).bytes.equals(bytes));
  abandoned.database.close();
  t.end();
});
