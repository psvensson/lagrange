/**
 * Regression suite for parameterized artifact-payload chunk writes, server-typed
 * transient write mapping to STORE_UNAVAILABLE, fast SQL statement lexing /
 * head classification, deferred locking-read AST parsing, and SqlParseCache
 * max-length guarding.
 */
import {createHash} from 'node:crypto';
import Database from 'better-sqlite3';

import {test} from '../../src/test-helpers/tap.js';
import {
  ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ArtifactPayloadStoreError,
} from '../../src/service/artifact-payload-store.js';
import {
  requireVerifiedChunkBytes,
} from '../../src/service/artifact-payload-store-contract.js';
import {
  buildSystemTableMutationRoutingGapFailure,
} from '../../src/control-plane/control-plane-mutation-readiness.js';
import {
  createPayloadStoreFixture,
  TEST_CHUNK_SIZE,
} from '../test-helpers/artifact-payload-store-fixture.js';
import {
  lexPartitionStatement,
  lexPartitionStatementHead,
} from '../../src/partition/partition-statement-admission-lexer.js';
import {
  classifyPartitionStatementHead,
} from '../../src/partition/partition-statement-admission.js';
import {
  prepareOperationsLockingReadCheck,
} from '../../src/partition/partition-locking-read-write-check.js';
import {SqlParseCache} from '../../src/query/sql-parse-cache.js';
import {SQL_PARSE_MEMO_MAX_SQL_LENGTH} from '../../src/query/sql-parser-ast-memo.js';

function sha256Of(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

test('putStagedChunk sends parameterized ? placeholders and never inlines base64 in SQL',
  async (t) => {
    const recordedWrites = [];
    const fixture = createPayloadStoreFixture({
      wrapExecute: (base) => async (sql, params) => {
        recordedWrites.push({sql, params});
        return base(sql, params);
      },
    });
    const bytes = Buffer.from('a'.repeat(TEST_CHUNK_SIZE), 'utf8');
    const digest = sha256Of(bytes);
    const artifactDigest = sha256Of(Buffer.from('artifact-param-test', 'utf8'));
    const chunkBase64 = bytes.toString('base64');

    await fixture.store.beginStagedPayload({
      artifactDigest,
      chunkCount: 1,
      mediaType: 'application/wasm',
      payloadDigest: digest,
      totalSize: bytes.length,
    });
    await fixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: chunkBase64,
      chunkDigest: digest,
      chunkNumber: 0,
      chunkSize: bytes.length,
      payloadDigest: digest,
    });

    const chunkWrite = recordedWrites.find((entry) =>
      entry.sql.startsWith('INSERT INTO artifact_payload_chunks'),
    );
    t.ok(chunkWrite, 'chunk insert was sent through executeInternal');
    t.ok(chunkWrite.sql.includes('VALUES (?, ?, ?, ?, ?)'),
      'chunk insert uses ? parameter placeholders');
    t.equal(chunkWrite.sql.includes(chunkBase64), false,
      'base64 payload is never inlined into the SQL text');
    t.same(chunkWrite.params, [digest, 0, digest, bytes.length, chunkBase64],
      'chunk insert binds payload fields via params');
    t.end();
  });

test('runWrite maps server-typed transient participant failures to STORE_UNAVAILABLE and fails closed on SQLITE/opaque errors',
  async (t) => {
    const transientCases = [
      {
        name: 'top-level partition_write_outcome_unknown',
        result: {success: false, failureCode: 'partition_write_outcome_unknown', error: 'unknown'},
      },
      {
        name: 'participant ROUTER_MESSAGE_TIMEOUT',
        result: {
          success: false,
          error: 'timeout',
          participantFailures: [{errorCode: 'ROUTER_MESSAGE_TIMEOUT'}],
        },
      },
      {
        name: 'participant NOT_LEADER',
        result: {
          success: false,
          error: 'not leader',
          participantFailures: [{errorCode: 'NOT_LEADER'}],
        },
      },
      {
        name: 'participant backpressured',
        result: {
          success: false,
          error: 'busy',
          participantFailures: [{backpressured: true}],
        },
      },
      {
        name: 'participant deferRetry',
        result: {
          success: false,
          error: 'retry',
          participantFailures: [{deferRetry: true}],
        },
      },
      {
        name: 'real buildSystemTableMutationRoutingGapFailure',
        result: buildSystemTableMutationRoutingGapFailure({
          tableName: 'artifact_payload_chunks',
          error: {errorCode: 'ROUTER_MESSAGE_TIMEOUT', retryAfterMs: 1000},
        }),
        expectedRetryAfterMs: 1000,
      },
    ];

    const bytes = Buffer.from('a'.repeat(TEST_CHUNK_SIZE), 'utf8');
    const digest = sha256Of(bytes);
    const artifactDigest = sha256Of(Buffer.from('artifact-transient', 'utf8'));

    for (const tc of transientCases) {
      const fixture = createPayloadStoreFixture({
        wrapExecute: (base) => async (sql, params) => (
          sql.trimStart().startsWith('SELECT') ? base(sql, params) : tc.result
        ),
      });
      await fixture.store.beginStagedPayload({
        artifactDigest,
        chunkCount: 1,
        mediaType: 'application/wasm',
        payloadDigest: digest,
        totalSize: bytes.length,
      }).then(
        () => t.fail(`${tc.name}: expected rejection`),
        (error) => {
          t.ok(error instanceof ArtifactPayloadStoreError, `${tc.name}: typed error`);
          t.equal(error.code, ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
            `${tc.name}: mapped to STORE_UNAVAILABLE`);
          if (tc.expectedRetryAfterMs !== undefined) {
            t.equal(error.detail.retryAfterMs, tc.expectedRetryAfterMs,
              `${tc.name}: preserves server retryAfterMs hint`);
          }
        },
      );
    }

    const nonTransientCases = [
      {
        name: 'top-level SQLITE_CONSTRAINT even with deferRetry true',
        result: {
          success: false,
          error: 'constraint',
          errorCode: 'SQLITE_CONSTRAINT',
          deferRetry: true,
        },
      },
      {
        name: 'SQLITE_CONSTRAINT participant error overrides top-level deferRetry true',
        result: {
          success: false,
          error: 'constraint',
          deferRetry: true,
          participantFailures: [{errorCode: 'SQLITE_CONSTRAINT', deferRetry: true}],
        },
      },
      {
        name: 'opaque participant failure without transient signals',
        result: {
          success: false,
          error: 'unexpected failure',
          participantFailures: [{errorCode: 'INTERNAL_ERROR'}],
        },
      },
    ];

    for (const tc of nonTransientCases) {
      const fixture = createPayloadStoreFixture({
        wrapExecute: (base) => async (sql, params) => (
          sql.trimStart().startsWith('SELECT') ? base(sql, params) : tc.result
        ),
      });
      await fixture.store.beginStagedPayload({
        artifactDigest,
        chunkCount: 1,
        mediaType: 'application/wasm',
        payloadDigest: digest,
        totalSize: bytes.length,
      }).then(
        () => t.fail(`${tc.name}: expected rejection`),
        (error) => {
          t.ok(error instanceof ArtifactPayloadStoreError, `${tc.name}: typed error`);
          t.equal(error.code, ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
            `${tc.name}: stays QUERY_FAILED`);
        },
      );
    }
    t.end();
  });

test('fast lexer scanQuoted, head-only classification, deferred lock AST parse, and SqlParseCache max length',
  (t) => {
    const bigLiteral = `'${'x'.repeat(20_000)}''escaped''${'y'.repeat(20_000)}'`;
    const insertSql = `/* leading comment */\n  INSERT INTO chunks VALUES (${bigLiteral})`;
    const lexed = lexPartitionStatement(insertSql);
    t.equal(lexed.head, 'INSERT', 'full lex parses large quoted literal with escaped quotes');
    t.equal(lexPartitionStatementHead(insertSql).head, 'INSERT',
      'head-only lex returns INSERT after comment and whitespace');
    t.equal(classifyPartitionStatementHead(insertSql).admitted, true,
      'classifyPartitionStatementHead admits INSERT');
    t.equal(classifyPartitionStatementHead('  WITH cte AS (SELECT 1) SELECT * FROM cte').kind, 'read',
      'WITH CTE read classifies accurately');
    t.equal(classifyPartitionStatementHead('PRAGMA user_version').admitted, false,
      'PRAGMA is refused');

    const db = new Database(':memory:');
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)');
    const service = {db, tableName: 'items', partitionId: 'items-p1'};
    // Pass intentionally unparseable SQL text after service.tableName is known:
    // with 0 durable locking-read rows, prepareOperationsLockingReadCheck must
    // exit BEFORE invoking SQLParser on operations.
    const prepared = prepareOperationsLockingReadCheck(service, {
      operations: [{sql: 'INSERT INTO items VALUES (1, ' + bigLiteral + ')'}],
      transactionId: 'tx-1',
    });
    t.equal(prepared.unavailable, null, 'no unavailability with writable db');
    t.equal(prepared.context, null, '0 durable locks short-circuits before parsing write ASTs');
    db.close();

    const cache = new SqlParseCache(8);
    const oversizedSql = `SELECT '${'z'.repeat(SQL_PARSE_MEMO_MAX_SQL_LENGTH + 10)}'`;
    cache.set(oversizedSql, 'sqlite', {type: 'SELECT'});
    t.equal(cache.get(oversizedSql, 'sqlite'), null,
      'SqlParseCache does not retain SQL above SQL_PARSE_MEMO_MAX_SQL_LENGTH');
    t.equal(cache.peekReadOnly(oversizedSql, 'sqlite'), null,
      'peekReadOnly bypasses oversized SQL');
    t.equal(cache.cache.size, 0, 'oversized SQL never enters cache map');
    t.end();
  });

test('transient write classifier matrix: partition_write_not_leader, wrapper unmasking, retryAfterMs aggregation, and committed SQLITE fail-closed',
  async (t) => {
    const bytes = Buffer.from('b'.repeat(TEST_CHUNK_SIZE), 'utf8');
    const digest = sha256Of(bytes);
    const artifactDigest = sha256Of(Buffer.from('artifact-matrix', 'utf8'));

    const transientMatrix = [
      {
        name: 'real partition_write_not_leader maps to STORE_UNAVAILABLE',
        result: {
          success: false,
          failureCode: 'partition_write_not_leader',
          error: 'replica is not leader',
          retryAfterMs: 0.4,
        },
        expectedReason: 'partition_write_not_leader',
        expectedRetryAfterMs: 1,
      },
      {
        name: 'wrapper DISTRIBUTED_PARTICIPANT_FAILURE unmasks concrete participant failureCode and max fractional retryAfterMs',
        result: {
          success: false,
          error: 'Distributed operation failed due to participant failures',
          errorCode: 'DISTRIBUTED_PARTICIPANT_FAILURE',
          participantFailures: [
            {failureCode: 'partition_write_not_leader', retryAfterMs: 12.1},
            {errorCode: 'ROUTER_MESSAGE_TIMEOUT', consensus: {retryAfterMs: 41.3}},
          ],
        },
        expectedReason: 'partition_write_not_leader',
        expectedRetryAfterMs: 42,
      },
      {
        name: 'consensus.retryAfterMs propagates when top-level retryAfterMs is absent',
        result: {
          success: false,
          failureCode: 'partition_write_consensus_recovery_required',
          consensus: {retryAfterMs: 75.01},
        },
        expectedReason: 'partition_write_consensus_recovery_required',
        expectedRetryAfterMs: 76,
      },
      {
        name: 'firstFailedParticipant-only transient failure and retryAfterMs propagate',
        result: {
          success: false,
          errorCode: 'DISTRIBUTED_PARTICIPANT_FAILURE',
          firstFailedParticipant: {
            errorCode: 'OUTBOUND_QUEUE_BACKPRESSURE',
            retryAfterMs: 19.2,
          },
        },
        expectedReason: 'OUTBOUND_QUEUE_BACKPRESSURE',
        expectedRetryAfterMs: 20,
      },
    ];

    for (const tc of transientMatrix) {
      const fixture = createPayloadStoreFixture({
        wrapExecute: (base) => async (sql, params) => (
          sql.trimStart().startsWith('SELECT') ? base(sql, params) : tc.result
        ),
      });
      await fixture.store.beginStagedPayload({
        artifactDigest,
        chunkCount: 1,
        mediaType: 'application/wasm',
        payloadDigest: digest,
        totalSize: bytes.length,
      }).then(
        () => t.fail(`${tc.name}: expected rejection`),
        (error) => {
          t.ok(error instanceof ArtifactPayloadStoreError, `${tc.name}: typed error`);
          t.equal(error.code, ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
            `${tc.name}: mapped to STORE_UNAVAILABLE`);
          t.equal(error.detail.reason, tc.expectedReason,
            `${tc.name}: unmasked concrete reason`);
          t.equal(error.detail.retryAfterMs, tc.expectedRetryAfterMs,
            `${tc.name}: propagated rounded retryAfterMs`);
        },
      );
    }

    const failClosedMatrix = [
      {
        name: 'committed failureCode SQLITE_CONSTRAINT_PRIMARYKEY with errorCode null and deferRetry true',
        result: {
          success: false,
          error: 'UNIQUE constraint failed',
          errorCode: null,
          failureCode: 'SQLITE_CONSTRAINT_PRIMARYKEY',
          committed: true,
          outcome: 'statement_failed',
          deferRetry: true,
          retryAfterMs: 250,
        },
      },
      {
        name: 'mixed transient + committed SQLITE participant fails closed',
        result: {
          success: false,
          errorCode: 'DISTRIBUTED_PARTICIPANT_FAILURE',
          deferRetry: true,
          participantFailures: [
            {errorCode: 'ROUTER_MESSAGE_TIMEOUT', retryAfterMs: 100},
            {
              errorCode: null,
              failureCode: 'SQLITE_CONSTRAINT_PRIMARYKEY',
              committed: true,
              outcome: 'statement_failed',
              deferRetry: true,
            },
          ],
        },
      },
      {
        name: 'non-true empty object result fails closed with QUERY_FAILED',
        result: {},
      },
      {
        name: 'null result fails closed with QUERY_FAILED',
        result: null,
      },
      {
        name: 'result with success undefined fails closed with QUERY_FAILED',
        result: {success: undefined, affectedRows: 1},
      },
    ];

    for (const tc of failClosedMatrix) {
      const fixture = createPayloadStoreFixture({
        wrapExecute: (base) => async (sql, params) => (
          sql.trimStart().startsWith('SELECT') ? base(sql, params) : tc.result
        ),
      });
      await fixture.store.beginStagedPayload({
        artifactDigest,
        chunkCount: 1,
        mediaType: 'application/wasm',
        payloadDigest: digest,
        totalSize: bytes.length,
      }).then(
        () => t.fail(`${tc.name}: expected rejection`),
        (error) => {
          t.ok(error instanceof ArtifactPayloadStoreError, `${tc.name}: typed error`);
          t.equal(error.code, ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
            `${tc.name}: fails closed as QUERY_FAILED`);
        },
      );
    }

    // Thrown transient error from executeInternal maps to STORE_UNAVAILABLE with retryAfterMs.
    const thrownFixture = createPayloadStoreFixture({
      wrapExecute: (base) => async (sql, params) => {
        if (sql.trimStart().startsWith('SELECT')) {
          return base(sql, params);
        }
        throw Object.assign(new Error('leader stepped down'), {
          failureCode: 'partition_write_not_leader',
          consensus: {retryAfterMs: 37.2},
        });
      },
    });
    await thrownFixture.store.beginStagedPayload({
      artifactDigest,
      chunkCount: 1,
      mediaType: 'application/wasm',
      payloadDigest: digest,
      totalSize: bytes.length,
    }).then(
      () => t.fail('thrown transient error: expected rejection'),
      (error) => {
        t.ok(error instanceof ArtifactPayloadStoreError, 'thrown transient: typed error');
        t.equal(error.code, ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
          'thrown transient error maps to STORE_UNAVAILABLE');
        t.equal(error.detail.reason, 'partition_write_not_leader',
          'thrown transient preserves concrete reason');
        t.equal(error.detail.retryAfterMs, 38,
          'thrown transient propagates rounded consensus retryAfterMs');
      },
    );
    t.end();
  });

test('writeChunkIdempotently checks owner-fact readback when affectedRows !== 1 and requireVerifiedChunkBytes rejects tampered stored chunks',
  async (t) => {
    const bytes = Buffer.from('12345678', 'utf8');
    const digest = sha256Of(bytes);
    const artifactDigest = sha256Of(Buffer.from('artifact-chunk-readback', 'utf8'));
    const chunkBase64 = bytes.toString('base64');

    // Case 1: affectedRows === 0 when no row exists -> QUERY_FAILED (INSERT_NOT_APPLIED).
    const missingFixture = createPayloadStoreFixture({
      wrapExecute: (base) => async (sql, params) => {
        if (sql.startsWith('INSERT INTO artifact_payload_chunks')) {
          return {success: true, affectedRows: 0};
        }
        return base(sql, params);
      },
    });
    await missingFixture.store.beginStagedPayload({
      artifactDigest,
      chunkCount: 1,
      mediaType: 'application/wasm',
      payloadDigest: digest,
      totalSize: bytes.length,
    });
    await missingFixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: chunkBase64,
      chunkDigest: digest,
      chunkNumber: 0,
      chunkSize: bytes.length,
      payloadDigest: digest,
    }).then(
      () => t.fail('missing row after affectedRows: 0 must fail'),
      (error) => {
        t.equal(error.code, ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
          'affectedRows: 0 with absent owner-fact row fails closed with QUERY_FAILED');
      },
    );

    // Case 2: affectedRows omitted when matching row already exists -> idempotent success.
    const matchingFixture = createPayloadStoreFixture({
      wrapExecute: (base) => async (sql, params) => {
        if (sql.startsWith('INSERT INTO artifact_payload_chunks')) {
          await base(sql, params);
          return {success: true};
        }
        return base(sql, params);
      },
    });
    await matchingFixture.store.beginStagedPayload({
      artifactDigest,
      chunkCount: 1,
      mediaType: 'application/wasm',
      payloadDigest: digest,
      totalSize: bytes.length,
    });
    const matched = await matchingFixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: chunkBase64,
      chunkDigest: digest,
      chunkNumber: 0,
      chunkSize: bytes.length,
      payloadDigest: digest,
    });
    t.equal(matched.chunkDigest, digest,
      'omitted affectedRows adopts verified matching owner-fact row');

    // Case 3: affectedRows === 0 when conflicting row exists -> CONFLICTING_PAYLOAD.
    const conflictBytes = Buffer.from('abcdefgh', 'utf8');
    const conflictDigest = sha256Of(conflictBytes);
    const conflictFixture = createPayloadStoreFixture({
      wrapExecute: (base) => async (sql, params) => {
        if (sql.startsWith('INSERT INTO artifact_payload_chunks')) {
          return {success: true, affectedRows: 0};
        }
        return base(sql, params);
      },
    });
    await conflictFixture.store.beginStagedPayload({
      artifactDigest,
      chunkCount: 1,
      mediaType: 'application/wasm',
      payloadDigest: digest,
      totalSize: bytes.length,
    });
    conflictFixture.database.prepare(
      'INSERT INTO artifact_payload_chunks ' +
      '(payload_digest, chunk_number, chunk_digest, chunk_size, chunk_bytes_base64) ' +
      'VALUES (?, ?, ?, ?, ?)',
    ).run(digest, 0, conflictDigest, conflictBytes.length, conflictBytes.toString('base64'));
    await conflictFixture.store.putStagedChunk({
      artifactDigest,
      chunkBytes: chunkBase64,
      chunkDigest: digest,
      chunkNumber: 0,
      chunkSize: bytes.length,
      payloadDigest: digest,
    }).then(
      () => t.fail('conflicting owner-fact row must fail'),
      (error) => {
        t.equal(error.code, ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
          'affectedRows: 0 with conflicting owner-fact row fails with CONFLICTING_PAYLOAD');
      },
    );

    // Case 4: requireVerifiedChunkBytes rejects non-canonical base64 and non-final size mismatch.
    t.throws(
      () => requireVerifiedChunkBytes(
        {
          chunk_number: 0,
          chunk_size: 1,
          chunk_digest: sha256Of(Buffer.from([0])),
          chunk_bytes_base64: 'AB==',
        },
        0,
        digest,
        {chunkSizeBytes: 8, expectedSize: 1, isFinalChunk: true},
      ),
      {code: ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT},
      'non-canonical stored base64 fails closed',
    );
    const shortNonFinal = Buffer.from('abcd', 'utf8');
    t.throws(
      () => requireVerifiedChunkBytes(
        {
          chunk_number: 0,
          chunk_size: shortNonFinal.length,
          chunk_digest: sha256Of(shortNonFinal),
          chunk_bytes_base64: shortNonFinal.toString('base64'),
        },
        0,
        digest,
        {chunkSizeBytes: 8, expectedSize: 8, isFinalChunk: false},
      ),
      {code: ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_SIZE_MISMATCH},
      'non-final chunk with stored size != expectedSize fails closed with CHUNK_SIZE_MISMATCH',
    );
    t.end();
  });

test('multi-MB production chunk-size artifact payload upload round-trips with verified per-chunk and full SHA-256 digests',
  async (t) => {
    const totalBytes = (3 * 1024 * 1024) + (512 * 1024);
    const expectedChunkCount = Math.ceil(totalBytes / ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES);
    const payloadBytes = Buffer.alloc(totalBytes);
    for (let i = 0; i < totalBytes; i += 4096) {
      payloadBytes.writeUInt32BE(i, i);
    }
    const payloadDigest = sha256Of(payloadBytes);
    const artifactDigest = sha256Of(Buffer.from('multi-mb-artifact', 'utf8'));
    const fixture = createPayloadStoreFixture({
      chunkSizeBytes: ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
      maxPayloadBytes: 8 * 1024 * 1024,
      maxPendingUploadBytes: 8 * 1024 * 1024,
    });

    const putResult = await fixture.store.putPayload({
      artifactDigest,
      bytes: payloadBytes,
      mediaType: 'application/octet-stream',
      payloadDigest,
    });
    t.equal(putResult.chunkCount, expectedChunkCount,
      `3.5 MiB splits into ${expectedChunkCount} production 256 KiB chunks`);
    t.equal(putResult.totalSize, totalBytes, 'putPayload records exact total byte size');
    t.equal(putResult.payloadDigest, payloadDigest, 'putPayload returns payloadDigest');

    const storedChunks = fixture.database.prepare(
      'SELECT chunk_number, chunk_digest, chunk_size FROM artifact_payload_chunks ' +
      'WHERE payload_digest = ? ORDER BY chunk_number',
    ).all(payloadDigest);
    t.equal(storedChunks.length, expectedChunkCount,
      `all ${expectedChunkCount} chunks persisted in SQLite`);
    for (let index = 0; index < expectedChunkCount; index += 1) {
      const start = index * ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES;
      const end = Math.min(start + ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES, totalBytes);
      const slice = payloadBytes.subarray(start, end);
      t.equal(storedChunks[index].chunk_number, index, `chunk ${index} ordinal matches`);
      t.equal(storedChunks[index].chunk_size, slice.length, `chunk ${index} size matches`);
      t.equal(storedChunks[index].chunk_digest, sha256Of(slice),
        `chunk ${index} SHA-256 digest matches`);
    }

    const sealed = await fixture.store.getSealedPayload(payloadDigest);
    t.equal(sealed.totalSize, totalBytes, 'sealed read totalSize matches');
    t.equal(sha256Of(sealed.bytes), payloadDigest,
      'reassembled sealed payload SHA-256 matches original');
    t.equal(Buffer.compare(sealed.bytes, payloadBytes), 0,
      'reassembled sealed bytes match original byte-for-byte');
    t.end();
  });
