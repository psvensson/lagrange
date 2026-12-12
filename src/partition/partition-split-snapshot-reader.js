import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import Database from 'better-sqlite3';
import {yieldTimeSourceTurn} from '../time/time-source.js';
import {
  PARTITION_BOUNDARY_KEY_TYPE,
  decodePartitionBoundaryValue,
  resolveDeclaredPrimaryKeyColumns,
} from './partition-boundary-representation.js';

const SNAPSHOT_FILE_MARKER = '.split-snapshot-';
const SNAPSHOT_FILE_SUFFIX = '.db';
const SQLITE_SIDE_SUFFIXES = Object.freeze(['', '-wal', '-shm', '-journal']);
const SNAPSHOT_ARTIFACT_SUFFIXES = Object.freeze(
  SQLITE_SIDE_SUFFIXES.map((suffix) => `${SNAPSHOT_FILE_SUFFIX}${suffix}`),
);
const MATERIALIZE_CHUNK_MAX_ROWS = 512;
const MATERIALIZE_CHUNK_MAX_BYTES = 256 * 1024;
const MATERIALIZE_CHUNK_MAX_ELAPSED_MS = 8;
const SCALAR_CELL_ESTIMATE_BYTES = 16;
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
const SQL_OR_SEPARATOR = ' OR ';
const SQL_AND_SEPARATOR = ' AND ';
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

async function unlinkSnapshotArtifactsAsync(snapshotPath) {
  if (!snapshotPath) return;
  await Promise.all(
    SQLITE_SIDE_SUFFIXES.map((suffix) =>
      fs.promises.rm(`${snapshotPath}${suffix}`, {force: true}),
    ),
  );
}

function estimateRawRowBytes(rawRow) {
  let bytes = 0;
  for (let index = 0; index < rawRow.length; index += 1) {
    const value = rawRow[index];
    if (typeof value === 'string') {
      bytes += value.length;
    } else if (ArrayBuffer.isView(value)) {
      bytes += value.byteLength;
    } else {
      bytes += SCALAR_CELL_ESTIMATE_BYTES;
    }
  }
  return bytes;
}

function* chainStatementIterators(entries) {
  for (const {statement, params} of entries) {
    const iterator = statement.iterate(...params);
    try {
      for (const row of iterator) {
        yield row;
      }
    } finally {
      iterator.return?.();
    }
  }
}

function buildSingleColumnSplitRangeQueries(quotedTable, pkCol, splitKey) {
  const quotedPk = quoteSqliteIdentifier(pkCol);
  return {
    left: [{
      sql: `SELECT * FROM ${quotedTable} WHERE ${quotedPk} < ? ORDER BY ${quotedPk}`,
      params: [splitKey],
    }],
    right: [
      {sql: `SELECT * FROM ${quotedTable} WHERE ${quotedPk} IS NULL`, params: []},
      {
        sql: `SELECT * FROM ${quotedTable} WHERE ${quotedPk} >= ? ORDER BY ${quotedPk}`,
        params: [splitKey],
      },
    ],
  };
}

function buildCompositeSplitRangeQueries(quotedTable, pkCols, splitKey) {
  const decodedTuple = decodePartitionBoundaryValue(
    splitKey, PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
  );
  if (!Array.isArray(decodedTuple) ||
      decodedTuple.length === 0 ||
      decodedTuple.length > pkCols.length) {
    return null;
  }
  const quotedCols = pkCols.map(quoteSqliteIdentifier);
  const colList = quotedCols.join(SQL_LIST_SEPARATOR);
  const boundCols = quotedCols.slice(0, decodedTuple.length);
  const lhs = boundCols.length === 1 ?
    boundCols[0] :
    `(${boundCols.join(SQL_LIST_SEPARATOR)})`;
  const rhs = boundCols.length === 1 ?
    SQL_PLACEHOLDER :
    `(${boundCols.map(() => SQL_PLACEHOLDER).join(SQL_LIST_SEPARATOR)})`;
  const anyNullClause = quotedCols.map((col) => `${col} IS NULL`).join(SQL_OR_SEPARATOR);
  const allNonNullClause = quotedCols.map((col) => `${col} IS NOT NULL`).join(SQL_AND_SEPARATOR);
  return {
    left: [{
      sql: `SELECT * FROM ${quotedTable} WHERE ${allNonNullClause} AND ${lhs} < ${rhs}` +
        ` ORDER BY ${colList}`,
      params: decodedTuple,
    }],
    right: [
      {sql: `SELECT * FROM ${quotedTable} WHERE ${anyNullClause}`, params: []},
      {
        sql: `SELECT * FROM ${quotedTable} WHERE ${allNonNullClause} AND ${lhs} >= ${rhs}` +
          ` ORDER BY ${colList}`,
        params: decodedTuple,
      },
    ],
  };
}

/**
 * Create disjoint, exhaustive range-scoped row iterators for the left
 * (`pk < splitKey`) and right (`pk >= splitKey OR pk IS NULL`) halves of a
 * split snapshot table so both child partitions can backfill concurrently.
 * @param {Object} db - Open better-sqlite3 database.
 * @param {string} tableName - Logical table name.
 * @param {Object} options - `{primaryKeyColumn, splitKey}`.
 * @return {{left: Generator, right: Generator}|null} Range iterators or null.
 */
function createSplitSnapshotRangeIterators(db, tableName, {primaryKeyColumn, splitKey} = {}) {
  if (!db || !tableName || splitKey === undefined || splitKey === null) {
    return null;
  }
  const pkCols = resolveDeclaredPrimaryKeyColumns({primaryKey: primaryKeyColumn});
  if (pkCols.length === 0) {
    return null;
  }
  const quotedTable = quoteSqliteIdentifier(tableName);
  const plan = pkCols.length === 1 ?
    buildSingleColumnSplitRangeQueries(quotedTable, pkCols[0], splitKey) :
    buildCompositeSplitRangeQueries(quotedTable, pkCols, splitKey);
  if (!plan) {
    return null;
  }
  const prepareEntries = (specs) =>
    specs.map(({sql, params}) => ({statement: db.prepare(sql), params}));
  return {
    left: chainStatementIterators(prepareEntries(plan.left)),
    right: chainStatementIterators(prepareEntries(plan.right)),
  };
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
  now,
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
    let chunkBytes = 0;
    let turnStartMs = now();
    while (!isClosed()) {
      const next = iterator.next();
      if (next.done) {
        break;
      }
      chunk.push(next.value);
      chunkBytes += estimateRawRowBytes(next.value);
      const shouldFlush =
        chunk.length >= MATERIALIZE_CHUNK_MAX_ROWS ||
        chunkBytes >= MATERIALIZE_CHUNK_MAX_BYTES ||
        (now() - turnStartMs) >= MATERIALIZE_CHUNK_MAX_ELAPSED_MS;
      if (shouldFlush) {
        if (!flushCopyChunk(statements, chunk, assertStillActive, isClosed)) {
          return;
        }
        chunk = [];
        chunkBytes = 0;
        await yieldTurn();
        turnStartMs = now();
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
 * @param {Object} [params.timeSource] - Clock supplied to the source replica.
 * @param {Set<string>} [params.activeSnapshotPaths] - Owner-tracked active snapshot paths.
 * @return {Object} Snapshot reader {prepare, materialize, close, snapshotPath}.
 */
function openDetachedSplitSnapshotDatabase({
  dbPath,
  tableName,
  activeSnapshotPaths = new Set(),
  timeSource = null,
}) {
  cleanupStaleSplitSnapshotFiles(dbPath, activeSnapshotPaths);
  const {sourceReadDb, tableSql} = openPinnedSourceReadDb(dbPath, tableName);
  let activeSourceReadDb = sourceReadDb;
  let activeIterator = null;
  const activeRangeIterators = new Set();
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

  const closeActiveRangeIterators = () => {
    for (const iterator of activeRangeIterators) {
      iterator.return?.();
    }
    activeRangeIterators.clear();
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

  const detachMaterializedTarget = () => {
    if (materializedDb) {
      const db = materializedDb;
      materializedDb = null;
      closeDatabaseQuietly(db);
    }
    if (!snapshotPath) {
      return null;
    }
    const target = snapshotPath;
    snapshotPath = null;
    activeSnapshotPaths.delete(target);
    return target;
  };

  const cleanupMaterialized = () => {
    const target = detachMaterializedTarget();
    if (target) {
      unlinkSnapshotArtifacts(target);
    }
  };

  const cleanupMaterializedAsync = async () => {
    const target = detachMaterializedTarget();
    if (target) {
      await unlinkSnapshotArtifactsAsync(target);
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
    openSplitRangeIterators(options = {}) {
      const targetDb = materializedDb || activeSourceReadDb;
      if (!targetDb) {
        throw new Error(SNAPSHOT_CLOSED_ERROR);
      }
      const pair = createSplitSnapshotRangeIterators(targetDb, tableName, options);
      if (!pair) {
        return null;
      }
      const track = (gen) => {
        activeRangeIterators.add(gen);
        return (function* trackedRangeGenerator() {
          try {
            yield* gen;
          } finally {
            activeRangeIterators.delete(gen);
          }
        })();
      };
      return {left: track(pair.left), right: track(pair.right)};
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
          yieldTurn: yieldTurn ?? (() => yieldTimeSourceTurn(timeSource)),
          now: timeSource ? () => timeSource.now() : () => performance.now(),
          isClosed: () => closed,
          onIteratorOpen: (iterator) => {
            activeIterator = iterator;
          },
          onIteratorClose: closeActiveIterator,
        });
        if (closed) {
          closeTempDb();
          await cleanupMaterializedAsync();
          return;
        }
        materializedDb = activeTempDb;
        activeTempDb = null;
      } catch (error) {
        closeActiveIterator();
        closeTempDb();
        await cleanupMaterializedAsync();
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
      closeActiveRangeIterators();
      closeSourceReadDb();
      closeTempDb();
      cleanupMaterialized();
    },
    async closeAsync() {
      closed = true;
      closeActiveIterator();
      closeActiveRangeIterators();
      closeSourceReadDb();
      closeTempDb();
      await cleanupMaterializedAsync();
    },
  };
}

/**
 * Resolve whether `snapshotDb` can stream disjoint left/right split halves
 * concurrently or must fall back to a single ordered full-table scan.
 * @param {Object} snapshotDb - Detached or mock snapshot database handle.
 * @param {Object} metadata - Split metadata ({primaryKeyColumn, splitKey, targetPartitionIds}).
 * @param {Function} openFullIterator - Producer for the single-stream iterator.
 * @return {{ranges: Array, concurrent: boolean}} Stream plan.
 */
function resolveSplitSnapshotStreamPlan(snapshotDb, metadata, openFullIterator) {
  const canStreamConcurrentRanges =
    metadata?.splitKey !== undefined &&
    metadata?.splitKey !== null &&
    Array.isArray(metadata?.targetPartitionIds) &&
    metadata.targetPartitionIds.length === 2;
  const rangePair = canStreamConcurrentRanges ?
    snapshotDb?.openSplitRangeIterators?.({
      primaryKeyColumn: metadata.primaryKeyColumn,
      splitKey: metadata.splitKey,
    }) ?? null :
    null;
  if (rangePair) {
    return {ranges: [rangePair.left, rangePair.right], concurrent: true};
  }
  return {ranges: [openFullIterator()], concurrent: false};
}

function openInMemorySplitSnapshotDatabase(db, tableName) {
  return {
    prepare: (...args) => db.prepare(...args),
    openSplitRangeIterators: (rangeOptions) =>
      createSplitSnapshotRangeIterators(db, tableName, rangeOptions),
    close() {},
    async closeAsync() {},
  };
}

async function closeSplitSnapshotDatabaseAsync(snapshot) {
  if (snapshot?.closeAsync) {
    await snapshot.closeAsync();
    return;
  }
  snapshot?.close?.();
}

export {
  cleanupStaleSplitSnapshotFiles,
  closeSplitSnapshotDatabaseAsync,
  listSplitSnapshotArtifactPaths,
  openDetachedSplitSnapshotDatabase,
  openInMemorySplitSnapshotDatabase,
  resolveSplitSnapshotStreamPlan,
};
