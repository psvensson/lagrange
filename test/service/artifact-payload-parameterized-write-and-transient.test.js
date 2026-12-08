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
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ArtifactPayloadStoreError,
} from '../../src/service/artifact-payload-store.js';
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
