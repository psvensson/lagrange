/**
 * The artifact payload store over one in-memory SQLite database whose two
 * tables are created from the REAL registered schemas, shared by the store's
 * test files. The store's writes run through the executeInternal shim
 * (`$n` parameters to SQLite placeholders; every SQLite failure is the opaque
 * participant-failure result the replicated write path produces, the store
 * must never parse failure text); its reads are owner facts answered by a
 * caught-up leader double over the same database
 * (artifact-payload-owner-fact-reader.js), optionally wrapped by the test.
 */

import Database from 'better-sqlite3';

import {generateCreateIndexSQL, generateCreateTableSQL} from
  '../../src/bootstrap/system-table-schema-sql.js';
import {
  ARTIFACT_PAYLOAD_CHUNKS_SCHEMA,
  ARTIFACT_PAYLOADS_SCHEMA,
} from '../../src/bootstrap/system-table-artifact-schema-definitions.js';
import {createArtifactPayloadStore} from
  '../../src/service/artifact-payload-store.js';
import {
  createCaughtUpLeaderReader,
  selectRowsThrough,
} from './artifact-payload-owner-fact-reader.js';

const TEST_CHUNK_SIZE = 8;
const START_NOW = 10_000;
const OPAQUE_FAILURE =
  'Distributed operation failed due to participant failures';

// The executeInternal shim: reads return {rows}, writes {affectedRows}.
function createExecuteInternal(database) {
  return async (sql, params = []) => {
    const hasDollarParams = params.length > 0 && /\$(\d+)/.test(sql);
    const ordered = hasDollarParams ? [] : [...params];
    const translated = hasDollarParams ?
      sql.replace(/\$(\d+)/g, (_match, position) => {
        ordered.push(params[Number(position) - 1]);
        return '?';
      }) :
      sql;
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
  const storeExecute = options.wrapExecute ?
    options.wrapExecute(executeInternal, database) :
    executeInternal;
  const nowRef = {now: START_NOW};
  const store = createArtifactPayloadStore({
    chunkSizeBytes: options.chunkSizeBytes ?? TEST_CHUNK_SIZE,
    executeInternal: storeExecute,
    readLeaderRows: (options.wrapReader ?? ((reader) => reader))(
      createCaughtUpLeaderReader(selectRowsThrough(storeExecute))),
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
    readLeaderRows:
      createCaughtUpLeaderReader(selectRowsThrough(fixture.executeInternal)),
  });
}

export {
  OPAQUE_FAILURE,
  START_NOW,
  TEST_CHUNK_SIZE,
  createPayloadStoreFixture,
  healthyStore,
};
