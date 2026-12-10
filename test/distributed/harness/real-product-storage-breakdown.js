/**
 * Pre-teardown physical-vs-logical storage breakdown collector for running
 * Lagrange benchmark containers. Runs a single bounded read-only Node probe
 * inside each `lagrange-node` container (opening SQLite files strictly
 * `{readonly: true}` with `PRAGMA query_only = ON`, never mutating WAL or DB
 * state), writes the full per-node breakdown artifact to
 * `${evidenceDir}/${runId}/storage-breakdown.json`, and returns a compact
 * summary for `record.diagnostics.storageBreakdown`.
 *
 * Diagnostic failures never block or abort teardown: every unreachable
 * container or failed probe is recorded explicitly as
 * `{status: 'unavailable', reason}`.
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  DateConstructor, arrayFilter, arrayJoin, arrayMap, arrayPush, dateToISOString, jsonParse,
  jsonStringify, numberIsFinite, objectFreeze, objectKeys, stringEndsWith, stringSplit,
  stringStartsWith, stringTrim,
} from './real-product-captured-intrinsics.js';
import {errorText, settleConcurrentBatch, shellWord} from './real-product-remote-shell.js';

const STORAGE_BREAKDOWN_STATUS = objectFreeze({
  COLLECTED: 'collected',
  UNAVAILABLE: 'unavailable',
});
const STORAGE_BREAKDOWN_FILENAME = 'storage-breakdown.json';
const STORAGE_BREAKDOWN_TIMEOUT_MS = 30_000;
const LAGRANGE_CONTAINER_NODE_BIN = '/nodejs/bin/node';
const LAGRANGE_DATA_DIR_DEFAULT = '/data';
const LAGRANGE_NODE_ROLE = 'lagrange-node';
const PROBE_DIR_ENV_VAR = 'LAGRANGE_STORAGE_BREAKDOWN_DIR';
const SHA256_ALGORITHM = 'sha256';
const HEX_ENCODING = 'hex';
const RATIO_PRECISION_LOGICAL_TO_PHYSICAL = 6;
const RATIO_PRECISION_PHYSICAL_TO_LOGICAL = 4;
const REASON_NO_LAGRANGE_CONTAINERS = 'no_lagrange_containers_in_deployment';
const REASON_ALL_NODES_UNAVAILABLE = 'all_lagrange_node_storage_probes_unavailable';
const REASON_ARTIFACT_WRITE_PREFIX = 'storage_breakdown_artifact_write_failed: ';
const REASON_COLLECTOR_FAILED_PREFIX = 'storage_breakdown_collector_failed: ';
const REASON_EMPTY_OUTPUT = 'storage_breakdown_probe_empty_output';
const REASON_INVALID_JSON_PREFIX = 'storage_breakdown_probe_invalid_json: ';
const REASON_MALFORMED_PAYLOAD = 'storage_breakdown_probe_malformed_payload';
const REASON_PROBE_FAILED_PREFIX = 'storage_breakdown_probe_failed: ';
const MAX_IN_MEMORY_CLOSED_DB_BYTES = 128 * 1024 * 1024;
const REQUIRED_PHYSICAL_FIELDS = objectFreeze([
  'totalBytes', 'replicaDbBytes', 'walBytes', 'shmBytes',
  'checkpointPayloadBytes', 'checkpointGenerationCount',
  'checkpointStagingBytes', 'otherBytes',
]);
const REQUIRED_SQLITE_BASE_FIELDS = objectFreeze([
  'sqliteAllocatedBytes', 'sqliteFreelistBytes', 'raftLogRowCount', 'raftLogBytes',
]);
const REQUIRED_SQLITE_DBSTAT_FIELDS = objectFreeze([
  'userTablesBytes', 'raftLogPagesBytes', 'internalMetaBytes',
]);
const REQUIRED_PARTITION_FIELDS = objectFreeze([
  'totalDirs', 'systemDirs', 'userDirs',
  'totalReplicaDbs', 'systemReplicaDbs', 'userReplicaDbs',
]);

const PROBE_CONFIG = objectFreeze({
  STATUS_COLLECTED: STORAGE_BREAKDOWN_STATUS.COLLECTED,
  STATUS_UNAVAILABLE: STORAGE_BREAKDOWN_STATUS.UNAVAILABLE,
  CATEGORY_REPLICA_DB: 'replicaDb', CATEGORY_WAL: 'wal', CATEGORY_SHM: 'shm',
  CATEGORY_CHECKPOINT_PAYLOAD: 'checkpointPayload',
  CATEGORY_CHECKPOINT_STAGING: 'checkpointStaging', CATEGORY_OTHER: 'other',
  CHECKPOINTS_DIRNAME: 'checkpoints', PARTITIONS_DIRNAME: 'partitions',
  PAYLOAD_DB_FILENAME: 'payload.db', STAGING_PREFIX: '.staging-',
  TRANSFER_DIRNAME: 'transfer', INSTALL_DIRNAME: 'install',
  USER_PARTITION_PREFIX: 'tbl-', DB_SUFFIX: '.db', WAL_SUFFIX: '-wal', SHM_SUFFIX: '-shm',
  RAFT_LOG_TABLE: '_raft_rs_log', INTERNAL_TABLE_PREFIX: '_', SQLITE_TABLE_PREFIX: 'sqlite_',
  PRAGMA_QUERY_ONLY: 'query_only = ON', PRAGMA_BUSY_TIMEOUT: 'busy_timeout = 2000',
  PRAGMA_PAGE_SIZE: 'page_size', PRAGMA_PAGE_COUNT: 'page_count',
  PRAGMA_FREELIST_COUNT: 'freelist_count',
  SQL_RAFT_LOG_EXISTS:
    'SELECT 1 AS present FROM sqlite_master WHERE type = \'table\' AND name = \'_raft_rs_log\'',
  SQL_RAFT_LOG_STATS:
    'SELECT COUNT(*) AS row_count, COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) AS data_bytes ' +
    'FROM _raft_rs_log',
  SQL_INDEX_OWNERS: 'SELECT name, tbl_name FROM sqlite_master WHERE type = \'index\'',
  SQL_DBSTAT_AGG: 'SELECT name, SUM(pgsize) AS bytes FROM dbstat(\'main\', 1) GROUP BY name',
  TOP_FILES_LIMIT: 15, PARTITION_REPLICA_SEGMENT_DEPTH: 3, PATH_SEP_POSIX: '/',
  ERR_NO_ENTRY: 'ENOENT', ERR_MISSING_DIR_PREFIX: 'data_dir_unavailable: ',
  LATIN1_ENCODING: 'latin1', SQLITE_MAGIC: 'SQLite format 3\u0000',
  SQLITE_HEADER_MIN_BYTES: 100, SQLITE_HEADER_WRITE_VERSION_OFFSET: 18,
  SQLITE_HEADER_READ_VERSION_OFFSET: 19, SQLITE_WAL_VERSION: 2, SQLITE_ROLLBACK_VERSION: 1,
  MAX_IN_MEMORY_CLOSED_DB_BYTES,
  REASON_EMPTY_SQLITE_FILE: 'empty_sqlite_file',
  REASON_WAL_WITHOUT_SHM_SKIP: 'wal_without_shm_readonly_skip',
  REASON_CLOSED_DB_MEMORY_BOUND: 'closed_db_exceeds_readonly_memory_bound',
});

// Shared intrinsic captures for the serialized container probe functions so
// both in-process execution and distroless container execution avoid direct
// ambient prototype method calls.
const probeArrayJoin = arrayJoin;
const probeArrayPush = arrayPush;
const probeArraySlice = Function.call.bind(Array.prototype.slice);
const probeArraySort = Function.call.bind(Array.prototype.sort);
const probeBufferToString = Function.call.bind(Buffer.prototype.toString);
const probeStringEndsWith = stringEndsWith;
const probeStringSplit = stringSplit;
const probeStringStartsWith = stringStartsWith;

// --- Self-contained read-only probe functions (serialized into docker exec) ---

function isCheckpointStagingSegment(segment, cfg) {
  return probeStringStartsWith(segment, cfg.STAGING_PREFIX) ||
    segment === cfg.TRANSFER_DIRNAME ||
    segment === cfg.INSTALL_DIRNAME;
}

function findCheckpointSegmentIndex(segments, cfg) {
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i] === cfg.CHECKPOINTS_DIRNAME) return i;
  }
  return -1;
}

function hasCheckpointStagingAfter(segments, checkpointIdx, cfg) {
  for (let i = checkpointIdx + 1; i < segments.length; i += 1) {
    if (isCheckpointStagingSegment(segments[i], cfg)) return true;
  }
  return false;
}

function classificationOf(category, extra = {}) {
  return {
    category,
    isReplicaDb: false,
    isCheckpointPayload: false,
    partitionId: null,
    isUserPartition: false,
    ...extra,
  };
}

function classifyCheckpointPath(segments, fileName, checkpointIdx, cfg) {
  if (hasCheckpointStagingAfter(segments, checkpointIdx, cfg)) {
    return classificationOf(cfg.CATEGORY_CHECKPOINT_STAGING);
  }
  const isPayload = fileName === cfg.PAYLOAD_DB_FILENAME;
  return classificationOf(
    isPayload ? cfg.CATEGORY_CHECKPOINT_PAYLOAD : cfg.CATEGORY_OTHER,
    {isCheckpointPayload: isPayload},
  );
}

function classifyDataFilePath(segments, fileName, cfg) {
  const checkpointIdx = findCheckpointSegmentIndex(segments, cfg);
  if (checkpointIdx >= 0) {
    return classifyCheckpointPath(segments, fileName, checkpointIdx, cfg);
  }
  if (probeStringEndsWith(fileName, cfg.WAL_SUFFIX)) return classificationOf(cfg.CATEGORY_WAL);
  if (probeStringEndsWith(fileName, cfg.SHM_SUFFIX)) return classificationOf(cfg.CATEGORY_SHM);
  if (probeStringEndsWith(fileName, cfg.DB_SUFFIX)) {
    const isPartitionReplica = segments.length === cfg.PARTITION_REPLICA_SEGMENT_DEPTH &&
      segments[0] === cfg.PARTITIONS_DIRNAME;
    const partitionId = isPartitionReplica ? segments[1] : null;
    return classificationOf(cfg.CATEGORY_REPLICA_DB, {
      isReplicaDb: true,
      partitionId,
      isUserPartition: partitionId !== null &&
        probeStringStartsWith(partitionId, cfg.USER_PARTITION_PREFIX),
    });
  }
  return classificationOf(cfg.CATEGORY_OTHER);
}

function walkLagrangeDataFiles(fsMod, pathMod, currentDir, relSegments, entries, walkState, cfg) {
  let dirEntries;
  try {
    dirEntries = fsMod.readdirSync(currentDir, {withFileTypes: true});
  } catch (error) {
    if (error?.code === cfg.ERR_NO_ENTRY) {
      walkState.vanishedCount += 1;
      return;
    }
    throw error;
  }
  for (let i = 0; i < dirEntries.length; i += 1) {
    const dirent = dirEntries[i];
    const nextSegments = [...relSegments, dirent.name];
    const nextAbs = pathMod.join(currentDir, dirent.name);
    if (dirent.isDirectory()) {
      walkLagrangeDataFiles(fsMod, pathMod, nextAbs, nextSegments, entries, walkState, cfg);
    } else if (dirent.isFile()) {
      let stat;
      try {
        stat = fsMod.lstatSync(nextAbs);
      } catch (error) {
        if (error?.code === cfg.ERR_NO_ENTRY) {
          walkState.vanishedCount += 1;
          continue;
        }
        throw error;
      }
      probeArrayPush(entries, {
        absPath: nextAbs,
        relPath: probeArrayJoin(nextSegments, cfg.PATH_SEP_POSIX),
        segments: nextSegments,
        fileName: dirent.name,
        bytes: stat.size,
      });
    }
  }
}

function readSqliteRaftLogStats(db, cfg) {
  const present = db.prepare(cfg.SQL_RAFT_LOG_EXISTS).get();
  if (!present) return {raftLogRowCount: 0, raftLogBytes: 0};
  const row = db.prepare(cfg.SQL_RAFT_LOG_STATS).get();
  return {
    raftLogRowCount: Number(row?.row_count ?? 0),
    raftLogBytes: Number(row?.data_bytes ?? 0),
  };
}

function readSqliteDbstatBreakdown(db, cfg) {
  try {
    const indexOwners = new Map();
    const indexRows = db.prepare(cfg.SQL_INDEX_OWNERS).all();
    for (let i = 0; i < indexRows.length; i += 1) {
      indexOwners.set(indexRows[i].name, indexRows[i].tbl_name);
    }
    const statRows = db.prepare(cfg.SQL_DBSTAT_AGG).all();
    let userTablesBytes = 0;
    let raftLogPagesBytes = 0;
    let internalMetaBytes = 0;
    for (let i = 0; i < statRows.length; i += 1) {
      const name = String(statRows[i].name ?? '');
      const bytes = Number(statRows[i].bytes ?? 0);
      const ownerTable = indexOwners.get(name) ?? name;
      if (ownerTable === cfg.RAFT_LOG_TABLE) {
        raftLogPagesBytes += bytes;
      } else if (probeStringStartsWith(ownerTable, cfg.INTERNAL_TABLE_PREFIX) ||
          probeStringStartsWith(ownerTable, cfg.SQLITE_TABLE_PREFIX)) {
        internalMetaBytes += bytes;
      } else {
        userTablesBytes += bytes;
      }
    }
    return {dbstatAvailable: true, userTablesBytes, raftLogPagesBytes, internalMetaBytes};
  } catch (error) {
    return {
      dbstatAvailable: false, dbstatError: String(error?.message || error),
      userTablesBytes: null, raftLogPagesBytes: null, internalMetaBytes: null,
    };
  }
}

function hasSqliteMagicHeader(buf, cfg) {
  if (!buf || buf.length < cfg.SQLITE_HEADER_MIN_BYTES) return false;
  return probeBufferToString(buf, cfg.LATIN1_ENCODING, 0, cfg.SQLITE_MAGIC.length) ===
    cfg.SQLITE_MAGIC;
}

function normalizeClosedWalBufferHeader(buf, cfg) {
  if (!hasSqliteMagicHeader(buf, cfg)) return;
  const writeIdx = cfg.SQLITE_HEADER_WRITE_VERSION_OFFSET;
  const readIdx = cfg.SQLITE_HEADER_READ_VERSION_OFFSET;
  if (buf[writeIdx] === cfg.SQLITE_WAL_VERSION && buf[readIdx] === cfg.SQLITE_WAL_VERSION) {
    buf[writeIdx] = cfg.SQLITE_ROLLBACK_VERSION;
    buf[readIdx] = cfg.SQLITE_ROLLBACK_VERSION;
  }
}

function openReplicaSqliteReadOnly(fsMod, DatabaseCtor, file, cfg) {
  const shmExists = fsMod.existsSync(`${file.absPath}${cfg.SHM_SUFFIX}`);
  if (shmExists) {
    return {
      db: new DatabaseCtor(file.absPath, {readonly: true, fileMustExist: true}),
      reason: null,
    };
  }
  if (fsMod.existsSync(`${file.absPath}${cfg.WAL_SUFFIX}`)) {
    return {db: null, reason: cfg.REASON_WAL_WITHOUT_SHM_SKIP};
  }
  if (file.bytes === 0) return {db: null, reason: cfg.REASON_EMPTY_SQLITE_FILE};
  if (file.bytes > cfg.MAX_IN_MEMORY_CLOSED_DB_BYTES) {
    return {db: null, reason: cfg.REASON_CLOSED_DB_MEMORY_BOUND};
  }
  const buf = fsMod.readFileSync(file.absPath);
  normalizeClosedWalBufferHeader(buf, cfg);
  return {db: new DatabaseCtor(buf), reason: null};
}

function inspectReplicaSqliteFile(fsMod, DatabaseCtor, file, cfg) {
  let db = null;
  try {
    const opened = openReplicaSqliteReadOnly(fsMod, DatabaseCtor, file, cfg);
    if (!opened.db) {
      return {
        path: file.relPath, status: cfg.STATUS_UNAVAILABLE,
        physicalBytes: file.bytes, reason: opened.reason,
      };
    }
    db = opened.db;
    db.pragma(cfg.PRAGMA_QUERY_ONLY);
    db.pragma(cfg.PRAGMA_BUSY_TIMEOUT);
    const pageSize = Number(db.pragma(cfg.PRAGMA_PAGE_SIZE, {simple: true}) ?? 0);
    const pageCount = Number(db.pragma(cfg.PRAGMA_PAGE_COUNT, {simple: true}) ?? 0);
    const freelistCount = Number(db.pragma(cfg.PRAGMA_FREELIST_COUNT, {simple: true}) ?? 0);
    const raftLog = readSqliteRaftLogStats(db, cfg);
    const dbstat = readSqliteDbstatBreakdown(db, cfg);
    return {
      path: file.relPath, status: cfg.STATUS_COLLECTED, physicalBytes: file.bytes,
      pageSize, pageCount, freelistCount,
      sqliteAllocatedBytes: pageCount * pageSize,
      sqliteFreelistBytes: freelistCount * pageSize,
      raftLogRowCount: raftLog.raftLogRowCount, raftLogBytes: raftLog.raftLogBytes,
      ...dbstat,
    };
  } catch (error) {
    return {
      path: file.relPath, status: cfg.STATUS_UNAVAILABLE,
      physicalBytes: file.bytes, reason: String(error?.message || error),
    };
  } finally {
    if (db) db.close();
  }
}

function addPhysicalCategoryBytes(physical, classified, bytes, cfg) {
  physical.totalBytes += bytes;
  physical.fileCount += 1;
  if (classified.category === cfg.CATEGORY_REPLICA_DB) physical.replicaDbBytes += bytes;
  else if (classified.category === cfg.CATEGORY_WAL) physical.walBytes += bytes;
  else if (classified.category === cfg.CATEGORY_SHM) physical.shmBytes += bytes;
  else if (classified.category === cfg.CATEGORY_CHECKPOINT_PAYLOAD) {
    physical.checkpointPayloadBytes += bytes;
    if (classified.isCheckpointPayload) physical.checkpointGenerationCount += 1;
  } else if (classified.category === cfg.CATEGORY_CHECKPOINT_STAGING) {
    physical.checkpointStagingBytes += bytes;
  } else {
    physical.otherBytes += bytes;
  }
}

function accumulateSqliteSummary(sqlite, entry, cfg) {
  if (entry.status !== cfg.STATUS_COLLECTED) {
    sqlite.unreadableDbCount += 1;
    return;
  }
  sqlite.dbCount += 1;
  sqlite.sqliteAllocatedBytes += entry.sqliteAllocatedBytes;
  sqlite.sqliteFreelistBytes += entry.sqliteFreelistBytes;
  sqlite.raftLogRowCount += entry.raftLogRowCount;
  sqlite.raftLogBytes += entry.raftLogBytes;
  if (entry.dbstatAvailable === true && sqlite.dbstatAvailable !== false) {
    sqlite.userTablesBytes += entry.userTablesBytes;
    sqlite.raftLogPagesBytes += entry.raftLogPagesBytes;
    sqlite.internalMetaBytes += entry.internalMetaBytes;
  } else {
    sqlite.dbstatAvailable = false;
    sqlite.userTablesBytes = null;
    sqlite.raftLogPagesBytes = null;
    sqlite.internalMetaBytes = null;
  }
}

function compareTopFiles(left, right) {
  if (right.bytes !== left.bytes) return right.bytes - left.bytes;
  if (left.path === right.path) return 0;
  return left.path < right.path ? -1 : 1;
}

function inspectLagrangeDataDir(dataDir, {fsMod, pathMod, DatabaseCtor, cfg = PROBE_CONFIG}) {
  if (!dataDir || !fsMod.existsSync(dataDir)) {
    return {
      status: cfg.STATUS_UNAVAILABLE,
      dataDir: dataDir ?? null,
      reason: `${cfg.ERR_MISSING_DIR_PREFIX}${String(dataDir)}`,
    };
  }
  const files = [];
  const walkState = {vanishedCount: 0};
  walkLagrangeDataFiles(fsMod, pathMod, dataDir, [], files, walkState, cfg);
  const physical = {
    totalBytes: 0, replicaDbBytes: 0, walBytes: 0, shmBytes: 0,
    checkpointPayloadBytes: 0, checkpointGenerationCount: 0, checkpointStagingBytes: 0,
    otherBytes: 0, fileCount: 0, vanishedFileCount: walkState.vanishedCount,
  };
  const sqlite = {
    dbCount: 0, unreadableDbCount: 0, sqliteAllocatedBytes: 0, sqliteFreelistBytes: 0,
    raftLogRowCount: 0, raftLogBytes: 0, dbstatAvailable: true,
    userTablesBytes: 0, raftLogPagesBytes: 0, internalMetaBytes: 0,
  };
  const systemDirs = new Set();
  const userDirs = new Set();
  let systemReplicaDbs = 0;
  let userReplicaDbs = 0;
  const rankedFiles = [];
  const databases = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const classified = classifyDataFilePath(file.segments, file.fileName, cfg);
    addPhysicalCategoryBytes(physical, classified, file.bytes, cfg);
    probeArrayPush(rankedFiles, {
      path: file.relPath, bytes: file.bytes, category: classified.category,
    });
    if (classified.partitionId !== null) {
      if (classified.isUserPartition) {
        userDirs.add(classified.partitionId);
        userReplicaDbs += 1;
      } else {
        systemDirs.add(classified.partitionId);
        systemReplicaDbs += 1;
      }
    }
    if (classified.isReplicaDb) {
      const dbEntry = inspectReplicaSqliteFile(fsMod, DatabaseCtor, file, cfg);
      probeArrayPush(databases, dbEntry);
      accumulateSqliteSummary(sqlite, dbEntry, cfg);
    }
  }
  probeArraySort(rankedFiles, compareTopFiles);
  return {
    status: cfg.STATUS_COLLECTED, dataDir, physical, sqlite,
    partitions: {
      totalDirs: systemDirs.size + userDirs.size, systemDirs: systemDirs.size,
      userDirs: userDirs.size, totalReplicaDbs: systemReplicaDbs + userReplicaDbs,
      systemReplicaDbs, userReplicaDbs,
    },
    topFiles: probeArraySlice(rankedFiles, 0, cfg.TOP_FILES_LIMIT),
    databases,
  };
}

// --- Serialized container probe script & controller aggregation ---

const PROBE_SERIALIZED_FUNCTIONS = objectFreeze([
  isCheckpointStagingSegment, findCheckpointSegmentIndex, hasCheckpointStagingAfter,
  classificationOf, classifyCheckpointPath, classifyDataFilePath, walkLagrangeDataFiles,
  readSqliteRaftLogStats, readSqliteDbstatBreakdown, hasSqliteMagicHeader,
  normalizeClosedWalBufferHeader, openReplicaSqliteReadOnly, inspectReplicaSqliteFile,
  addPhysicalCategoryBytes, accumulateSqliteSummary, compareTopFiles, inspectLagrangeDataDir,
]);

function buildContainerProbeScript() {
  const header = [
    'import fs from \'node:fs\';',
    'import path from \'node:path\';',
    'import Database from \'better-sqlite3\';',
    'const probeArrayJoin = Function.call.bind(Array.prototype.join);',
    'const probeArrayPush = Function.call.bind(Array.prototype.push);',
    'const probeArraySlice = Function.call.bind(Array.prototype.slice);',
    'const probeArraySort = Function.call.bind(Array.prototype.sort);',
    'const probeBufferToString = Function.call.bind(Buffer.prototype.toString);',
    'const probeStringEndsWith = Function.call.bind(String.prototype.endsWith);',
    'const probeStringSplit = Function.call.bind(String.prototype.split);',
    'const probeStringStartsWith = Function.call.bind(String.prototype.startsWith);',
    `const PROBE_CONFIG = Object.freeze(${jsonStringify(PROBE_CONFIG)});`,
  ];
  const body = arrayMap(PROBE_SERIALIZED_FUNCTIONS, (fn) => fn.toString());
  const entry = `const dataDir = process.env.${PROBE_DIR_ENV_VAR} || ` +
    `${jsonStringify(LAGRANGE_DATA_DIR_DEFAULT)};\n` +
    'const result = inspectLagrangeDataDir(dataDir, ' +
    '{fsMod: fs, pathMod: path, DatabaseCtor: Database, cfg: PROBE_CONFIG});\n' +
    'process.stdout.write(JSON.stringify(result));';
  return arrayJoin([...header, ...body, entry], '\n');
}

function buildContainerStorageBreakdownCommand({
  containerId,
  dataDir = LAGRANGE_DATA_DIR_DEFAULT,
}) {
  const script = buildContainerProbeScript();
  return `docker exec -e ${shellWord(`${PROBE_DIR_ENV_VAR}=${dataDir}`)} ` +
    `${shellWord(containerId)} ${shellWord(LAGRANGE_CONTAINER_NODE_BIN)} ` +
    `--input-type=module -e ${shellWord(script)}`;
}

function storageProbeCallOpts(opts) {
  return {
    ...(opts || {}),
    signal: null,
    deadlineAtMs: null,
    deadlineMs: null,
    timeoutMs: STORAGE_BREAKDOWN_TIMEOUT_MS,
  };
}

function sumPositiveByteMap(byteMap) {
  if (!byteMap || typeof byteMap !== 'object') return null;
  const keys = objectKeys(byteMap);
  if (keys.length === 0) return null;
  let total = 0;
  let sawNumeric = false;
  for (let i = 0; i < keys.length; i += 1) {
    const value = Number(byteMap[keys[i]]);
    if (!numberIsFinite(value) || value < 0) return null;
    total += value;
    sawNumeric = true;
  }
  return sawNumeric && total > 0 ? total : null;
}

function positiveFiniteBytes(rawValue) {
  if (rawValue === null || rawValue === undefined || typeof rawValue === 'boolean') return null;
  const num = Number(rawValue);
  return numberIsFinite(num) && num > 0 ? num : null;
}

function resolveDatasetLogicalBytes(dataset) {
  if (!dataset || typeof dataset !== 'object') return null;
  if (typeof dataset.tableLogicalBytes === 'number') {
    return positiveFiniteBytes(dataset.tableLogicalBytes);
  }
  return sumPositiveByteMap(dataset.tableLogicalBytes) ??
    sumPositiveByteMap(dataset.verification?.observedTableLogicalBytes) ??
    positiveFiniteBytes(dataset.verification?.totalObservedLogicalBytes) ??
    positiveFiniteBytes(dataset.totalLoadedLogicalBytes);
}

function extractLastJsonLine(rawOutput) {
  const trimmed = stringTrim(String(rawOutput ?? ''));
  if (!trimmed) return null;
  const lines = probeStringSplit(trimmed, '\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = stringTrim(lines[i]);
    if (candidate) return candidate;
  }
  return null;
}

function hasNonNegativeFiniteFields(record, fields) {
  if (!record || typeof record !== 'object') return false;
  for (let i = 0; i < fields.length; i += 1) {
    const value = record[fields[i]];
    if (typeof value !== 'number' || !numberIsFinite(value) || value < 0) return false;
  }
  return true;
}

function isValidNodeProbePayload(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  if (parsed.status !== STORAGE_BREAKDOWN_STATUS.COLLECTED) return false;
  if (!hasNonNegativeFiniteFields(parsed.physical, REQUIRED_PHYSICAL_FIELDS)) return false;
  if (!hasNonNegativeFiniteFields(parsed.sqlite, REQUIRED_SQLITE_BASE_FIELDS)) return false;
  if (typeof parsed.sqlite.dbstatAvailable !== 'boolean') return false;
  if (parsed.sqlite.dbstatAvailable &&
      !hasNonNegativeFiniteFields(parsed.sqlite, REQUIRED_SQLITE_DBSTAT_FIELDS)) {
    return false;
  }
  return hasNonNegativeFiniteFields(parsed.partitions, REQUIRED_PARTITION_FIELDS);
}

async function probeSingleLagrangeContainer({container, sshRun, opts, dataDir}) {
  const {host, containerId, role, name = null} = container;
  const baseMeta = {host, containerId, role, name};
  const command = buildContainerStorageBreakdownCommand({containerId, dataDir});
  let rawOutput;
  try {
    rawOutput = await sshRun(host, opts, command, STORAGE_BREAKDOWN_TIMEOUT_MS);
  } catch (error) {
    return {
      ...baseMeta, status: STORAGE_BREAKDOWN_STATUS.UNAVAILABLE,
      reason: `${REASON_PROBE_FAILED_PREFIX}${errorText(error)}`,
    };
  }
  const jsonText = extractLastJsonLine(rawOutput);
  if (!jsonText) {
    return {...baseMeta, status: STORAGE_BREAKDOWN_STATUS.UNAVAILABLE, reason: REASON_EMPTY_OUTPUT};
  }
  let parsed;
  try {
    parsed = jsonParse(jsonText);
  } catch (error) {
    return {
      ...baseMeta, status: STORAGE_BREAKDOWN_STATUS.UNAVAILABLE,
      reason: `${REASON_INVALID_JSON_PREFIX}${errorText(error)}`,
    };
  }
  if (!parsed || typeof parsed !== 'object' ||
      parsed.status !== STORAGE_BREAKDOWN_STATUS.COLLECTED) {
    return {
      ...baseMeta, status: STORAGE_BREAKDOWN_STATUS.UNAVAILABLE,
      reason: String(parsed?.reason || REASON_EMPTY_OUTPUT),
    };
  }
  if (!isValidNodeProbePayload(parsed)) {
    return {
      ...baseMeta, status: STORAGE_BREAKDOWN_STATUS.UNAVAILABLE, reason: REASON_MALFORMED_PAYLOAD,
    };
  }
  return {...baseMeta, collectedAt: dateToISOString(new DateConstructor()), ...parsed};
}

function createClusterTotals() {
  return {
    totalPhysicalBytes: 0, replicaDbBytes: 0, walBytes: 0, shmBytes: 0,
    checkpointPayloadBytes: 0, checkpointGenerationCount: 0, checkpointStagingBytes: 0,
    otherBytes: 0, sqliteAllocatedBytes: 0, sqliteFreelistBytes: 0,
    raftLogRowCount: 0, raftLogBytes: 0, dbstatAvailable: true,
    userTablesBytes: 0, raftLogPagesBytes: 0, internalMetaBytes: 0,
  };
}

function mergeNodeIntoClusterTotals(totals, node) {
  totals.totalPhysicalBytes += node.physical.totalBytes;
  totals.replicaDbBytes += node.physical.replicaDbBytes;
  totals.walBytes += node.physical.walBytes;
  totals.shmBytes += node.physical.shmBytes;
  totals.checkpointPayloadBytes += node.physical.checkpointPayloadBytes;
  totals.checkpointGenerationCount += node.physical.checkpointGenerationCount;
  totals.checkpointStagingBytes += node.physical.checkpointStagingBytes;
  totals.otherBytes += node.physical.otherBytes;
  totals.sqliteAllocatedBytes += node.sqlite.sqliteAllocatedBytes;
  totals.sqliteFreelistBytes += node.sqlite.sqliteFreelistBytes;
  totals.raftLogRowCount += node.sqlite.raftLogRowCount;
  totals.raftLogBytes += node.sqlite.raftLogBytes;
  if (node.sqlite.dbstatAvailable === true && totals.dbstatAvailable !== false) {
    totals.userTablesBytes += node.sqlite.userTablesBytes;
    totals.raftLogPagesBytes += node.sqlite.raftLogPagesBytes;
    totals.internalMetaBytes += node.sqlite.internalMetaBytes;
  } else {
    totals.dbstatAvailable = false;
    totals.userTablesBytes = null;
    totals.raftLogPagesBytes = null;
    totals.internalMetaBytes = null;
  }
}

function summarizeNodeBreakdown(node) {
  if (node.status !== STORAGE_BREAKDOWN_STATUS.COLLECTED) {
    return {
      host: node.host, containerId: node.containerId, name: node.name ?? null,
      status: STORAGE_BREAKDOWN_STATUS.UNAVAILABLE, reason: node.reason,
    };
  }
  return {
    host: node.host, containerId: node.containerId, name: node.name ?? null,
    status: STORAGE_BREAKDOWN_STATUS.COLLECTED,
    totalPhysicalBytes: node.physical.totalBytes, replicaDbBytes: node.physical.replicaDbBytes,
    walBytes: node.physical.walBytes, shmBytes: node.physical.shmBytes,
    checkpointPayloadBytes: node.physical.checkpointPayloadBytes,
    checkpointGenerationCount: node.physical.checkpointGenerationCount,
    checkpointStagingBytes: node.physical.checkpointStagingBytes,
    sqliteAllocatedBytes: node.sqlite.sqliteAllocatedBytes,
    sqliteFreelistBytes: node.sqlite.sqliteFreelistBytes,
    raftLogRowCount: node.sqlite.raftLogRowCount, raftLogBytes: node.sqlite.raftLogBytes,
    dbstatAvailable: node.sqlite.dbstatAvailable, userTablesBytes: node.sqlite.userTablesBytes,
    raftLogPagesBytes: node.sqlite.raftLogPagesBytes,
    internalMetaBytes: node.sqlite.internalMetaBytes, partitions: node.partitions,
  };
}

function buildStorageRatios(datasetLogicalBytes, totalPhysicalBytes) {
  if (!numberIsFinite(datasetLogicalBytes) || datasetLogicalBytes <= 0 ||
      !numberIsFinite(totalPhysicalBytes) || totalPhysicalBytes <= 0) {
    return {
      datasetLogicalBytes: datasetLogicalBytes ?? null,
      logicalToPhysicalRatio: null, physicalToLogicalRatio: null,
    };
  }
  return {
    datasetLogicalBytes,
    logicalToPhysicalRatio: Number(
      (datasetLogicalBytes / totalPhysicalBytes).toFixed(RATIO_PRECISION_LOGICAL_TO_PHYSICAL)),
    physicalToLogicalRatio: Number(
      (totalPhysicalBytes / datasetLogicalBytes).toFixed(RATIO_PRECISION_PHYSICAL_TO_LOGICAL)),
  };
}

function persistStorageBreakdownArtifact({evidenceDir, runId, payload}) {
  if (!evidenceDir || !runId) return {path: null, bytes: null, sha256: null, writeError: null};
  const relative = path.join(runId, STORAGE_BREAKDOWN_FILENAME);
  const fullPath = path.join(evidenceDir, relative);
  try {
    const text = `${jsonStringify(payload, null, 2)}\n`;
    fs.mkdirSync(path.dirname(fullPath), {recursive: true});
    fs.writeFileSync(fullPath, text);
    return {
      path: relative, bytes: Buffer.byteLength(text),
      sha256: createHash(SHA256_ALGORITHM).update(text).digest(HEX_ENCODING), writeError: null,
    };
  } catch (error) {
    return {
      path: null, bytes: null, sha256: null,
      writeError: `${REASON_ARTIFACT_WRITE_PREFIX}${errorText(error)}`,
    };
  }
}

function deduplicateLagrangeContainers(containers) {
  const lagrangeOnly = arrayFilter(
    containers ?? [],
    (entry) => entry?.role === LAGRANGE_NODE_ROLE &&
      typeof entry.containerId === 'string' && entry.containerId.length > 0,
  );
  const seen = new Set();
  const unique = [];
  for (let i = 0; i < lagrangeOnly.length; i += 1) {
    const entry = lagrangeOnly[i];
    if (seen.has(entry.containerId)) continue;
    seen.add(entry.containerId);
    arrayPush(unique, entry);
  }
  return unique;
}

function aggregateNodeReports(nodeReports) {
  const totals = createClusterTotals();
  let collectedNodeCount = 0;
  let unavailableNodeCount = 0;
  for (let i = 0; i < nodeReports.length; i += 1) {
    const node = nodeReports[i];
    if (node.status === STORAGE_BREAKDOWN_STATUS.COLLECTED) {
      collectedNodeCount += 1;
      mergeNodeIntoClusterTotals(totals, node);
    } else {
      unavailableNodeCount += 1;
    }
  }
  const hasCollected = collectedNodeCount > 0;
  return {
    status: hasCollected ?
      STORAGE_BREAKDOWN_STATUS.COLLECTED : STORAGE_BREAKDOWN_STATUS.UNAVAILABLE,
    reason: hasCollected ? null : REASON_ALL_NODES_UNAVAILABLE,
    collectedNodeCount,
    unavailableNodeCount,
    totals: hasCollected ? totals : null,
  };
}

async function runCollectLagrangeStorageBreakdown({
  containers, runId, evidenceDir, sshRun, opts,
  dataset = null, dataDir = LAGRANGE_DATA_DIR_DEFAULT,
}) {
  const targets = deduplicateLagrangeContainers(containers);
  const datasetLogicalBytes = resolveDatasetLogicalBytes(dataset);
  if (targets.length === 0) {
    return {
      status: STORAGE_BREAKDOWN_STATUS.UNAVAILABLE, reason: REASON_NO_LAGRANGE_CONTAINERS,
      collectedNodeCount: 0, unavailableNodeCount: 0, datasetLogicalBytes,
      logicalToPhysicalRatio: null, physicalToLogicalRatio: null, nodes: [],
    };
  }
  const callOpts = storageProbeCallOpts(opts);
  const nodeReports = await settleConcurrentBatch(
    targets,
    (container) => probeSingleLagrangeContainer({container, sshRun, opts: callOpts, dataDir}),
  );
  const agg = aggregateNodeReports(nodeReports);
  const ratios = buildStorageRatios(datasetLogicalBytes, agg.totals?.totalPhysicalBytes ?? 0);
  const baseFields = {
    status: agg.status, ...(agg.reason ? {reason: agg.reason} : {}),
    collectedNodeCount: agg.collectedNodeCount, unavailableNodeCount: agg.unavailableNodeCount,
    totals: agg.totals, ...ratios,
  };
  const persisted = persistStorageBreakdownArtifact({
    evidenceDir, runId, payload: {runId, ...baseFields, nodes: nodeReports},
  });
  return {
    ...baseFields,
    ...(persisted.writeError ? {artifactWriteError: persisted.writeError} : {}),
    path: persisted.path, bytes: persisted.bytes, sha256: persisted.sha256,
    nodes: arrayMap(nodeReports, summarizeNodeBreakdown),
  };
}

/**
 * Collect read-only physical + SQLite storage breakdowns across all running
 * `lagrange-node` containers before teardown, persist the full JSON artifact
 * under `${evidenceDir}/${runId}/storage-breakdown.json`, and return a compact
 * summary for `diagnostics.storageBreakdown`. Never throws or blocks teardown.
 * @param {{containers: Array<Object>, runId: string, evidenceDir: string,
 *   sshRun: Function, opts: Object, dataset?: Object|null,
 *   dataDir?: string}} input
 * @return {Promise<Object>}
 */
async function collectLagrangeStorageBreakdown(input) {
  try {
    return await runCollectLagrangeStorageBreakdown(input || {});
  } catch (error) {
    return {
      status: STORAGE_BREAKDOWN_STATUS.UNAVAILABLE,
      reason: `${REASON_COLLECTOR_FAILED_PREFIX}${errorText(error)}`,
      collectedNodeCount: 0, unavailableNodeCount: 0, datasetLogicalBytes: null,
      logicalToPhysicalRatio: null, physicalToLogicalRatio: null, nodes: [],
    };
  }
}

export {
  LAGRANGE_DATA_DIR_DEFAULT, STORAGE_BREAKDOWN_FILENAME, STORAGE_BREAKDOWN_STATUS,
  STORAGE_BREAKDOWN_TIMEOUT_MS, buildContainerProbeScript, buildContainerStorageBreakdownCommand,
  collectLagrangeStorageBreakdown, inspectLagrangeDataDir, resolveDatasetLogicalBytes,
};
