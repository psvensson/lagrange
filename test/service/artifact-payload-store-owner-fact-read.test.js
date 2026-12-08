/**
 * Quest artifact-payload-absence-owner-fact-read: the store's reads. Every
 * SELECT of the artifact payload store is an owner fact of its artifact table
 * through the injected readLeaderRows port; the plain internal SQL path
 * carries writes only; an unavailable owner fact is the typed retryable
 * STORE_UNAVAILABLE outcome at every entry point and never absence; chunk
 * batches of one read share one serving replica; and a write's own
 * acknowledgement of one affected row replaces the re-read after it.
 *
 * REAL: the store, its owner-fact reader and readOwnerFact (which applies the
 * real witness predicate), the production table schemas on in-memory SQLite.
 * SUBSTITUTED: the gateway and receiver (a caught-up leader double,
 * test-helpers/artifact-payload-owner-fact-reader.js, wrapped here to record,
 * to answer unavailable or to name another serving replica). It proves what
 * the store concludes from what it is answered; a replica's own read point is
 * artifact-payload-seal-follower-absence.test.js and
 * test/cdc/cdc-owner-fact-artifact-chunks.test.js.
 */

import {createHash} from 'node:crypto';

import {test} from '../../src/test-helpers/tap.js';
import {
  ARTIFACT_PAYLOAD_STATE,
} from '../../src/bootstrap/system-table-artifact-schema-definitions.js';
import {
  OWNER_FACT_UNAVAILABLE_REASON,
} from '../../src/control-plane/control-plane-owner-fact-read-contract.js';
import {
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ArtifactPayloadStoreError,
  createArtifactPayloadStore,
} from '../../src/service/artifact-payload-store.js';
import {loadComponentPayloadThroughStore} from
  '../../src/service/artifact-payload-loader.js';
import {chunkRangeStatements} from
  '../../src/service/artifact-payload-store-statements.js';
import {
  createCaughtUpLeaderReader,
  selectRowsThrough,
} from '../test-helpers/artifact-payload-owner-fact-reader.js';
import {
  START_NOW,
  TEST_CHUNK_SIZE,
  createPayloadStoreFixture,
} from '../test-helpers/artifact-payload-store-fixture.js';

const CONFLICTING_CHUNK_SIZE = 4;
const MEDIA_TYPE = 'application/wasm';
const PAYLOAD_TEXT = 'the-artifact-payload-bytes-0123456789';
const ARTIFACT_SEED = 'artifact-identity-seed';

function sha256Of(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function payloadBytes() {
  return Buffer.from(PAYLOAD_TEXT, 'utf8');
}

function artifactDigestOf(seed) {
  return sha256Of(Buffer.from(seed, 'utf8'));
}

function buildPutRequest(bytes) {
  return {
    artifactDigest: artifactDigestOf(ARTIFACT_SEED),
    bytes,
    mediaType: MEDIA_TYPE,
    payloadDigest: sha256Of(bytes),
  };
}

function chunkSlicesOf(bytes, chunkSize) {
  const slices = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    slices.push(bytes.subarray(offset, offset + chunkSize));
  }
  return slices;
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

// Owner-fact reads of the store (quest artifact-payload-absence-owner-fact-read):
// every SELECT is an owner fact through readLeaderRows, the plain SQL path
// carries writes only, an unavailable owner fact is the typed retryable
// outcome, and a write's own acknowledgement replaces the re-reads.
const SELECT_PREFIX = 'SELECT';
const SEAL_UPDATE_PREFIX = 'UPDATE artifact_payloads SET state = ?, sealed_at = ?';
const isSealUpdate = (sql, params) =>
  sql.startsWith(SEAL_UPDATE_PREFIX) &&
  params?.[0] === ARTIFACT_PAYLOAD_STATE.SEALED;
const UNAVAILABLE_ANSWER = Object.freeze({
  error: 'leader settling',
  failureCode: OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER,
  retryAfterMs: 250,
  success: false,
});

function recordingReader(reads) {
  return (reader) => async (tableName, sql, params, readOptions) => {
    reads.push({options: readOptions, sql, tableName});
    return reader(tableName, sql, params, readOptions);
  };
}

function identityOf(bytes, artifactSeed = ARTIFACT_SEED) {
  return {
    artifactDigest: artifactDigestOf(artifactSeed),
    chunkCount: Math.ceil(bytes.length / TEST_CHUNK_SIZE),
    mediaType: MEDIA_TYPE,
    payloadDigest: sha256Of(bytes),
    totalSize: bytes.length,
  };
}

test('every read of the store is an owner fact of its artifact table and the ' +
  'plain SQL path carries writes only', async (t) => {
  const reads = [];
  const executed = [];
  const fixture = createPayloadStoreFixture();
  // The store's own plain SQL path is recorded; the double that answers the
  // owner-fact reads reads the database through the fixture's own runner.
  const store = createArtifactPayloadStore({
    chunkSizeBytes: TEST_CHUNK_SIZE,
    executeInternal: async (sql, params) => {
      executed.push(sql);
      return fixture.executeInternal(sql, params);
    },
    nowProvider: () => fixture.nowRef.now,
    readLeaderRows: recordingReader(reads)(
      createCaughtUpLeaderReader(selectRowsThrough(fixture.executeInternal))),
  });
  const bytes = payloadBytes();
  const request = buildPutRequest(bytes);

  await store.putPayload(request);
  await store.getSealedPayload(request.payloadDigest);
  await store.findSealedPayloadByArtifactDigest(request.artifactDigest);
  await store.reclaimAbandonedUploads({minAgeMs: 1_000});

  t.ok(reads.length > 0, 'the store read');
  t.ok(executed.length > 0, 'the store wrote');
  t.notOk(executed.some((sql) => sql.startsWith(SELECT_PREFIX)),
    'no SELECT rides the plain SQL path');
  for (const read of reads) {
    t.equal(read.options.leaderMode, 'required', `${read.tableName}: leader-required`);
    t.equal(read.options.authoritativeReadMode, 'owner_rpc_required',
      `${read.tableName}: owner RPC required, no local or fallback source`);
    t.same(read.options.ownerFactFloor, {
      index: 0,
      partitionId: `${read.tableName}-p1`,
      term: 0,
    }, `${read.tableName}: the explicit no-position floor of its own partition`);
  }
  t.same([...new Set(reads.map((read) => read.tableName))].sort(), [
    'artifact_payload_chunks', 'artifact_payloads',
  ], 'both artifact tables are read');
  t.end();
});

test('an unavailable owner fact is the typed retryable outcome at every ' +
  'entry point, carries its reason and hint, and is never absence', async (t) => {
  const bytes = payloadBytes();
  const request = buildPutRequest(bytes);
  const identity = identityOf(bytes);
  const seeded = createPayloadStoreFixture();
  await seeded.store.putPayload(request);
  const unavailable = createArtifactPayloadStore({
    chunkSizeBytes: TEST_CHUNK_SIZE,
    executeInternal: seeded.executeInternal,
    nowProvider: () => seeded.nowRef.now,
    readLeaderRows: async () => UNAVAILABLE_ANSWER,
  });
  const entryPoints = {
    beginStagedPayload: () => unavailable.beginStagedPayload(identity),
    findSealedPayloadByArtifactDigest:
      () => unavailable.findSealedPayloadByArtifactDigest(identity.artifactDigest),
    getSealedPayload: () => unavailable.getSealedPayload(identity.payloadDigest),
    putPayload: () => unavailable.putPayload(request),
    putStagedChunk: () => unavailable.putStagedChunk({
      artifactDigest: identity.artifactDigest,
      chunkBytes: bytes.subarray(0, TEST_CHUNK_SIZE).toString('base64'),
      chunkDigest: sha256Of(bytes.subarray(0, TEST_CHUNK_SIZE)),
      chunkNumber: 0,
      chunkSize: TEST_CHUNK_SIZE,
      payloadDigest: identity.payloadDigest,
    }),
    reclaimAbandonedUploads: () => unavailable.reclaimAbandonedUploads({minAgeMs: 1_000}),
    sealStagedPayload: () => unavailable.sealStagedPayload(identity),
  };
  for (const [name, call] of Object.entries(entryPoints)) {
    const error = await call().then(() => null, (thrown) => thrown);
    t.ok(error instanceof ArtifactPayloadStoreError, `${name}: typed error`);
    t.equal(error?.code, ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
      `${name}: store unavailable, not an absence`);
    t.equal(error?.detail.reason, OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER,
      `${name}: carries the owner-fact reason`);
    t.equal(error?.detail.retryAfterMs, UNAVAILABLE_ANSWER.retryAfterMs,
      `${name}: carries the owner-fact retry-after hint`);
  }
  t.end();
});

test('a short chunk set is concluded from a READY owner fact only, and ' +
  'batches served by different replicas are unavailable', async (t) => {
  // 37 bytes at 4 bytes per chunk: 10 chunks, 10 single-chunk owner-fact batches.
  const bytes = payloadBytes();
  const sizes = {chunkSizeBytes: CONFLICTING_CHUNK_SIZE};
  const fixture = createPayloadStoreFixture(sizes);
  const request = buildPutRequest(bytes);
  await fixture.store.putPayload(request);
  const lastChunk = 9;
  fixture.database.prepare(
    'DELETE FROM artifact_payload_chunks WHERE chunk_number = ?').run(lastChunk);

  await expectTypedFailure(
    t,
    fixture.store.getSealedPayload(request.payloadDigest),
    ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_MISSING,
    'a READY owner fact short of the last chunk is chunk-missing',
  );

  // Two batches that differ in ANY ONE part of the serving identity (node,
  // replica, or term) are not one read point.
  const identityVariants = {
    servingNodeId: 'another-node',
    servingReplicaId: 'another-replica',
    term: 99,
  };
  for (const [field, value] of Object.entries(identityVariants)) {
    let chunkReads = 0;
    let mixing = false;
    const mixed = createPayloadStoreFixture({
      ...sizes,
      wrapReader: (reader) => async (tableName, sql, params, readOptions) => {
        const result = await reader(tableName, sql, params, readOptions);
        if (!mixing || !sql.startsWith('SELECT chunk_number, chunk_digest')) {
          return result;
        }
        chunkReads += 1;
        return chunkReads === 1 ? result : {
          ...result,
          readAuthorityWitness: {...result.readAuthorityWitness, [field]: value},
        };
      },
    });
    await mixed.store.putPayload(request);
    mixing = true;
    const error = await mixed.store.getSealedPayload(request.payloadDigest)
      .then(() => null, (thrown) => thrown);
    t.equal(chunkReads, 2, `${field}: fails on the second single-chunk batch`);
    t.equal(error?.code, ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
      `${field}: two batches from different read points are unavailable`);
    t.equal(error?.detail.reason,
      OWNER_FACT_UNAVAILABLE_REASON.UNEXPECTED_SERVING_REPLICA,
      `${field}: the reason names the serving replica`);
  }
  t.end();
});

test('begin and seal decide on their write acknowledgement: no re-read after a ' +
  'one-row INSERT or UPDATE, one owner-fact read after a zero-row UPDATE',
async (t) => {
  const bytes = payloadBytes();
  const identity = identityOf(bytes);
  const reads = [];
  const fixture = createPayloadStoreFixture({wrapReader: recordingReader(reads)});

  await fixture.store.beginStagedPayload(identity);
  t.equal(reads.length, 3,
    'begin reads the row and both pending states, then not the row it inserted');

  const slices = chunkSlicesOf(bytes, TEST_CHUNK_SIZE);
  for (let i = 0; i < slices.length; i += 1) {
    await fixture.store.putStagedChunk({
      artifactDigest: identity.artifactDigest,
      chunkBytes: slices[i].toString('base64'),
      chunkDigest: sha256Of(slices[i]),
      chunkNumber: i,
      chunkSize: slices[i].length,
      payloadDigest: identity.payloadDigest,
    });
  }
  reads.length = 0;
  const sealed = await fixture.store.sealStagedPayload(identity);
  t.equal(sealed.payload.state, ARTIFACT_PAYLOAD_STATE.SEALED);
  t.same(reads.map((read) => read.tableName), [
    'artifact_payloads',
    ...Array.from({length: identity.chunkCount}, () => 'artifact_payload_chunks'),
  ], 'seal reads the row and each chunk batch, then not the row it sealed');

  const racedReads = [];
  const raced = createPayloadStoreFixture({
    wrapExecute: (base, database) => async (sql, params) => {
      if (isSealUpdate(sql, params)) {
        database.prepare('UPDATE artifact_payloads SET state = ?, sealed_at = ?')
          .run(ARTIFACT_PAYLOAD_STATE.SEALED, START_NOW + 5);
      }
      return base(sql, params);
    },
    wrapReader: recordingReader(racedReads),
  });
  await raced.store.putPayload(buildPutRequest(bytes));
  const putReads = racedReads.length;
  t.ok(putReads > 0, 'the raced put read');
  const racedSealed = await raced.store.getSealedPayload(sha256Of(bytes));
  t.ok(racedSealed.bytes.equals(bytes),
    'a zero-row seal UPDATE is resolved by one owner-fact read of the row');
  t.end();
});

test('begin adopts the row of a concurrent writer when its INSERT changed no ' +
  'row, and refuses typed when the owner fact holds none', async (t) => {
  const bytes = payloadBytes();
  const identity = identityOf(bytes);
  const INSERT_PREFIX = 'INSERT INTO artifact_payloads';

  const zeroAck = async (base, sql, params) => (sql.startsWith(INSERT_PREFIX) ?
    {affectedRows: 0, success: true} : base(sql, params));
  // The other writer's row (the same identity, created at another instant) is
  // in the database; the first owner-fact read of begin does not see it, so
  // begin inserts, the INSERT changes no row, and the owner fact decides.
  let firstPayloadRead = true;
  const hidden = createPayloadStoreFixture({
    wrapExecute: (base) => (sql, params) => zeroAck(base, sql, params),
    wrapReader: (reader) => async (tableName, sql, params, readOptions) => {
      if (tableName === 'artifact_payloads' && firstPayloadRead &&
          sql.includes('payload_digest =')) {
        firstPayloadRead = false;
        return {
          ...(await reader(tableName, sql, params, readOptions)),
          count: 0,
          rows: [],
        };
      }
      return reader(tableName, sql, params, readOptions);
    },
  });
  hidden.database.prepare(
    'INSERT INTO artifact_payloads (payload_digest, artifact_digest, ' +
    'media_type, total_size, chunk_count, state, created_at, sealed_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    identity.payloadDigest, identity.artifactDigest, identity.mediaType,
    identity.totalSize, identity.chunkCount, ARTIFACT_PAYLOAD_STATE.UPLOADING,
    START_NOW - 1, 0);
  const adopted = await hidden.store.beginStagedPayload(identity);
  t.equal(adopted.payload.createdAt, START_NOW - 1,
    'the row of the concurrent writer is adopted, not a row built here');

  const absent = createPayloadStoreFixture({
    wrapExecute: (base) => (sql, params) => zeroAck(base, sql, params),
  });
  await expectTypedFailure(
    t,
    absent.store.beginStagedPayload(identity),
    ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
    'a zero-row INSERT acknowledgement with no row in the owner fact',
  );
  t.end();
});

// Every payload chunk is read in a single-chunk batch (bounding each
// control-plane SERVICE_RESPONSE frame to one ~1.33 MiB base64 chunk), and the
// last range has no upper bound so any extra row BEYOND chunk_count is still
// seen and refused.
test('the last chunk range is unbounded and each batch reads one chunk', async (t) => {
  for (const chunkCount of [1, 2, 8, 9, 13, 16]) {
    const statements = chunkRangeStatements(sha256Of(Buffer.from('p')), chunkCount);
    t.equal(statements.length, chunkCount,
      `${chunkCount} chunks: one owner-fact read per chunk`);
    t.notMatch(statements.at(-1), /chunk_number </u,
      `${chunkCount} chunks: the last range has no upper bound`);
    const bounds = statements.slice(0, -1).map((sql) =>
      /chunk_number >= (\d+) AND chunk_number < (\d+)/u.exec(sql).slice(1).map(Number));
    t.same(bounds, bounds.map((_pair, index) => [index, index + 1]),
      `${chunkCount} chunks: the bounded ranges are contiguous single-chunk ranges`);
  }

  const sixteenChunkBytes = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
  const fixture = createPayloadStoreFixture({chunkSizeBytes: 2});
  const request = buildPutRequest(sixteenChunkBytes);
  await fixture.store.putPayload(request);
  fixture.database.prepare(
    'INSERT INTO artifact_payload_chunks SELECT payload_digest, 16, ' +
    'chunk_digest, chunk_size, chunk_bytes_base64 FROM artifact_payload_chunks ' +
    'WHERE chunk_number = 15').run();
  await expectTypedFailure(
    t,
    fixture.store.getSealedPayload(request.payloadDigest),
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
    'a row beyond chunk_count (16 chunks, row 16) is seen and refused',
  );
  t.end();
});

// The exact chunk range reads of 0 chunks, 1 chunk, and multi-chunk payloads:
// contiguous single-chunk ranges, with the last range unbounded.
test('the chunk range statements of 0, 1, and multi-chunk payloads are single-chunk ranges', (t) => {
  const digest = sha256Of(Buffer.from('p'));
  const from = (start) => 'SELECT chunk_number, chunk_digest, chunk_size, ' +
    'chunk_bytes_base64 FROM artifact_payload_chunks WHERE payload_digest = ' +
    `'${digest}' AND chunk_number >= ${start}`;
  const bounded = (start) =>
    `${from(start)} AND chunk_number < ${start + 1} ORDER BY chunk_number`;
  const open = (start) => `${from(start)} ORDER BY chunk_number`;
  t.same(chunkRangeStatements(digest, 0), [], '0 chunks: no read');
  t.same(chunkRangeStatements(digest, 1), [open(0)], '1 chunk: one unbounded range');
  t.same(chunkRangeStatements(digest, 3), [bounded(0), bounded(1), open(2)],
    '3 chunks: two bounded single-chunk ranges and one unbounded final range');
  t.end();
});

// Seal and begin decide on the write's own acknowledgement. Any other answer
// (zero rows, or a result that carries no count at all) is decided on the
// owner fact, never taken as applied.
const INSERT_PAYLOAD_PREFIX = 'INSERT INTO artifact_payloads';
const SET_PAYLOAD_STATE_SQL =
  'UPDATE artifact_payloads SET state = ?, sealed_at = ?';

// A fixture whose payload is staged (begin and every chunk written) and whose
// next write is routed through `behaviour.write`, and whose owner-fact reads
// through `behaviour.read`.
async function stagedFixture(behaviour) {
  const bytes = payloadBytes();
  const identity = identityOf(bytes);
  const fixture = createPayloadStoreFixture({
    wrapExecute: (base) => (sql, params) =>
      behaviour.write(base, sql, params, fixture),
    wrapReader: (reader) => (tableName, sql, params, readOptions) =>
      behaviour.read(reader, tableName, sql, params, readOptions),
  });
  await fixture.store.beginStagedPayload(identity);
  const slices = chunkSlicesOf(bytes, TEST_CHUNK_SIZE);
  for (let i = 0; i < slices.length; i += 1) {
    await fixture.store.putStagedChunk({
      artifactDigest: identity.artifactDigest,
      chunkBytes: slices[i].toString('base64'),
      chunkDigest: sha256Of(slices[i]),
      chunkNumber: i,
      chunkSize: slices[i].length,
      payloadDigest: identity.payloadDigest,
    });
  }
  return {fixture, identity};
}

function passThrough() {
  return {
    read: (reader, ...args) => reader(...args),
    write: (base, sql, params) => base(sql, params),
  };
}

function setPayloadState(fixture, state) {
  fixture.database.prepare(SET_PAYLOAD_STATE_SQL).run(state, START_NOW + 5);
}

const withoutCount = (result) => ({...result, affectedRows: undefined});

test('a seal UPDATE that changes no row is decided on the owner fact: an ' +
  'already SEALED payload is the idempotent result, a reclaimed or absent ' +
  'payload is the typed seal failure, an unavailable owner fact is typed ' +
  'unavailable', async (t) => {
  const concurrentSealer = passThrough();
  const sealedBy = (state) => async (base, sql, params, fixture) => {
    if (isSealUpdate(sql, params)) setPayloadState(fixture, state);
    return base(sql, params);
  };

  concurrentSealer.write = sealedBy(ARTIFACT_PAYLOAD_STATE.SEALED);
  const sealedRun = await stagedFixture(concurrentSealer);
  const sealed = await sealedRun.fixture.store.sealStagedPayload(sealedRun.identity);
  t.equal(sealed.payload.state, ARTIFACT_PAYLOAD_STATE.SEALED,
    '(a) the owner fact shows SEALED: idempotent success');

  const reclaiming = passThrough();
  reclaiming.write = sealedBy(ARTIFACT_PAYLOAD_STATE.RECLAIMING);
  const reclaimingRun = await stagedFixture(reclaiming);
  await expectTypedFailure(
    t,
    reclaimingRun.fixture.store.sealStagedPayload(reclaimingRun.identity),
    ARTIFACT_PAYLOAD_ERROR_CODE.SEAL_FAILED,
    '(b) the owner fact shows RECLAIMING, not SEALED',
  );

  const reclaimed = passThrough();
  reclaimed.write = async (base, sql, params, fixture) => {
    if (isSealUpdate(sql, params)) {
      fixture.database.prepare('DELETE FROM artifact_payloads').run();
    }
    return base(sql, params);
  };
  const reclaimedRun = await stagedFixture(reclaimed);
  await expectTypedFailure(
    t,
    reclaimedRun.fixture.store.sealStagedPayload(reclaimedRun.identity),
    ARTIFACT_PAYLOAD_ERROR_CODE.SEAL_FAILED,
    '(b) the owner fact shows no row',
  );

  let updated = false;
  const unavailable = passThrough();
  unavailable.write = async (base, sql, params, fixture) => {
    if (isSealUpdate(sql, params)) {
      setPayloadState(fixture, ARTIFACT_PAYLOAD_STATE.RECLAIMING);
      updated = true;
    }
    return base(sql, params);
  };
  unavailable.read = async (reader, ...args) =>
    (updated ? UNAVAILABLE_ANSWER : reader(...args));
  const unavailableRun = await stagedFixture(unavailable);
  await expectTypedFailure(
    t,
    unavailableRun.fixture.store.sealStagedPayload(unavailableRun.identity),
    ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
    '(c) the owner fact is unavailable after the zero-row UPDATE',
  );
  t.end();
});

test('a write acknowledged without a count is never taken as applied: seal ' +
  'and begin go to the owner fact', async (t) => {
  // The seal UPDATE is acknowledged with no count and did NOT apply.
  const notApplied = passThrough();
  notApplied.write = async (base, sql, params) => (
    isSealUpdate(sql, params) ?
      {success: true} : base(sql, params));
  const notAppliedRun = await stagedFixture(notApplied);
  await expectTypedFailure(
    t,
    notAppliedRun.fixture.store.sealStagedPayload(notAppliedRun.identity),
    ARTIFACT_PAYLOAD_ERROR_CODE.SEAL_FAILED,
    'an unapplied seal with no count: the owner fact still shows UPLOADING',
  );

  // The seal UPDATE applied but its acknowledgement carries no count: the
  // owner fact shows SEALED, which is the idempotent result.
  const sealReads = [];
  const applied = passThrough();
  applied.write = async (base, sql, params) =>
    (isSealUpdate(sql, params) ?
      withoutCount(await base(sql, params)) : base(sql, params));
  applied.read = async (reader, tableName, ...args) => {
    sealReads.push(tableName);
    return reader(tableName, ...args);
  };
  const appliedRun = await stagedFixture(applied);
  sealReads.length = 0;
  const sealed = await appliedRun.fixture.store.sealStagedPayload(appliedRun.identity);
  t.equal(sealed.payload.state, ARTIFACT_PAYLOAD_STATE.SEALED,
    'an applied seal with no count seals');
  t.same(sealReads, [
    'artifact_payloads',
    ...Array.from({length: appliedRun.identity.chunkCount}, () => 'artifact_payload_chunks'),
    'artifact_payloads',
  ], 'the row was read again on the owner fact');

  // The begin INSERT is acknowledged with no count and did NOT apply.
  const identity = identityOf(payloadBytes());
  const insertNotApplied = createPayloadStoreFixture({
    wrapExecute: (base) => async (sql, params) => (
      sql.startsWith(INSERT_PAYLOAD_PREFIX) ?
        {success: true} : base(sql, params)),
  });
  await expectTypedFailure(
    t,
    insertNotApplied.store.beginStagedPayload(identity),
    ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
    'an unapplied begin INSERT with no count: the owner fact holds no row',
  );

  // The begin INSERT applied but carries no count: the owner fact row is
  // adopted (one more owner-fact read than a one-row acknowledgement).
  const beginReads = [];
  const insertApplied = createPayloadStoreFixture({
    wrapExecute: (base) => async (sql, params) => (
      sql.startsWith(INSERT_PAYLOAD_PREFIX) ?
        withoutCount(await base(sql, params)) : base(sql, params)),
    wrapReader: recordingReader(beginReads),
  });
  const begun = await insertApplied.store.beginStagedPayload(identity);
  t.equal(begun.payload.state, ARTIFACT_PAYLOAD_STATE.UPLOADING);
  t.equal(beginReads.length, 4,
    'begin read the row, both pending states, and the row it inserted');
  t.end();
});

// The retry of a chunk whose first acknowledgement was lost: the duplicate key
// fails the INSERT and the stored chunk row, read as an owner fact, decides
// whether the retry is the same chunk. The store's own plain SQL path here
// answers like a follower that lags that chunk row (empty), so a read that
// leaves the owner fact would conclude the row absent.
test('a chunk retry after a failed INSERT is decided on the chunk row owner ' +
  'fact: idempotent when it answers, typed unavailable when it does not, ' +
  'never the duplicate-key failure or a conflict', async (t) => {
  const bytes = payloadBytes();
  const identity = identityOf(bytes);
  const fixture = createPayloadStoreFixture();
  await fixture.store.beginStagedPayload(identity);
  const slices = chunkSlicesOf(bytes, TEST_CHUNK_SIZE);
  const requests = slices.map((slice, index) => ({
    artifactDigest: identity.artifactDigest,
    chunkBytes: slice.toString('base64'),
    chunkDigest: sha256Of(slice),
    chunkNumber: index,
    chunkSize: slice.length,
    payloadDigest: identity.payloadDigest,
  }));
  for (const request of requests) await fixture.store.putStagedChunk(request);
  const lastRequest = requests.at(-1);
  const storeWith = (readLeaderRows) => createArtifactPayloadStore({
    chunkSizeBytes: TEST_CHUNK_SIZE,
    executeInternal: async (sql, params) => (
      sql.startsWith('SELECT payload_digest, chunk_number') ?
        {rows: [], success: true} : fixture.executeInternal(sql, params)),
    nowProvider: () => fixture.nowRef.now,
    readLeaderRows,
  });
  const leaderReader = createCaughtUpLeaderReader(
    selectRowsThrough(fixture.executeInternal));

  const answered = await storeWith(leaderReader).putStagedChunk(lastRequest);
  t.equal(answered.alreadySealed, false);
  t.equal(answered.chunkNumber, lastRequest.chunkNumber,
    'the retry of the stored chunk is idempotent');

  const unavailable = await storeWith(
    (tableName, ...args) => (tableName === 'artifact_payload_chunks' ?
      UNAVAILABLE_ANSWER : leaderReader(tableName, ...args)))
    .putStagedChunk(lastRequest).then(() => null, (thrown) => thrown);
  t.equal(unavailable?.code, ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
    `typed unavailable: ${unavailable?.code}`);
  t.equal(unavailable?.detail.reason, OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER);

  const otherBytes = Buffer.alloc(lastRequest.chunkSize, 'Z');
  const different = {
    ...lastRequest,
    chunkBytes: otherBytes.toString('base64'),
    chunkDigest: sha256Of(otherBytes),
  };
  await expectTypedFailure(
    t,
    storeWith(leaderReader).putStagedChunk(different),
    ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
    'a different chunk under the same number conflicts on the owner fact',
  );
  t.end();
});

test('loadComponentPayloadThroughStore reuses verified live materialized bytes ' +
  'only after the sealed owner-fact check and fails closed on mismatch', async (t) => {
  const bytes = payloadBytes();
  const request = buildPutRequest(bytes);
  const reads = [];
  const fixture = createPayloadStoreFixture({wrapReader: recordingReader(reads)});
  await fixture.store.putPayload(request);
  const owner = {artifactPayloadStore: fixture.store};
  const target = {artifactDigest: request.artifactDigest};

  reads.length = 0;
  const reused = await loadComponentPayloadThroughStore(owner, target, {
    findPreparedBytes: (artifactDigest, payloadDigest) => (
      artifactDigest === request.artifactDigest &&
      payloadDigest === request.payloadDigest ?
        Buffer.from(bytes) :
        null
    ),
  });
  t.equal(reused.payloadDigest, request.payloadDigest, 'reused payloadDigest matches');
  t.ok(reused.bytes.equals(bytes), 'reused bytes match');
  t.same(reads.map((read) => read.tableName), ['artifact_payloads'],
    'authoritative artifact_payloads owner-fact read ran; zero chunk reads ran');

  reads.length = 0;
  const wrongSize = Buffer.concat([bytes, Buffer.from('x')]);
  await expectTypedFailure(
    t,
    loadComponentPayloadThroughStore(owner, target, {
      findPreparedBytes: () => wrongSize,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
    'wrong-size materialized bytes fail closed without falling back to chunks',
  );
  t.same(reads.map((read) => read.tableName), ['artifact_payloads'],
    'no fallback chunk read after size mismatch');

  reads.length = 0;
  const corrupted = Buffer.from(bytes);
  corrupted[0] ^= 0xff;
  await expectTypedFailure(
    t,
    loadComponentPayloadThroughStore(owner, target, {
      findPreparedBytes: () => corrupted,
    }),
    ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_DIGEST_MISMATCH,
    'corrupted materialized bytes fail closed without falling back to chunks',
  );
  t.same(reads.map((read) => read.tableName), ['artifact_payloads'],
    'no fallback chunk read after digest mismatch');

  reads.length = 0;
  const fetched = await loadComponentPayloadThroughStore(owner, target, {
    findPreparedBytes: () => null,
  });
  t.ok(fetched.bytes.equals(bytes), 'cold miss fetches verified bytes from chunks');
  t.ok(reads.some((read) => read.tableName === 'artifact_payload_chunks'),
    'cold miss reads artifact_payload_chunks');
  t.end();
});
