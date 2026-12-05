// Quest artifact-payload-absence-owner-fact-read, tier B: the artifact payload
// store's seal reads the CHUNKS of a payload as an owner fact answered by the
// real receiver of a real raft group.
//
// Real: the store (createArtifactPayloadStore) with its owner-fact reader, the
// real readOwnerFact, and, for the artifact_payload_chunks table, the
// fixture's three-replica raft-rs group (the production table schema), its
// per-node strict-read surface (CDCIntegrationService, ControlPlaneSystemTable
// Gateway, QueryExecutor) and PartitionService.handleRemoteQuery as receiver;
// the chunk rows are raft writes through the leader.
// Substituted: the artifact_payloads partition (one group is hosted, so the
// store's payload-row read is answered by a caught-up-leader double holding
// the UPLOADING row, test-helpers/artifact-payload-owner-fact-reader.js),
// the seal UPDATE's acknowledgement (one affected row), and, as the fixture
// names, query channel transit between routers.
// Ceiling: one process; the chunks group only. The two-group seal, a leader
// that fails transiently and a follower that lags a chunk are tier A
// (test/service/artifact-payload-seal-follower-absence.test.js).
import {ARTIFACT_PAYLOAD_CHUNKS_SCHEMA, ARTIFACT_PAYLOAD_STATE} from
  '../../src/bootstrap/system-table-artifact-schema-definitions.js';
import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {OWNER_FACT_UNAVAILABLE_REASON} from
  '../../src/control-plane/control-plane-owner-fact-read-contract.js';
import {
  ARTIFACT_PAYLOAD_ERROR_CODE,
  buildChunkLayout,
  sha256DigestOf,
} from '../../src/service/artifact-payload-store-contract.js';
import {createArtifactPayloadStore} from
  '../../src/service/artifact-payload-store.js';
import {test} from '../../src/test-helpers/tap.js';
import {createCaughtUpLeaderReader} from
  '../test-helpers/artifact-payload-owner-fact-reader.js';
import {openLedgerGroupSurface} from './cdc-owner-fact-group-fixture.js';

const TEST_TIMEOUT_MS = 120000;
const CHUNK_TABLE = SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS;
const TEST_CHUNK_SIZE = 8;
// 37 bytes -> 5 chunks of 8, 8, 8, 8, 5.
const PAYLOAD_BYTES = Buffer.from('the-artifact-payload-bytes-0123456789', 'utf8');
const PAYLOAD_DIGEST = sha256DigestOf(PAYLOAD_BYTES);
const ARTIFACT_DIGEST = sha256DigestOf(Buffer.from('artifact-identity', 'utf8'));
const MEDIA_TYPE = 'application/wasm';
const CHUNK_LAYOUT = buildChunkLayout(PAYLOAD_BYTES, TEST_CHUNK_SIZE);
const LAST_CHUNK = String(CHUNK_LAYOUT.length - 1);
const SEED_NOW_MS = 1_000_000;

// The chunks group's table descriptor for the fixture: the production schema,
// the store's chunk insert, and a chunk row whose operation id is its number.
const CHUNKS_GROUP = Object.freeze({
  tableName: CHUNK_TABLE,
  schema: ARTIFACT_PAYLOAD_CHUNKS_SCHEMA,
  insertSql: 'INSERT INTO artifact_payload_chunks (payload_digest, ' +
    'chunk_number, chunk_digest, chunk_size, chunk_bytes_base64) ' +
    'VALUES (?, ?, ?, ?, ?)',
  readSql: 'SELECT chunk_number FROM artifact_payload_chunks ' +
    'WHERE payload_digest = ?',
  rowParams: (chunkNumber) => {
    const chunk = CHUNK_LAYOUT[Number(chunkNumber)];
    return [PAYLOAD_DIGEST, chunk.chunkNumber, chunk.chunkDigest,
      chunk.chunkSize, chunk.chunkBytes.toString('base64')];
  },
});
const IDENTITY = Object.freeze({
  artifactDigest: ARTIFACT_DIGEST,
  chunkCount: CHUNK_LAYOUT.length,
  mediaType: MEDIA_TYPE,
  payloadDigest: PAYLOAD_DIGEST,
  totalSize: PAYLOAD_BYTES.length,
});
const UPLOADING_PAYLOAD_ROW = Object.freeze({
  artifact_digest: ARTIFACT_DIGEST,
  chunk_count: CHUNK_LAYOUT.length,
  created_at: SEED_NOW_MS,
  media_type: MEDIA_TYPE,
  payload_digest: PAYLOAD_DIGEST,
  sealed_at: 0,
  state: ARTIFACT_PAYLOAD_STATE.UPLOADING,
  total_size: PAYLOAD_BYTES.length,
});

// The store over one node's strict-read surface for the chunks table.
function storeOver(surface) {
  const payloadRowReader = createCaughtUpLeaderReader(
    async () => [UPLOADING_PAYLOAD_ROW]);
  return createArtifactPayloadStore({
    chunkSizeBytes: TEST_CHUNK_SIZE,
    executeInternal: async () => ({affectedRows: 1, success: true}),
    nowProvider: () => SEED_NOW_MS,
    readLeaderRows: (tableName, sql, params, readOptions) =>
      tableName === CHUNK_TABLE ?
        surface.readLeaderRequired(tableName, sql, params, readOptions) :
        payloadRowReader(tableName, sql, params, readOptions),
  });
}

async function writeChunks(group, leader, chunkNumbers) {
  for (const chunkNumber of chunkNumbers) {
    await group.writeRow(leader, String(chunkNumber));
  }
}

async function sealOutcome(store) {
  try {
    return {sealed: await store.sealStagedPayload(IDENTITY)};
  } catch (error) {
    return {error};
  }
}

test('the seal reads every chunk as an owner fact answered by the real ' +
  'receiver of the chunks leader', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  const group = await openLedgerGroupSurface(t, import.meta.url, CHUNKS_GROUP);
  const [leader, reader] = group.services;
  await group.settleLeader(leader);
  await writeChunks(group, leader, CHUNK_LAYOUT.map((chunk) => chunk.chunkNumber));
  const surface = await group.surfaceOf(reader.nodeId, {leaderNodeId: leader.nodeId});

  const outcome = await sealOutcome(storeOver(surface));

  t.equal(outcome.sealed?.payload.state, ARTIFACT_PAYLOAD_STATE.SEALED,
    `sealed: ${outcome.error?.code} ${JSON.stringify(outcome.error?.detail)}`);
  const qualified = group.transit.filter(({leaderRead}) =>
    leaderRead?.kind === 'owner_fact');
  t.ok(qualified.length >= 1, 'the read left the reading node as an owner-fact read');
  t.ok(qualified.every(({targetNodeId}) => targetNodeId === leader.nodeId),
    'every owner-fact read went to the leader');
});

test('a fresh leader that has not applied the last committed chunk makes the ' +
  'seal typed unavailable, never chunk-missing', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  const group = await openLedgerGroupSurface(t, import.meta.url, CHUNKS_GROUP);
  const [previous, other, fresh] = group.services;
  await group.settleLeader(previous);
  await writeChunks(group, previous,
    CHUNK_LAYOUT.slice(0, -1).map((chunk) => chunk.chunkNumber));
  await group.freshLeaderBehindCommit(previous, fresh, LAST_CHUNK);
  const surface = await group.surfaceOf(other.nodeId, {leaderNodeId: fresh.nodeId});

  const outcome = await sealOutcome(storeOver(surface));

  t.equal(fresh.db.prepare('SELECT count(*) AS n FROM artifact_payload_chunks')
    .get().n, CHUNK_LAYOUT.length - 1,
  'setup: the fresh leader\'s own database lacks the last committed chunk, ' +
    'so a plain read of it would conclude chunk-missing');
  t.equal(outcome.error?.code, ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
    `typed unavailable: ${outcome.error?.code} ${outcome.error?.message}`);
  t.equal(outcome.error?.detail?.reason,
    OWNER_FACT_UNAVAILABLE_REASON.ELECTION_LOG_NOT_APPLIED,
    'the reason is the receiver\'s own refusal');
  t.not(outcome.error?.code, ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_MISSING,
    'never an absence conclusion');
  t.ok(group.transit.filter(({targetNodeId}) => targetNodeId === fresh.nodeId)
    .every(({answer}) => answer?.success === false && answer?.rowSet === undefined),
  'the fresh leader shipped no rows');
});
