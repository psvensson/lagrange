/**
 * Deterministic guard tests for the cluster-owned artifact payload store
 * (src/service/artifact-payload-store.js, brief §1).
 *
 * Drives the store through a real in-memory SQLite database whose two
 * tables are created from the REAL registered schemas
 * (generateCreateTableSQL / generateCreateIndexSQL over
 * ARTIFACT_PAYLOADS_SCHEMA and ARTIFACT_PAYLOAD_CHUNKS_SCHEMA), with an
 * executeInternal shim that translates the store's $n parameter grammar
 * to SQLite placeholders and — mirroring production replicated-write
 * semantics — surfaces every SQLite failure as an opaque
 * participant-failure result, never a clean constraint error.
 *
 * Proves: multi-chunk put → seal → verified read round-trip; idempotent
 * byte-identical retries (including convergence to SEALED from any
 * interruption point); fail-closed conflicting retries (identity, chunk
 * layout, conflicting chunk rows); typed refusals for unsealed, absent,
 * oversized, and format-invalid requests; typed corruption detection
 * naming the failing chunk; ORDER BY-driven chunk reassembly; and the
 * explicit-variant metadata lookup by artifact digest.
 */

import {createHash} from 'node:crypto';

import Database from 'better-sqlite3';

import {test} from '../../src/test-helpers/tap.js';
import {generateCreateIndexSQL, generateCreateTableSQL} from
  '../../src/bootstrap/system-table-schema-sql.js';
import {
  ARTIFACT_PAYLOAD_CHUNKS_SCHEMA,
  ARTIFACT_PAYLOAD_STATE,
  ARTIFACT_PAYLOADS_SCHEMA,
} from '../../src/bootstrap/system-table-artifact-schema-definitions.js';
import {
  publishArtifactThroughLifecycleSql,
} from '../../src/service/artifact-payload-publish-client.js';
import {
  ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ArtifactPayloadStoreError,
  createArtifactPayloadStore,
} from '../../src/service/artifact-payload-store.js';

const TEST_CHUNK_SIZE = 8;
const CONFLICTING_CHUNK_SIZE = 4;
const START_NOW = 10_000;
const ONE_MIB = 1024 * 1024;
const MEDIA_TYPE = 'application/wasm';
const OTHER_MEDIA_TYPE = 'application/octet-stream';
const OPAQUE_FAILURE =
  'Distributed operation failed due to participant failures';
// 37 bytes -> 5 chunks of 8, 8, 8, 8, 5 at TEST_CHUNK_SIZE.
const PAYLOAD_TEXT = 'the-artifact-payload-bytes-0123456789';
const ARTIFACT_SEED = 'artifact-identity-seed';
const OTHER_ARTIFACT_SEED = 'other-artifact-identity-seed';
const INSERT_PAYLOAD_DIRECT_SQL =
  'INSERT INTO artifact_payloads (payload_digest, artifact_digest, ' +
  'media_type, total_size, chunk_count, state, created_at, sealed_at) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
const INSERT_CHUNK_DIRECT_SQL =
  'INSERT INTO artifact_payload_chunks (payload_digest, chunk_number, ' +
  'chunk_digest, chunk_size, chunk_bytes_base64) VALUES (?, ?, ?, ?, ?)';

function sha256Of(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function payloadBytes() {
  return Buffer.from(PAYLOAD_TEXT, 'utf8');
}

function artifactDigestOf(seed) {
  return sha256Of(Buffer.from(seed, 'utf8'));
}

function buildPutRequest(bytes, overrides = {}) {
  return {
    artifactDigest: artifactDigestOf(ARTIFACT_SEED),
    bytes,
    mediaType: MEDIA_TYPE,
    payloadDigest: sha256Of(bytes),
    ...overrides,
  };
}

function chunkSlicesOf(bytes, chunkSize) {
  const slices = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    slices.push(bytes.subarray(offset, offset + chunkSize));
  }
  return slices;
}

// The executeInternal shim: $n params -> SQLite placeholders, reads
// return {rows}, writes return {affectedRows}; every SQLite error
// surfaces as the opaque participant-failure result the replicated
// write path produces (the store must never parse failure text).
function createExecuteInternal(database) {
  return async (sql, params = []) => {
    const ordered = [];
    const translated = params.length === 0 ?
      sql :
      sql.replace(/\$(\d+)/g, (_match, position) => {
        ordered.push(params[Number(position) - 1]);
        return '?';
      });
    try {
      const statement = database.prepare(translated);
      if (statement.reader) {
        return {rows: statement.all(...ordered), success: true};
      }
      const info = statement.run(...ordered);
      return {affectedRows: info.changes, success: true};
    } catch {
      return {error: OPAQUE_FAILURE, success: false};
    }
  };
}

function createPayloadStoreFixture(options = {}) {
  const database = new Database(':memory:');
  for (const schema of [
    ARTIFACT_PAYLOADS_SCHEMA,
    ARTIFACT_PAYLOAD_CHUNKS_SCHEMA,
  ]) {
    database.exec(generateCreateTableSQL(schema));
    for (const indexSql of generateCreateIndexSQL(schema)) {
      database.exec(indexSql);
    }
  }
  const executeInternal = createExecuteInternal(database);
  const nowRef = {now: START_NOW};
  const store = createArtifactPayloadStore({
    chunkSizeBytes: options.chunkSizeBytes ?? TEST_CHUNK_SIZE,
    executeInternal: options.wrapExecute ?
      options.wrapExecute(executeInternal, database) :
      executeInternal,
    maxPayloadBytes: options.maxPayloadBytes,
    maxPendingUploadBytes: options.maxPendingUploadBytes,
    maxPendingUploads: options.maxPendingUploads,
    nowProvider: () => nowRef.now,
  });
  return {database, executeInternal, nowRef, store};
}

function healthyStore(fixture, options = {}) {
  return createArtifactPayloadStore({
    chunkSizeBytes: options.chunkSizeBytes ?? TEST_CHUNK_SIZE,
    executeInternal: fixture.executeInternal,
    nowProvider: () => fixture.nowRef.now,
  });
}

function allPayloadRows(database) {
  return database.prepare(
    'SELECT * FROM artifact_payloads ORDER BY payload_digest',
  ).all();
}

function allChunkRows(database) {
  return database.prepare(
    'SELECT * FROM artifact_payload_chunks ' +
    'ORDER BY payload_digest, chunk_number',
  ).all();
}

function insertPayloadRowDirect(database, row) {
  database.prepare(INSERT_PAYLOAD_DIRECT_SQL).run(
    row.payloadDigest, row.artifactDigest, row.mediaType, row.totalSize,
    row.chunkCount, row.state, row.createdAt, row.sealedAt,
  );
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

// Seed one sealed multi-chunk payload through the real put path and
// return everything a corruption test needs to tamper with it.
async function sealedPayloadFixture() {
  const fixture = createPayloadStoreFixture();
  const bytes = payloadBytes();
  const request = buildPutRequest(bytes);
  await fixture.store.putPayload(request);
  return {bytes, fixture, request};
}

test('putPayload chunks, seals, and getSealedPayload round-trips a ' +
  'multi-chunk payload', async (t) => {
  const {database, nowRef, store} = createPayloadStoreFixture();
  const bytes = payloadBytes();
  const request = buildPutRequest(bytes);

  const put = await store.putPayload(request);
  t.equal(put.alreadySealed, false, 'a fresh put seals the payload');
  t.equal(put.chunkCount, 5, '37 bytes at chunk size 8 give 5 chunks');
  t.equal(put.totalSize, bytes.length, 'the put reports the byte size');
  t.equal(put.sealedAt, nowRef.now, 'the seal is stamped by nowProvider');

  const payloadRow = allPayloadRows(database)[0];
  t.equal(payloadRow.state, ARTIFACT_PAYLOAD_STATE.SEALED,
    'the durable row is SEALED');
  t.equal(payloadRow.chunk_count, 5, 'the row records the chunk count');
  t.equal(payloadRow.total_size, bytes.length,
    'the row records the total size');

  const chunkRows = allChunkRows(database);
  t.equal(chunkRows.length, 5, 'every chunk row is durable');
  const slices = chunkSlicesOf(bytes, TEST_CHUNK_SIZE);
  t.same(
    chunkRows.map((row) => row.chunk_bytes_base64),
    slices.map((slice) => slice.toString('base64')),
    'chunk bytes ride as base64 TEXT of exactly each raw slice',
  );
  t.same(
    chunkRows.map((row) => row.chunk_digest),
    slices.map((slice) => sha256Of(slice)),
    'each chunk digest covers the decoded chunk bytes',
  );

  const read = await store.getSealedPayload(request.payloadDigest);
  t.ok(read.bytes.equals(bytes), 'the verified read returns the bytes');
  t.equal(read.artifactDigest, request.artifactDigest,
    'the read carries the artifact identity');
  t.equal(read.mediaType, MEDIA_TYPE, 'the read carries the media type');
  t.equal(read.totalSize, bytes.length, 'the read carries the size');

  t.equal(ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES, ONE_MIB,
    'the production chunk policy constant is 1 MiB');
  t.end();
});

test('a byte-identical duplicate put is idempotent with no row churn',
  async (t) => {
    const {bytes, fixture, request} = await sealedPayloadFixture();
    const payloadRowsBefore = allPayloadRows(fixture.database);
    const chunkRowsBefore = allChunkRows(fixture.database);

    fixture.nowRef.now += 5_000;
    const replay = await fixture.store.putPayload(
      buildPutRequest(bytes),
    );
    t.equal(replay.alreadySealed, true,
      'a byte-identical retry reports alreadySealed');
    t.equal(replay.payloadDigest, request.payloadDigest,
      'the idempotent result names the payload identity');
    t.equal(replay.sealedAt, START_NOW,
      'the original seal time is preserved');
    t.same(allPayloadRows(fixture.database), payloadRowsBefore,
      'the payload row is untouched — no churn');
    t.same(allChunkRows(fixture.database), chunkRowsBefore,
      'the chunk rows are untouched — no churn');
    t.end();
  });

test('a conflicting retry fails closed typed: identity and chunk layout',
  async (t) => {
    const {bytes, fixture, request} = await sealedPayloadFixture();

    await expectTypedFailure(
      t,
      fixture.store.putPayload(
        buildPutRequest(bytes, {mediaType: OTHER_MEDIA_TYPE}),
      ),
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      'same digest with a different media type',
    );
    await expectTypedFailure(
      t,
      fixture.store.putPayload(buildPutRequest(bytes, {
        artifactDigest: artifactDigestOf(OTHER_ARTIFACT_SEED),
      })),
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      'same digest bound to a different artifact identity',
    );

    const differentLayoutStore = healthyStore(fixture, {
      chunkSizeBytes: CONFLICTING_CHUNK_SIZE,
    });
    await expectTypedFailure(
      t,
      differentLayoutStore.putPayload(buildPutRequest(bytes)),
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      'same digest with a different chunk layout',
    );

    const read = await fixture.store.getSealedPayload(
      request.payloadDigest,
    );
    t.ok(read.bytes.equals(bytes),
      'the sealed payload stays intact after refused conflicts');
    t.end();
  });

test('input refusals: digest format, claimed-digest mismatch, oversized ' +
  'payload, bytes shape, media type', async (t) => {
  const {store} = createPayloadStoreFixture({maxPayloadBytes: 16});
  const bytes = payloadBytes();

  await expectTypedFailure(
    t,
    store.putPayload(
      buildPutRequest(bytes, {payloadDigest: 'sha999:not-a-digest'}),
    ),
    ARTIFACT_PAYLOAD_ERROR_CODE.DIGEST_FORMAT_INVALID,
    'a malformed payload digest',
  );
  await expectTypedFailure(
    t,
    store.putPayload(
      buildPutRequest(bytes, {artifactDigest: 'md5:abcdef'}),
    ),
    ARTIFACT_PAYLOAD_ERROR_CODE.DIGEST_FORMAT_INVALID,
    'a malformed artifact digest',
  );
  await expectTypedFailure(
    t,
    store.putPayload(buildPutRequest(bytes, {
      payloadDigest: sha256Of(Buffer.from(OTHER_ARTIFACT_SEED, 'utf8')),
    })),
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_DIGEST_MISMATCH,
    'bytes that do not hash to the claimed digest',
  );
  await expectTypedFailure(
    t,
    store.putPayload(buildPutRequest(bytes)),
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_OVERSIZED,
    'a payload above maxPayloadBytes',
  );
  await expectTypedFailure(
    t,
    store.putPayload(buildPutRequest(bytes, {bytes: PAYLOAD_TEXT})),
    ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
    'bytes that are not a Buffer or Uint8Array',
  );
  await expectTypedFailure(
    t,
    store.putPayload(buildPutRequest(bytes, {mediaType: ''})),
    ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
    'an empty media type',
  );
  t.end();
});

test('an upload interrupted before sealing refuses reads and a ' +
  'byte-identical retry converges to SEALED', async (t) => {
  const fixture = createPayloadStoreFixture({
    wrapExecute: (base) => async (sql, params) => {
      if (sql.startsWith('UPDATE artifact_payloads')) {
        return {error: OPAQUE_FAILURE, success: false};
      }
      return base(sql, params);
    },
  });
  const bytes = payloadBytes();
  const request = buildPutRequest(bytes);

  await expectTypedFailure(
    t,
    fixture.store.putPayload(request),
    ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
    'the interrupted put surfaces the write failure',
  );
  t.equal(allPayloadRows(fixture.database)[0].state,
    ARTIFACT_PAYLOAD_STATE.UPLOADING,
    'the interrupted payload row stays UPLOADING — never bindable');
  await expectTypedFailure(
    t,
    healthyStore(fixture).getSealedPayload(request.payloadDigest),
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_UNSEALED,
    'an unsealed payload refuses verified reads',
  );

  const retry = await healthyStore(fixture).putPayload(request);
  t.equal(retry.alreadySealed, false,
    'the byte-identical retry performs the seal');
  const read = await healthyStore(fixture).getSealedPayload(
    request.payloadDigest,
  );
  t.ok(read.bytes.equals(bytes), 'the converged payload round-trips');
  t.end();
});

test('an upload interrupted mid-chunk converges to SEALED on a ' +
  'byte-identical retry', async (t) => {
  let chunkInsertCount = 0;
  const fixture = createPayloadStoreFixture({
    wrapExecute: (base) => async (sql, params) => {
      if (sql.startsWith('INSERT INTO artifact_payload_chunks')) {
        chunkInsertCount += 1;
        if (chunkInsertCount === 3) {
          return {error: OPAQUE_FAILURE, success: false};
        }
      }
      return base(sql, params);
    },
  });
  const bytes = payloadBytes();
  const request = buildPutRequest(bytes);

  await expectTypedFailure(
    t,
    fixture.store.putPayload(request),
    ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
    'the mid-chunk interruption surfaces the write failure',
  );
  t.equal(allChunkRows(fixture.database).length, 2,
    'only the chunks before the interruption are durable');

  const retry = await healthyStore(fixture).putPayload(request);
  t.equal(retry.alreadySealed, false, 'the retry completes the upload');
  t.equal(retry.chunkCount, 5, 'the retry reports the full chunk set');
  t.equal(allChunkRows(fixture.database).length, 5,
    'the retry fills in exactly the missing chunks');
  const read = await healthyStore(fixture).getSealedPayload(
    request.payloadDigest,
  );
  t.ok(read.bytes.equals(bytes),
    'the payload converges to SEALED with verified bytes');
  t.end();
});

test('a pre-existing conflicting chunk row fails the retry closed',
  async (t) => {
    const fixture = createPayloadStoreFixture();
    const bytes = payloadBytes();
    const request = buildPutRequest(bytes);
    insertPayloadRowDirect(fixture.database, {
      artifactDigest: request.artifactDigest,
      chunkCount: 5,
      createdAt: START_NOW,
      mediaType: MEDIA_TYPE,
      payloadDigest: request.payloadDigest,
      sealedAt: 0,
      state: ARTIFACT_PAYLOAD_STATE.UPLOADING,
      totalSize: bytes.length,
    });
    insertChunkRowDirect(
      fixture.database, request.payloadDigest,
      Buffer.from('wrong-chunk-bytes', 'utf8'), 0,
    );

    await expectTypedFailure(
      t,
      fixture.store.putPayload(request),
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      'a chunk row with a different digest under the same number',
    );
    t.equal(allPayloadRows(fixture.database)[0].state,
      ARTIFACT_PAYLOAD_STATE.UPLOADING,
      'the conflicting payload is never sealed');
    t.end();
  });

test('a concurrent sealer winning the guarded seal is benign success',
  async (t) => {
    const fixture = createPayloadStoreFixture({
      wrapExecute: (base, database) => async (sql, params) => {
        if (sql.startsWith('UPDATE artifact_payloads')) {
          // A concurrent byte-identical publisher seals first; the
          // guarded UPDATE (state = UPLOADING) then matches zero rows.
          // The store renders parameters into the statement as inline
          // literals, so the digest is recovered from the SQL itself.
          const digest = /payload_digest = '([^']+)'/.exec(sql)[1];
          database.prepare(
            'UPDATE artifact_payloads SET state = ?, sealed_at = ? ' +
            'WHERE payload_digest = ?',
          ).run(ARTIFACT_PAYLOAD_STATE.SEALED, START_NOW + 7, digest);
        }
        return base(sql, params);
      },
    });
    const bytes = payloadBytes();
    const request = buildPutRequest(bytes);

    const put = await fixture.store.putPayload(request);
    t.equal(put.alreadySealed, false,
      'the losing sealer still resolves as success');
    t.equal(put.sealedAt, START_NOW + 7,
      'the winning sealer\'s seal time is the visible one');
    const read = await healthyStore(fixture).getSealedPayload(
      request.payloadDigest,
    );
    t.ok(read.bytes.equals(bytes),
      'the once-sealed payload reads back verified');
    t.end();
  });

test('corruption reads refuse typed naming the failing chunk', async (t) => {
  const missing = await sealedPayloadFixture();
  missing.fixture.database.prepare(
    'DELETE FROM artifact_payload_chunks WHERE chunk_number = ?',
  ).run(2);
  await missing.fixture.store.getSealedPayload(
    missing.request.payloadDigest,
  ).then(
    () => t.fail('a missing chunk must refuse the read'),
    (error) => {
      t.equal(error.code, ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_MISSING,
        'a deleted chunk row reads as CHUNK_MISSING');
      t.equal(error.details.chunkNumber, 2,
        'the error names the missing chunk');
    },
  );

  const tampered = await sealedPayloadFixture();
  const sameLengthBytes = Buffer.from('EVILBYTE', 'utf8');
  tampered.fixture.database.prepare(
    'UPDATE artifact_payload_chunks SET chunk_bytes_base64 = ? ' +
    'WHERE chunk_number = ?',
  ).run(sameLengthBytes.toString('base64'), 1);
  await tampered.fixture.store.getSealedPayload(
    tampered.request.payloadDigest,
  ).then(
    () => t.fail('a tampered chunk must refuse the read'),
    (error) => {
      t.equal(error.code,
        ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_DIGEST_MISMATCH,
        'same-length tampering reads as CHUNK_DIGEST_MISMATCH ' +
          'over the decoded bytes');
      t.equal(error.details.chunkNumber, 1,
        'the error names the tampered chunk');
    },
  );

  const truncated = await sealedPayloadFixture();
  truncated.fixture.database.prepare(
    'UPDATE artifact_payload_chunks SET chunk_bytes_base64 = ? ' +
    'WHERE chunk_number = ?',
  ).run(Buffer.from('xyz', 'utf8').toString('base64'), 3);
  await truncated.fixture.store.getSealedPayload(
    truncated.request.payloadDigest,
  ).then(
    () => t.fail('a truncated chunk must refuse the read'),
    (error) => {
      t.equal(error.code,
        ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_SIZE_MISMATCH,
        'a decoded-size mismatch reads as CHUNK_SIZE_MISMATCH');
      t.equal(error.details.chunkNumber, 3,
        'the error names the truncated chunk');
    },
  );
  t.end();
});

test('total-size tampering and an extra chunk row refuse typed',
  async (t) => {
    const tampered = await sealedPayloadFixture();
    tampered.fixture.database.prepare(
      'UPDATE artifact_payloads SET total_size = ?',
    ).run(tampered.bytes.length + 1);
    await expectTypedFailure(
      t,
      tampered.fixture.store.getSealedPayload(
        tampered.request.payloadDigest,
      ),
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
      'a sealed total_size that disagrees with the stored bytes',
    );

    const extra = await sealedPayloadFixture();
    insertChunkRowDirect(
      extra.fixture.database, extra.request.payloadDigest,
      Buffer.from('extra', 'utf8'), 5,
    );
    await expectTypedFailure(
      t,
      extra.fixture.store.getSealedPayload(extra.request.payloadDigest),
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
      'more chunk rows than the sealed chunk count',
    );
    t.end();
  });

test('chunk-consistent tampering fails the final reassembled digest',
  async (t) => {
    const fixture = createPayloadStoreFixture();
    const first = Buffer.from('AAAAAAAA', 'utf8');
    const second = Buffer.from('BBBBBBBB', 'utf8');
    const bytes = Buffer.concat([first, second]);
    const request = buildPutRequest(bytes);
    await fixture.store.putPayload(request);

    // Swap the two chunks' contents keeping every per-chunk digest and
    // size self-consistent: only the reassembled payload digest can
    // catch the reordering.
    const swap = fixture.database.prepare(
      'UPDATE artifact_payload_chunks SET chunk_digest = ?, ' +
      'chunk_bytes_base64 = ? WHERE chunk_number = ?',
    );
    swap.run(sha256Of(second), second.toString('base64'), 0);
    swap.run(sha256Of(first), first.toString('base64'), 1);

    await expectTypedFailure(
      t,
      fixture.store.getSealedPayload(request.payloadDigest),
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_DIGEST_MISMATCH,
      'chunk-consistent reordering fails the assembled digest',
    );
    t.end();
  });

test('chunks inserted in shuffled order read back assembled in ' +
  'chunk-number order', async (t) => {
  const fixture = createPayloadStoreFixture();
  const bytes = Buffer.from('ordered-chunk-payload', 'utf8');
  const payloadDigest = sha256Of(bytes);
  const slices = chunkSlicesOf(bytes, TEST_CHUNK_SIZE);
  insertPayloadRowDirect(fixture.database, {
    artifactDigest: artifactDigestOf(ARTIFACT_SEED),
    chunkCount: slices.length,
    createdAt: START_NOW,
    mediaType: MEDIA_TYPE,
    payloadDigest,
    sealedAt: START_NOW,
    state: ARTIFACT_PAYLOAD_STATE.SEALED,
    totalSize: bytes.length,
  });
  for (const number of [2, 0, 1]) {
    insertChunkRowDirect(
      fixture.database, payloadDigest, slices[number], number,
    );
  }

  const read = await fixture.store.getSealedPayload(payloadDigest);
  t.ok(read.bytes.equals(bytes),
    'ORDER BY chunk_number reassembles shuffled inserts correctly');
  t.end();
});

test('getSealedPayload refuses an absent payload and a malformed digest',
  async (t) => {
    const {store} = createPayloadStoreFixture();
    await expectTypedFailure(
      t,
      store.getSealedPayload(sha256Of(payloadBytes())),
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_MISSING,
      'an unknown payload digest',
    );
    await expectTypedFailure(
      t,
      store.getSealedPayload('not-a-digest'),
      ARTIFACT_PAYLOAD_ERROR_CODE.DIGEST_FORMAT_INVALID,
      'a malformed digest string',
    );
    t.end();
  });

test('findSealedPayloadByArtifactDigest returns explicit variants and ' +
  'the newest sealed metadata only', async (t) => {
  const fixture = createPayloadStoreFixture();
  const artifactDigest = artifactDigestOf(ARTIFACT_SEED);
  const olderBytes = Buffer.from('older-payload-revision', 'utf8');
  const newerBytes = Buffer.from('newer-payload-revision', 'utf8');
  await fixture.store.putPayload(
    buildPutRequest(olderBytes, {artifactDigest}),
  );
  fixture.nowRef.now += 1_000;
  await fixture.store.putPayload(
    buildPutRequest(newerBytes, {artifactDigest}),
  );
  // An UPLOADING row for the same artifact must never surface.
  insertPayloadRowDirect(fixture.database, {
    artifactDigest,
    chunkCount: 1,
    createdAt: fixture.nowRef.now + 1,
    mediaType: MEDIA_TYPE,
    payloadDigest: sha256Of(Buffer.from('unsealed', 'utf8')),
    sealedAt: 0,
    state: ARTIFACT_PAYLOAD_STATE.UPLOADING,
    totalSize: 8,
  });

  const found = await fixture.store.findSealedPayloadByArtifactDigest(
    artifactDigest,
  );
  t.equal(found.found, true, 'a sealed payload reports found: true');
  t.equal(found.payload.payloadDigest, sha256Of(newerBytes),
    'the newest SEALED payload wins');
  t.equal(found.payload.sealedAt, START_NOW + 1_000,
    'the metadata carries the seal time');
  t.equal(found.payload.chunkCount, 3,
    'the metadata carries the chunk count');
  t.equal(found.payload.totalSize, newerBytes.length,
    'the metadata carries the total size');
  t.notOk(Object.hasOwn(found.payload, 'bytes'),
    'the lookup is metadata-only — no chunk bytes');

  const absent = await fixture.store.findSealedPayloadByArtifactDigest(
    artifactDigestOf(OTHER_ARTIFACT_SEED),
  );
  t.same(absent, {found: false},
    'an unknown artifact digest is an explicit found: false variant');

  const uploadingOnly = createPayloadStoreFixture();
  insertPayloadRowDirect(uploadingOnly.database, {
    artifactDigest,
    chunkCount: 1,
    createdAt: START_NOW,
    mediaType: MEDIA_TYPE,
    payloadDigest: sha256Of(Buffer.from('pending', 'utf8')),
    sealedAt: 0,
    state: ARTIFACT_PAYLOAD_STATE.UPLOADING,
    totalSize: 8,
  });
  const pending =
    await uploadingOnly.store.findSealedPayloadByArtifactDigest(
      artifactDigest,
    );
  t.same(pending, {found: false},
    'UPLOADING-only artifacts are explicitly not found');

  await expectTypedFailure(
    t,
    fixture.store.findSealedPayloadByArtifactDigest('bogus'),
    ARTIFACT_PAYLOAD_ERROR_CODE.DIGEST_FORMAT_INVALID,
    'a malformed artifact digest',
  );
  t.end();
});

test('staged upload supports out-of-order chunks, mid-upload resume, ' +
  'idempotent replay, and exposes read-only bounds', async (t) => {
  const fixture = createPayloadStoreFixture({maxPayloadBytes: 128});
  t.equal(fixture.store.chunkSizeBytes, TEST_CHUNK_SIZE,
    'store exposes read-only chunkSizeBytes');
  t.equal(fixture.store.maxPayloadBytes, 128,
    'store exposes read-only maxPayloadBytes');

  const bytes = payloadBytes();
  const payloadDigest = sha256Of(bytes);
  const artifactDigest = artifactDigestOf(ARTIFACT_SEED);
  const slices = chunkSlicesOf(bytes, TEST_CHUNK_SIZE);

  const begun = await fixture.store.beginStagedPayload({
    artifactDigest,
    chunkCount: slices.length,
    mediaType: MEDIA_TYPE,
    payloadDigest,
    totalSize: bytes.length,
  });
  t.equal(begun.alreadySealed, false);
  t.equal(begun.payload.state, ARTIFACT_PAYLOAD_STATE.UPLOADING);

  // Upload first two chunks in shuffled order, then simulate mid-upload resume.
  for (const idx of [2, 0]) {
    const stored = await fixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: slices[idx].toString('base64'),
      chunkDigest: sha256Of(slices[idx]),
      chunkNumber: idx,
      chunkSize: slices[idx].length,
      payloadDigest,
    });
    t.equal(stored.alreadySealed, false);
    t.equal(stored.chunkNumber, idx);
  }

  // Sealing with missing chunks refuses typed and leaves row UPLOADING.
  await expectTypedFailure(
    t,
    fixture.store.sealStagedPayload({artifactDigest, payloadDigest}),
    ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_MISSING,
    'seal before all chunks are present',
  );

  // Resume adopts the existing UPLOADING row and re-sends chunk 0 idempotently.
  const resumed = await fixture.store.beginStagedPayload({
    artifactDigest,
    chunkCount: slices.length,
    mediaType: MEDIA_TYPE,
    payloadDigest,
    totalSize: bytes.length,
  });
  t.equal(resumed.alreadySealed, false);
  t.equal(resumed.payload.state, ARTIFACT_PAYLOAD_STATE.UPLOADING);
  for (const idx of [0, 4, 1, 3]) {
    await fixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: slices[idx].toString('base64'),
      chunkDigest: sha256Of(slices[idx]),
      chunkNumber: idx,
      chunkSize: slices[idx].length,
      payloadDigest,
    });
  }

  const sealed = await fixture.store.sealStagedPayload({
    artifactDigest,
    chunkCount: slices.length,
    mediaType: MEDIA_TYPE,
    payloadDigest,
    totalSize: bytes.length,
  });
  t.equal(sealed.alreadySealed, false);
  t.equal(sealed.payload.state, ARTIFACT_PAYLOAD_STATE.SEALED);

  // Post-seal idempotent begin, chunk, and seal converge cleanly.
  const beginAgain = await fixture.store.beginStagedPayload({
    artifactDigest,
    chunkCount: slices.length,
    mediaType: MEDIA_TYPE,
    payloadDigest,
    totalSize: bytes.length,
  });
  t.equal(beginAgain.alreadySealed, true);
  const chunkAgain = await fixture.store.putStagedChunk({
    artifactDigest,
    chunkBytes: slices[0].toString('base64'),
    chunkDigest: sha256Of(slices[0]),
    chunkNumber: 0,
    chunkSize: slices[0].length,
    payloadDigest,
  });
  t.equal(chunkAgain.alreadySealed, true);
  const sealAgain = await fixture.store.sealStagedPayload({
    artifactDigest,
    payloadDigest,
  });
  t.equal(sealAgain.alreadySealed, true);

  // Conflicting chunk against a SEALED payload fails closed.
  const wrongFirst = Buffer.from('WRONG000', 'utf8');
  await expectTypedFailure(
    t,
    fixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: wrongFirst.toString('base64'),
      chunkDigest: sha256Of(wrongFirst),
      chunkNumber: 0,
      chunkSize: wrongFirst.length,
      payloadDigest,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
    'conflicting chunk on a sealed payload',
  );

  const read = await fixture.store.getSealedPayload(payloadDigest);
  t.ok(read.bytes.equals(bytes));
  t.end();
});

test('staged chunk validation refuses orphan chunks, non-canonical base64, ' +
  'bad sizes, bad digests, and out-of-range indices', async (t) => {
  const fixture = createPayloadStoreFixture();
  const bytes = payloadBytes();
  const payloadDigest = sha256Of(bytes);
  const artifactDigest = artifactDigestOf(ARTIFACT_SEED);
  const slices = chunkSlicesOf(bytes, TEST_CHUNK_SIZE);

  // Orphan chunk before begin refuses PAYLOAD_MISSING with zero chunk writes.
  await expectTypedFailure(
    t,
    fixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: slices[0].toString('base64'),
      chunkDigest: sha256Of(slices[0]),
      chunkNumber: 0,
      chunkSize: slices[0].length,
      payloadDigest,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_MISSING,
    'orphan chunk without begin row',
  );
  t.equal(allChunkRows(fixture.database).length, 0);

  await fixture.store.beginStagedPayload({
    artifactDigest,
    chunkCount: slices.length,
    mediaType: MEDIA_TYPE,
    payloadDigest,
    totalSize: bytes.length,
  });

  // Non-canonical base64 (trailing bits 'AB==' decodes to 0x00 -> canonical 'AA==').
  await expectTypedFailure(
    t,
    fixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: 'AB==',
      chunkDigest: sha256Of(Buffer.from([0])),
      chunkNumber: 0,
      chunkSize: 1,
      payloadDigest,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
    'non-canonical base64 trailing bits',
  );

  // Wrong chunkSize vs expected position size (chunk 0 must be 8 bytes, not 5).
  const shortSlice = slices[4];
  await expectTypedFailure(
    t,
    fixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: shortSlice.toString('base64'),
      chunkDigest: sha256Of(shortSlice),
      chunkNumber: 0,
      chunkSize: shortSlice.length,
      payloadDigest,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_SIZE_MISMATCH,
    'short chunk at non-final chunk number',
  );

  // Corrupt chunk digest.
  await expectTypedFailure(
    t,
    fixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: slices[0].toString('base64'),
      chunkDigest: sha256Of(slices[1]),
      chunkNumber: 0,
      chunkSize: slices[0].length,
      payloadDigest,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_DIGEST_MISMATCH,
    'mismatched chunk digest',
  );

  // Out-of-range chunk number.
  await expectTypedFailure(
    t,
    fixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: slices[4].toString('base64'),
      chunkDigest: sha256Of(slices[4]),
      chunkNumber: slices.length,
      chunkSize: slices[4].length,
      payloadDigest,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
    'chunk number >= chunkCount',
  );
  t.equal(allChunkRows(fixture.database).length, 0);
  t.end();
});

test('pending upload limits bound concurrent UPLOADING work and unblock ' +
  'after seal or reclaim', async (t) => {
  const countFixture = createPayloadStoreFixture({maxPendingUploads: 1});
  const firstBytes = Buffer.from('first-pending-upload', 'utf8');
  const secondBytes = Buffer.from('second-pending-upload', 'utf8');
  const artifactA = artifactDigestOf('artifact-a');
  const artifactB = artifactDigestOf('artifact-b');

  await countFixture.store.beginStagedPayload({
    artifactDigest: artifactA,
    chunkCount: Math.ceil(firstBytes.length / TEST_CHUNK_SIZE),
    mediaType: MEDIA_TYPE,
    payloadDigest: sha256Of(firstBytes),
    totalSize: firstBytes.length,
  });

  // Idempotent retry of the same UPLOADING payload stays allowed at limit.
  const retrySame = await countFixture.store.beginStagedPayload({
    artifactDigest: artifactA,
    chunkCount: Math.ceil(firstBytes.length / TEST_CHUNK_SIZE),
    mediaType: MEDIA_TYPE,
    payloadDigest: sha256Of(firstBytes),
    totalSize: firstBytes.length,
  });
  t.equal(retrySame.alreadySealed, false);

  // A distinct second upload exceeds maxPendingUploads.
  await expectTypedFailure(
    t,
    countFixture.store.beginStagedPayload({
      artifactDigest: artifactB,
      chunkCount: Math.ceil(secondBytes.length / TEST_CHUNK_SIZE),
      mediaType: MEDIA_TYPE,
      payloadDigest: sha256Of(secondBytes),
      totalSize: secondBytes.length,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.PENDING_UPLOAD_LIMIT_EXCEEDED,
    'distinct upload exceeding maxPendingUploads',
  );

  // Reclaiming the abandoned upload frees the slot for the second upload.
  countFixture.nowRef.now += 60_000;
  const reclaimed = await countFixture.store.reclaimAbandonedUploads({
    minAgeMs: 1_000,
  });
  t.equal(reclaimed.reclaimedCount, 1);
  t.equal(reclaimed.reclaimedBytes, firstBytes.length);

  const begunSecond = await countFixture.store.beginStagedPayload({
    artifactDigest: artifactB,
    chunkCount: Math.ceil(secondBytes.length / TEST_CHUNK_SIZE),
    mediaType: MEDIA_TYPE,
    payloadDigest: sha256Of(secondBytes),
    totalSize: secondBytes.length,
  });
  t.equal(begunSecond.alreadySealed, false);

  // Byte bound test.
  const byteFixture = createPayloadStoreFixture({maxPendingUploadBytes: 30});
  await byteFixture.store.beginStagedPayload({
    artifactDigest: artifactA,
    chunkCount: Math.ceil(firstBytes.length / TEST_CHUNK_SIZE),
    mediaType: MEDIA_TYPE,
    payloadDigest: sha256Of(firstBytes),
    totalSize: firstBytes.length,
  });
  await expectTypedFailure(
    t,
    byteFixture.store.beginStagedPayload({
      artifactDigest: artifactB,
      chunkCount: Math.ceil(secondBytes.length / TEST_CHUNK_SIZE),
      mediaType: MEDIA_TYPE,
      payloadDigest: sha256Of(secondBytes),
      totalSize: secondBytes.length,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.PENDING_UPLOAD_LIMIT_EXCEEDED,
    'distinct upload exceeding maxPendingUploadBytes',
  );
  t.end();
});

test('reclaimAbandonedUploads never touches SEALED payloads and survives ' +
  'a concurrent seal race without deleting chunks', async (t) => {
  const fixture = createPayloadStoreFixture();
  const sealedBytes = Buffer.from('already-sealed-payload', 'utf8');
  const abandonedBytes = Buffer.from('abandoned-uploading-payload', 'utf8');
  const freshBytes = Buffer.from('fresh-uploading-payload', 'utf8');

  await fixture.store.putPayload(buildPutRequest(sealedBytes));
  const abandonedDigest = sha256Of(abandonedBytes);
  const abandonedSlices = chunkSlicesOf(abandonedBytes, TEST_CHUNK_SIZE);
  await fixture.store.beginStagedPayload({
    artifactDigest: artifactDigestOf('abandoned'),
    chunkCount: abandonedSlices.length,
    mediaType: MEDIA_TYPE,
    payloadDigest: abandonedDigest,
    totalSize: abandonedBytes.length,
  });
  await fixture.store.putStagedChunk({
    artifactDigest: artifactDigestOf('abandoned'),
    chunkBytes: abandonedSlices[0].toString('base64'),
    chunkDigest: sha256Of(abandonedSlices[0]),
    chunkNumber: 0,
    chunkSize: abandonedSlices[0].length,
    payloadDigest: abandonedDigest,
  });

  fixture.nowRef.now += 50_000;
  const freshDigest = sha256Of(freshBytes);
  await fixture.store.beginStagedPayload({
    artifactDigest: artifactDigestOf('fresh'),
    chunkCount: Math.ceil(freshBytes.length / TEST_CHUNK_SIZE),
    mediaType: MEDIA_TYPE,
    payloadDigest: freshDigest,
    totalSize: freshBytes.length,
  });

  // Targeted reclaim on SEALED row does nothing.
  const sealAttempt = await fixture.store.reclaimAbandonedUploads({
    minAgeMs: 0,
    payloadDigest: sha256Of(sealedBytes),
  });
  t.equal(sealAttempt.reclaimedCount, 0);

  // Age-filtered reclaim removes only the old abandoned upload and its chunks.
  const sweep = await fixture.store.reclaimAbandonedUploads({
    maxReclaimCount: 10,
    minAgeMs: 10_000,
  });
  t.equal(sweep.reclaimedCount, 1);
  t.same(sweep.reclaimedDigests, [abandonedDigest]);
  t.equal(
    allChunkRows(fixture.database).filter(
      (row) => row.payload_digest === abandonedDigest,
    ).length,
    0,
    'abandoned chunks are cleaned up after payload row deletion',
  );
  const stillSealed = await fixture.store.getSealedPayload(
    sha256Of(sealedBytes),
  );
  t.ok(stillSealed.bytes.equals(sealedBytes), 'SEALED payload untouched');

  // Reclaim-vs-seal race: concurrent sealer wins before RECLAIMING update.
  const raceBytes = Buffer.from('raced-seal-wins-payload', 'utf8');
  const raceDigest = sha256Of(raceBytes);
  const raceArtifact = artifactDigestOf('race-artifact');
  const raceFixture = createPayloadStoreFixture({
    wrapExecute: (base, database) => async (sql, params) => {
      if (sql.startsWith('UPDATE artifact_payloads SET state = \'RECLAIMING\'')) {
        database.prepare(
          'UPDATE artifact_payloads SET state = ?, sealed_at = ? ' +
          'WHERE payload_digest = ?',
        ).run(ARTIFACT_PAYLOAD_STATE.SEALED, START_NOW + 99, raceDigest);
      }
      return base(sql, params);
    },
  });
  const raceSlices = chunkSlicesOf(raceBytes, TEST_CHUNK_SIZE);
  await raceFixture.store.beginStagedPayload({
    artifactDigest: raceArtifact,
    chunkCount: raceSlices.length,
    mediaType: MEDIA_TYPE,
    payloadDigest: raceDigest,
    totalSize: raceBytes.length,
  });
  for (let i = 0; i < raceSlices.length; i += 1) {
    await raceFixture.store.putStagedChunk({
      artifactDigest: raceArtifact,
      chunkBytes: raceSlices[i].toString('base64'),
      chunkDigest: sha256Of(raceSlices[i]),
      chunkNumber: i,
      chunkSize: raceSlices[i].length,
      payloadDigest: raceDigest,
    });
  }
  raceFixture.nowRef.now += 60_000;
  const raceReclaim = await raceFixture.store.reclaimAbandonedUploads({
    minAgeMs: 1_000,
    payloadDigest: raceDigest,
  });
  t.equal(raceReclaim.reclaimedCount, 0,
    'concurrent seal winner prevents reclaim');
  const readAfterRace = await healthyStore(raceFixture).getSealedPayload(
    raceDigest,
  );
  t.ok(readAfterRace.bytes.equals(raceBytes),
    'concurrently sealed payload keeps every chunk intact');
  t.end();
});

test('reclaimAbandonedUploads holds RECLAIMING PK fence against concurrent ' +
  're-upload/seal before chunk deletion and completes crashed RECLAIMING rows',
async (t) => {
  const bytes = Buffer.from('reclaim-pk-fence-payload-bytes', 'utf8');
  const digest = sha256Of(bytes);
  const artifactDigest = artifactDigestOf('reclaim-fence');
  const slices = chunkSlicesOf(bytes, TEST_CHUNK_SIZE);
  const concurrentErrors = [];
  let injectedRace = false;

  let outerFixture = null;
  outerFixture = createPayloadStoreFixture({
    wrapExecute: (base) => async (sql, params) => {
      if (!injectedRace &&
          sql.startsWith('DELETE FROM artifact_payload_chunks')) {
        injectedRace = true;
        const peer = healthyStore(outerFixture);
        const attempts = [
          peer.beginStagedPayload({
            artifactDigest,
            chunkCount: slices.length,
            mediaType: MEDIA_TYPE,
            payloadDigest: digest,
            totalSize: bytes.length,
          }),
          peer.putStagedChunk({
            artifactDigest,
            chunkBytes: slices[0].toString('base64'),
            chunkDigest: sha256Of(slices[0]),
            chunkNumber: 0,
            chunkSize: slices[0].length,
            payloadDigest: digest,
          }),
          peer.sealStagedPayload({
            artifactDigest,
            payloadDigest: digest,
          }),
          peer.putPayload({
            artifactDigest,
            bytes,
            mediaType: MEDIA_TYPE,
            payloadDigest: digest,
          }),
        ];
        for (const attempt of attempts) {
          try {
            await attempt;
          } catch (error) {
            concurrentErrors.push(error.code);
          }
        }
      }
      return base(sql, params);
    },
  });

  await outerFixture.store.beginStagedPayload({
    artifactDigest,
    chunkCount: slices.length,
    mediaType: MEDIA_TYPE,
    payloadDigest: digest,
    totalSize: bytes.length,
  });
  await outerFixture.store.putStagedChunk({
    artifactDigest,
    chunkBytes: slices[0].toString('base64'),
    chunkDigest: sha256Of(slices[0]),
    chunkNumber: 0,
    chunkSize: slices[0].length,
    payloadDigest: digest,
  });

  outerFixture.nowRef.now += 60_000;
  const reclaimed = await outerFixture.store.reclaimAbandonedUploads({
    minAgeMs: 1_000,
    payloadDigest: digest,
  });
  t.equal(reclaimed.reclaimedCount, 1);
  t.same(concurrentErrors, [
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_RECLAIMING,
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_RECLAIMING,
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_RECLAIMING,
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_RECLAIMING,
  ], 'every concurrent begin/chunk/seal/putPayload fails closed during RECLAIMING');
  t.equal(allChunkRows(outerFixture.database).length, 0);

  // After reclaim finishes removing the PK row, fresh putPayload succeeds.
  const freshSeal = await healthyStore(outerFixture).putPayload({
    artifactDigest,
    bytes,
    mediaType: MEDIA_TYPE,
    payloadDigest: digest,
  });
  t.equal(freshSeal.alreadySealed, false);
  t.ok((await healthyStore(outerFixture).getSealedPayload(digest)).bytes.equals(
    bytes,
  ));

  // Simulate crash mid-reclaim: row stuck in RECLAIMING with leftover chunk
  // and fresh created_at (newer than minAgeMs).
  const crashBytes = Buffer.from('crashed-mid-reclaim-bytes', 'utf8');
  const crashDigest = sha256Of(crashBytes);
  const crashArtifact = artifactDigestOf('crash-reclaim');
  const crashSlices = chunkSlicesOf(crashBytes, TEST_CHUNK_SIZE);
  const crashFixture = createPayloadStoreFixture();
  await crashFixture.store.beginStagedPayload({
    artifactDigest: crashArtifact,
    chunkCount: crashSlices.length,
    mediaType: MEDIA_TYPE,
    payloadDigest: crashDigest,
    totalSize: crashBytes.length,
  });
  await crashFixture.store.putStagedChunk({
    artifactDigest: crashArtifact,
    chunkBytes: crashSlices[0].toString('base64'),
    chunkDigest: sha256Of(crashSlices[0]),
    chunkNumber: 0,
    chunkSize: crashSlices[0].length,
    payloadDigest: crashDigest,
  });
  crashFixture.database.prepare(
    'UPDATE artifact_payloads SET state = ? WHERE payload_digest = ?',
  ).run(ARTIFACT_PAYLOAD_STATE.RECLAIMING, crashDigest);

  // Sweep with large minAgeMs still completes the crashed RECLAIMING row.
  const recovered = await crashFixture.store.reclaimAbandonedUploads({
    minAgeMs: 999_999,
  });
  t.equal(recovered.reclaimedCount, 1);
  t.same(recovered.reclaimedDigests, [crashDigest]);
  t.equal(allChunkRows(crashFixture.database).length, 0);
  const resealed = await crashFixture.store.putPayload({
    artifactDigest: crashArtifact,
    bytes: crashBytes,
    mediaType: MEDIA_TYPE,
    payloadDigest: crashDigest,
  });
  t.equal(resealed.alreadySealed, false);
  t.end();
});

test('renderParamsInline preserves literal $1/$2 sequences in parameter ' +
  'values without second-order substitution', async (t) => {
  const fixture = createPayloadStoreFixture();
  const bytes = Buffer.from('dollar-placeholder-safety-payload', 'utf8');
  const digest = sha256Of(bytes);
  const artifactDigest = artifactDigestOf('dollar-media');
  const mediaTypeWithPlaceholders = 'application/wasm+$1+$2';

  await fixture.store.putPayload({
    artifactDigest,
    bytes,
    mediaType: mediaTypeWithPlaceholders,
    payloadDigest: digest,
  });
  const read = await fixture.store.getSealedPayload(digest);
  t.equal(read.mediaType, mediaTypeWithPlaceholders);
  t.ok(read.bytes.equals(bytes));
  t.end();
});

test('chunk_number null is rejected for chunk 0 in both ArtifactPayloadStore ' +
  'and publishArtifactThroughLifecycleSql', async (t) => {
  const bytes = Buffer.from('null-chunk-zero-check', 'utf8');
  const digest = sha256Of(bytes);
  const artifactDigest = artifactDigestOf('null-chunk-zero');

  // 1. Store rejects a corrupt chunk row whose chunk_number is null.
  const storeFixture = createPayloadStoreFixture({
    wrapExecute: (base) => async (sql, params) => {
      const res = await base(sql, params);
      if (sql.startsWith('SELECT chunk_number, chunk_digest')) {
        return {
          ...res,
          rows: res.rows.map((row) => ({...row, chunk_number: null})),
        };
      }
      return res;
    },
  });
  await healthyStore(storeFixture).putPayload({
    artifactDigest,
    bytes,
    mediaType: MEDIA_TYPE,
    payloadDigest: digest,
  });
  await expectTypedFailure(
    t,
    storeFixture.store.getSealedPayload(digest),
    ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_MISSING,
    'null chunk_number must not coerce to chunk 0',
  );

  // 2. Publish client rejects a chunk response with chunk_number: null for 0.
  let clientRejected = null;
  try {
    await publishArtifactThroughLifecycleSql({
      artifactDigest,
      bytes,
      chunkSizeBytes: 64,
      execute: async (_sql, [rawParam]) => {
        const req = JSON.parse(rawParam);
        return {
          rows: [{
            action: req.action,
            already_sealed: false,
            artifact_digest: artifactDigest,
            chunk_count: 1,
            chunk_number: null,
            media_type: MEDIA_TYPE,
            payload_digest: digest,
            state: ARTIFACT_PAYLOAD_STATE.UPLOADING,
            total_size: bytes.length,
          }],
        };
      },
      mediaType: MEDIA_TYPE,
    });
  } catch (error) {
    clientRejected = error;
  }
  t.ok(clientRejected instanceof Error, 'publish client must reject null chunk_number');
  t.match(clientRejected.message, /chunk_number/u);
  t.end();
});
