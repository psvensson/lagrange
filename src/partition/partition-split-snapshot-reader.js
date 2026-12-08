import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const SNAPSHOT_FILE_MARKER = '.split-snapshot-';
const SNAPSHOT_FILE_SUFFIX = '.db';
const SQLITE_SIDE_SUFFIXES = Object.freeze(['', '-wal', '-shm', '-journal']);
const SNAPSHOT_ARTIFACT_SUFFIXES = Object.freeze(
  SQLITE_SIDE_SUFFIXES.map((suffix) => `${SNAPSHOT_FILE_SUFFIX}${suffix}`),
);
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
const SNAPSHOT_CLOSED_ERROR = 'Split snapshot database is closed';
const ESCAPED_DOUBLE_QUOTE = '""';
const MEMORY_DB_PATH = ':memory:';
const ERRNO_ENOENT = 'ENOENT';

function quoteSqliteIdentifier(identifier) {
  return `"${String(identifier).replace(/"/gu, ESCAPED_DOUBLE_QUOTE)}"`;
}

function isSplitSnapshotArtifactEntry(entry, prefix) {
  if (!entry.startsWith(prefix)) {
    return false;
  }
  return SNAPSHOT_ARTIFACT_SUFFIXES.some((suffix) => entry.endsWith(suffix));
}

function baseSnapshotPathOf(artifactPath) {
  for (const suffix of SQLITE_SIDE_SUFFIXES) {
    if (suffix && artifactPath.endsWith(`${SNAPSHOT_FILE_SUFFIX}${suffix}`)) {
      return artifactPath.slice(0, -suffix.length);
    }
  }
  return artifactPath;
}

/**
 * List any orphaned or active detached split-snapshot files (including SQLite
 * `-wal`, `-shm`, and `-journal` sidecars) belonging to `dbPath`.
 * @param {Object} fsImpl - Filesystem implementation (`existsSync`, `readdirSync`).
 * @param {string} dbPath - Replica SQLite database path.
 * @return {string[]} Sorted list of matching split-snapshot artifact paths.
 */
function listSplitSnapshotArtifactPaths(fsImpl, dbPath) {
  if (!dbPath || dbPath === MEMORY_DB_PATH) {
    return [];
  }
  const dir = path.dirname(dbPath);
  if (!fsImpl.existsSync(dir)) {
    return [];
  }
  const prefix = `${path.basename(dbPath)}${SNAPSHOT_FILE_MARKER}`;
  let entries;
  try {
    entries = fsImpl.readdirSync(dir);
  } catch (error) {
    if (error?.code === ERRNO_ENOENT) {
      return [];
    }
    throw error;
  }
  const matches = [];
  for (const entry of entries) {
    if (isSplitSnapshotArtifactEntry(entry, prefix)) {
      matches.push(path.join(dir, entry));
    }
  }
  matches.sort();
  return matches;
}

function unlinkSnapshotArtifacts(snapshotPath) {
  if (!snapshotPath) return;
  for (const suffix of SQLITE_SIDE_SUFFIXES) {
    fs.rmSync(`${snapshotPath}${suffix}`, {force: true});
  }
}

/**
 * Remove stale detached split-snapshot files (and SQLite sidecars) for `dbPath`,
 * skipping any snapshot currently tracked in `activeSnapshotPaths`.
 * @param {string} dbPath - Replica SQLite database path.
 * @param {Set<string>} [activeSnapshotPaths] - Currently active snapshot base paths.
 */
function cleanupStaleSplitSnapshotFiles(dbPath, activeSnapshotPaths = null) {
  const artifacts = listSplitSnapshotArtifactPaths(fs, dbPath);
  for (const artifactPath of artifacts) {
    if (activeSnapshotPaths?.has(baseSnapshotPathOf(artifactPath))) {
      continue;
    }
    fs.rmSync(artifactPath, {force: true});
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

function buildCopyStatements(sourceReadDb, tempDb, tableName) {
  const quotedTable = quoteSqliteIdentifier(tableName);
  const columns = sourceReadDb.prepare(`PRAGMA table_info(${quotedTable})`)
    .all()
    .map((column) => column.name);
  if (columns.length === 0) {
    return {hasColumns: false, selectSql: '', insertChunk: null};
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
  return {hasColumns: true, selectSql, insertChunk};
}

function flushCopyChunk(statements, chunk, assertStillActive, isClosed) {
  assertStillActive?.();
  if (isClosed()) {
    return false;
  }
  statements.insertChunk(chunk);
  return true;
}

async function copyPinnedTableToDetachedDb({
  sourceReadDb,
  tempDb,
  tableName,
  tableSql,
  assertStillActive,
  yieldTurn,
  isClosed,
  onIteratorOpen,
  onIteratorClose,
}) {
  if (!tableSql) {
    return;
  }
  tempDb.exec(tableSql);
  const statements = buildCopyStatements(sourceReadDb, tempDb, tableName);
  if (!statements.hasColumns) {
    return;
  }
  const iterator = sourceReadDb
    .prepare(statements.selectSql)
    .raw(true)
    .safeIntegers(true)
    .iterate();
  onIteratorOpen(iterator);
  try {
    let chunk = [];
    while (!isClosed()) {
      const next = iterator.next();
      if (next.done) {
        break;
      }
      chunk.push(next.value);
      if (chunk.length >= MATERIALIZE_CHUNK_ROWS) {
        if (!flushCopyChunk(statements, chunk, assertStillActive, isClosed)) {
          return;
        }
        chunk = [];
        await yieldTurn?.();
      }
    }
    if (chunk.length > 0 && !isClosed()) {
      flushCopyChunk(statements, chunk, assertStillActive, isClosed);
    }
  } finally {
    onIteratorClose();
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
 * @param {Set<string>} [params.activeSnapshotPaths] - Owner-tracked active snapshot paths.
 * @return {Object} Snapshot reader {prepare, materialize, close, snapshotPath}.
 */
function openDetachedSplitSnapshotDatabase({
  dbPath,
  tableName,
  activeSnapshotPaths = new Set(),
}) {
  cleanupStaleSplitSnapshotFiles(dbPath, activeSnapshotPaths);
  const {sourceReadDb, tableSql} = openPinnedSourceReadDb(dbPath, tableName);
  let activeSourceReadDb = sourceReadDb;
  let activeIterator = null;
  let activeTempDb = null;
  let materializedDb = null;
  let snapshotPath = null;
  let closed = false;

  const closeActiveIterator = () => {
    if (!activeIterator) return;
    const iterator = activeIterator;
    activeIterator = null;
    iterator.return?.();
  };

  const closeSourceReadDb = () => {
    if (!activeSourceReadDb) return;
    const db = activeSourceReadDb;
    activeSourceReadDb = null;
    closeDatabaseQuietly(db);
  };

  const closeTempDb = () => {
    if (!activeTempDb) return;
    const db = activeTempDb;
    activeTempDb = null;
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
      try {
        activeTempDb = new Database(snapshotPath);
        activeTempDb.exec(TEMP_DB_PRAGMAS_SQL);
        await copyPinnedTableToDetachedDb({
          sourceReadDb: activeSourceReadDb,
          tempDb: activeTempDb,
          tableName,
          tableSql,
          assertStillActive,
          yieldTurn,
          isClosed: () => closed,
          onIteratorOpen: (iterator) => {
            activeIterator = iterator;
          },
          onIteratorClose: closeActiveIterator,
        });
        if (closed) {
          closeTempDb();
          cleanupMaterialized();
          return;
        }
        materializedDb = activeTempDb;
        activeTempDb = null;
      } catch (error) {
        closeActiveIterator();
        closeTempDb();
        cleanupMaterialized();
        throw error;
      } finally {
        // Release the live source WAL read-mark unconditionally before any
        // child/target backfill RPC starts.
        closeActiveIterator();
        closeSourceReadDb();
      }
    },
    close() {
      closed = true;
      closeActiveIterator();
      closeSourceReadDb();
      closeTempDb();
      cleanupMaterialized();
    },
  };
}

export {
  cleanupStaleSplitSnapshotFiles,
  listSplitSnapshotArtifactPaths,
  openDetachedSplitSnapshotDatabase,
};
