import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const SNAPSHOT_FILE_MARKER = '.split-snapshot-';
const SNAPSHOT_FILE_SUFFIX = '.db';
const SQLITE_SIDE_SUFFIXES = Object.freeze(['', '-wal', '-shm', '-journal']);
const MATERIALIZE_CHUNK_ROWS = 2000;
const SQLITE_BEGIN_SQL = 'BEGIN';
const SQLITE_SCHEMA_QUERY =
  'SELECT sql FROM sqlite_master WHERE type = ? AND name = ?';
const SQLITE_TABLE_TYPE = 'table';
const TEMP_DB_PRAGMAS_SQL = [
  'PRAGMA journal_mode = OFF;',
  'PRAGMA synchronous = OFF;',
  'PRAGMA locking_mode = EXCLUSIVE;',
  'PRAGMA temp_store = MEMORY;',
  'PRAGMA foreign_keys = OFF;',
].join(' ');
const SQL_LIST_SEPARATOR = ', ';
const SQL_PLACEHOLDER = '?';
const TYPE_FUNCTION = 'function';
const SNAPSHOT_CLOSED_ERROR = 'Split snapshot database is closed';
const ESCAPED_DOUBLE_QUOTE = '""';

function quoteSqliteIdentifier(identifier) {
  return `"${String(identifier).replace(/"/gu, ESCAPED_DOUBLE_QUOTE)}"`;
}

function unlinkSnapshotArtifacts(snapshotPath) {
  if (!snapshotPath) return;
  for (const suffix of SQLITE_SIDE_SUFFIXES) {
    fs.rmSync(`${snapshotPath}${suffix}`, {force: true});
  }
}

function cleanupStaleSnapshotFiles(dbPath, activeSnapshotPaths) {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) return;
  const prefix = `${path.basename(dbPath)}${SNAPSHOT_FILE_MARKER}`;
  const entries = fs.readdirSync(dir);
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith(SNAPSHOT_FILE_SUFFIX)) {
      continue;
    }
    const candidatePath = path.join(dir, entry);
    if (activeSnapshotPaths.has(candidatePath)) {
      continue;
    }
    unlinkSnapshotArtifacts(candidatePath);
  }
}

function closeDatabaseQuietly(db) {
  if (db && db.open) {
    db.close();
  }
}

function openPinnedSourceReadDb(dbPath, tableName) {
  const sourceReadDb = new Database(dbPath, {readonly: true, fileMustExist: true});
  try {
    // SQLite WAL mode acquires its snapshot read-mark on the first read after
    // BEGIN, not on BEGIN alone. Reading sqlite_master synchronously in the
    // same turn as snapshotBarrierIndex pins the exact point-in-time snapshot.
    sourceReadDb.exec(SQLITE_BEGIN_SQL);
    const schemaRow = sourceReadDb.prepare(SQLITE_SCHEMA_QUERY)
      .get(SQLITE_TABLE_TYPE, tableName);
    return {sourceReadDb, tableSql: schemaRow?.sql || null};
  } catch (error) {
    closeDatabaseQuietly(sourceReadDb);
    throw error;
  }
}

async function copyPinnedTableToDetachedDb({
  sourceReadDb,
  tempDb,
  tableName,
  tableSql,
  assertStillActive,
  yieldTurn,
  isClosed,
}) {
  if (!tableSql) {
    return;
  }
  tempDb.exec(tableSql);
  const quotedTable = quoteSqliteIdentifier(tableName);
  const columns = sourceReadDb.prepare(`PRAGMA table_info(${quotedTable})`)
    .all()
    .map((column) => column.name);
  if (columns.length === 0) {
    return;
  }
  const quotedColumns = columns.map(quoteSqliteIdentifier).join(SQL_LIST_SEPARATOR);
  const placeholders = columns.map(() => SQL_PLACEHOLDER).join(SQL_LIST_SEPARATOR);
  const selectSql = `SELECT ${quotedColumns} FROM ${quotedTable}`;
  const insertSql =
    `INSERT INTO ${quotedTable} (${quotedColumns}) VALUES (${placeholders})`;
  const insertStmt = tempDb.prepare(insertSql);
  const insertChunk = tempDb.transaction((rows) => {
    for (const row of rows) {
      insertStmt.run(row);
    }
  });
  const iterator = sourceReadDb.prepare(selectSql).raw(true).iterate();
  let chunk = [];
  for (const row of iterator) {
    if (isClosed()) return;
    chunk.push(row);
    if (chunk.length >= MATERIALIZE_CHUNK_ROWS) {
      if (typeof assertStillActive === TYPE_FUNCTION) assertStillActive();
      insertChunk(chunk);
      chunk = [];
      if (typeof yieldTurn === TYPE_FUNCTION) await yieldTurn();
    }
  }
  if (chunk.length > 0 && !isClosed()) {
    if (typeof assertStillActive === TYPE_FUNCTION) assertStillActive();
    insertChunk(chunk);
  }
}

/**
 * Open a point-in-time snapshot reader pinned synchronously at the caller's
 * turn, then detach it into a local single-table SQLite snapshot copy during
 * `materialize()` so the live source DB's read transaction is closed BEFORE
 * multi-minute network backfill RPCs begin (preventing WAL pinning).
 * @param {Object} params
 * @param {string} params.dbPath - Source SQLite database path.
 * @param {string} params.tableName - Logical table name to snapshot.
 * @return {Object} Snapshot reader {prepare, materialize, close, snapshotPath}.
 */
function openDetachedSplitSnapshotDatabase({
  dbPath,
  tableName,
  activeSnapshotPaths = new Set(),
}) {
  cleanupStaleSnapshotFiles(dbPath, activeSnapshotPaths);
  const {sourceReadDb, tableSql} = openPinnedSourceReadDb(dbPath, tableName);
  let activeSourceReadDb = sourceReadDb;
  let materializedDb = null;
  let snapshotPath = null;
  let closed = false;

  const closeSourceReadDb = () => {
    if (!activeSourceReadDb) return;
    const db = activeSourceReadDb;
    activeSourceReadDb = null;
    closeDatabaseQuietly(db);
  };

  const cleanupMaterialized = () => {
    if (materializedDb) {
      const db = materializedDb;
      materializedDb = null;
      closeDatabaseQuietly(db);
    }
    if (snapshotPath) {
      const target = snapshotPath;
      snapshotPath = null;
      activeSnapshotPaths.delete(target);
      unlinkSnapshotArtifacts(target);
    }
  };

  return {
    get snapshotPath() {
      return snapshotPath;
    },
    prepare(...args) {
      const targetDb = materializedDb || activeSourceReadDb;
      if (!targetDb) {
        throw new Error(SNAPSHOT_CLOSED_ERROR);
      }
      return targetDb.prepare(...args);
    },
    async materialize({assertStillActive = null, yieldTurn = null} = {}) {
      if (closed || materializedDb || !activeSourceReadDb) {
        return;
      }
      snapshotPath =
        `${dbPath}${SNAPSHOT_FILE_MARKER}${randomUUID()}${SNAPSHOT_FILE_SUFFIX}`;
      activeSnapshotPaths.add(snapshotPath);
      let tempDb = null;
      try {
        tempDb = new Database(snapshotPath);
        tempDb.exec(TEMP_DB_PRAGMAS_SQL);
        await copyPinnedTableToDetachedDb({
          sourceReadDb: activeSourceReadDb,
          tempDb,
          tableName,
          tableSql,
          assertStillActive,
          yieldTurn,
          isClosed: () => closed,
        });
        if (closed) {
          closeDatabaseQuietly(tempDb);
          cleanupMaterialized();
          return;
        }
        materializedDb = tempDb;
        tempDb = null;
      } catch (error) {
        closeDatabaseQuietly(tempDb);
        cleanupMaterialized();
        throw error;
      } finally {
        // Release the live source WAL read-mark unconditionally before any
        // child/target backfill RPC starts.
        closeSourceReadDb();
      }
    },
    close() {
      closed = true;
      closeSourceReadDb();
      cleanupMaterialized();
    },
  };
}

export {openDetachedSplitSnapshotDatabase};
