/**
 * The SQL statements of the artifact payload store, one owner: the table and
 * column lists, every SELECT (read as an owner fact), every write, the
 * inline parameter rendering the store sends (`executeInternal(sql, [])`,
 * readOwnerFact with no params) and the chunk_number range statements of the
 * seal and fetch reads.
 */

import {SYSTEM_TABLE_NAME} from
  '../bootstrap/system-table-schemas-constants.js';
import {
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ARTIFACT_PAYLOAD_MESSAGE,
  failTyped,
  sqlLiteral,
} from './artifact-payload-store-contract.js';

const SQL_PARAM_PATTERN = /\$(\d+)/gu;

const PAYLOAD_TABLE = SYSTEM_TABLE_NAME.ARTIFACT_PAYLOADS;
const CHUNK_TABLE = SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS;
const PAYLOAD_COLUMN_LIST =
  'payload_digest, artifact_digest, media_type, total_size, ' +
  'chunk_count, state, created_at, sealed_at';
const CHUNK_COLUMN_LIST =
  'payload_digest, chunk_number, chunk_digest, chunk_size, ' +
  'chunk_bytes_base64';

const SELECT_PAYLOAD_SQL =
  `SELECT ${PAYLOAD_COLUMN_LIST} FROM ${PAYLOAD_TABLE} ` +
  'WHERE payload_digest = $1';
const SELECT_PAYLOADS_BY_ARTIFACT_SQL =
  `SELECT ${PAYLOAD_COLUMN_LIST} FROM ${PAYLOAD_TABLE} ` +
  'WHERE artifact_digest = $1';
const SELECT_PAYLOADS_BY_STATE_SQL =
  `SELECT ${PAYLOAD_COLUMN_LIST} FROM ${PAYLOAD_TABLE} ` +
  'WHERE state = $1';
const INSERT_PAYLOAD_SQL =
  `INSERT INTO ${PAYLOAD_TABLE} (${PAYLOAD_COLUMN_LIST}) ` +
  'VALUES ($1, $2, $3, $4, $5, $6, $7, $8)';
const SEAL_PAYLOAD_SQL =
  `UPDATE ${PAYLOAD_TABLE} SET state = $1, sealed_at = $2 ` +
  'WHERE payload_digest = $3 AND state = $4';
const MARK_PAYLOAD_RECLAIMING_SQL =
  `UPDATE ${PAYLOAD_TABLE} SET state = $1 ` +
  'WHERE payload_digest = $2 AND state = $3';
const DELETE_RECLAIMING_PAYLOAD_SQL =
  `DELETE FROM ${PAYLOAD_TABLE} WHERE payload_digest = $1 AND state = $2`;
const SELECT_CHUNK_SQL =
  `SELECT ${CHUNK_COLUMN_LIST} FROM ${CHUNK_TABLE} ` +
  'WHERE payload_digest = $1 AND chunk_number = $2';
// The multi-row chunk read DELIBERATELY does not project payload_digest:
// the engine serves single-table system-table selects whose projection
// includes the table's primary-key field from the node-local
// authoritative view, which merges rows keyed by that single field - and
// that would collapse every chunk row into one per payload. Omitting the
// key (the caller already holds it) keeps this read on the normal
// partition read path that returns every row.
// The chunks of one payload are read as owner facts in single-chunk ranges
// of CHUNK_READ_BATCH_SIZE row(s) ($2 inclusive, $3 exclusive); the last range
// has no upper bound, so a row beyond chunk_count is still seen.
// Each chunk is already 1 MiB raw (~1.33 MiB base64 JSON); batching multiple
// chunks into a single SERVICE_RESPONSE frame over the primary control-plane
// WebSocket (e.g. 8 chunks = ~10.67 MiB) exceeds the 5,000 ms control-plane
// query timeout and head-of-line blocks Raft heartbeats, SWIM pings, and ACKs
// on constrained links (~2 MB/s observed on 2.4 GHz lab Wi-Fi). Single-chunk
// batches bound each control-plane response to ~1.33 MiB and let control
// traffic interleave between chunks.
const CHUNK_RANGE_COLUMNS =
  'SELECT chunk_number, chunk_digest, chunk_size, chunk_bytes_base64 ' +
  `FROM ${CHUNK_TABLE} WHERE payload_digest = $1 AND chunk_number >= $2`;
const SELECT_CHUNK_RANGE_SQL =
  `${CHUNK_RANGE_COLUMNS} AND chunk_number < $3 ORDER BY chunk_number`;
const SELECT_CHUNKS_FROM_SQL = `${CHUNK_RANGE_COLUMNS} ORDER BY chunk_number`;
const CHUNK_READ_BATCH_SIZE = 1;
const INSERT_CHUNK_SQL =
  `INSERT INTO ${CHUNK_TABLE} (${CHUNK_COLUMN_LIST}) ` +
  'VALUES ($1, $2, $3, $4, $5)';
const DELETE_PAYLOAD_CHUNKS_SQL =
  `DELETE FROM ${CHUNK_TABLE} WHERE payload_digest = $1`;

function renderParamsInline(sql, params) {
  return sql.replace(SQL_PARAM_PATTERN, (_match, rawIndex) => {
    const paramIndex = Number(rawIndex) - 1;
    if (paramIndex < 0 || paramIndex >= params.length) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
        ARTIFACT_PAYLOAD_MESSAGE.QUERY_FAILED,
      );
    }
    return sqlLiteral(params[paramIndex]);
  });
}

function chunkRangeStatements(payloadDigest, chunkCount) {
  return Array.from(
    {length: Math.ceil(chunkCount / CHUNK_READ_BATCH_SIZE)},
    (_unused, batchIndex) => {
      const from = batchIndex * CHUNK_READ_BATCH_SIZE;
      const isLast = from + CHUNK_READ_BATCH_SIZE >= chunkCount;
      return renderParamsInline(
        isLast ? SELECT_CHUNKS_FROM_SQL : SELECT_CHUNK_RANGE_SQL,
        [payloadDigest, from, from + CHUNK_READ_BATCH_SIZE],
      );
    },
  );
}

export {
  CHUNK_TABLE,
  DELETE_PAYLOAD_CHUNKS_SQL,
  DELETE_RECLAIMING_PAYLOAD_SQL,
  INSERT_CHUNK_SQL,
  INSERT_PAYLOAD_SQL,
  MARK_PAYLOAD_RECLAIMING_SQL,
  PAYLOAD_TABLE,
  SEAL_PAYLOAD_SQL,
  SELECT_CHUNK_SQL,
  SELECT_PAYLOAD_SQL,
  SELECT_PAYLOADS_BY_ARTIFACT_SQL,
  SELECT_PAYLOADS_BY_STATE_SQL,
  chunkRangeStatements,
  renderParamsInline,
};
