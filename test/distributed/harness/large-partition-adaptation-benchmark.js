/**
 * Reusable focused large-partition organic adaptation benchmark helper for
 * 50 MB / 100 MB / 200 MB RF=3 single-table split measurements against a
 * 3-host (or local) cluster. Provides deterministic streaming generation,
 * incremental SHA-256 readback verification, concurrent foreground write SLO
 * probing, and SQLite `dbstat` physical storage census accounting.
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {performance} from 'node:perf_hooks';
import Database from 'better-sqlite3';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arraySome = Function.call.bind(Array.prototype.some);
const arraySort = Function.call.bind(Array.prototype.sort);
const stringPadStart = Function.call.bind(String.prototype.padStart);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringToLowerCase = Function.call.bind(String.prototype.toLowerCase);
const stringTrim = Function.call.bind(String.prototype.trim);

const MIB = 1024 * 1024;
const ROW_FIXED_OVERHEAD_BYTES = 64;
const DEFAULT_SEED = 20261211;
const DEFAULT_TABLE_NAME = 'large_partition_bench';
const DEFAULT_CHUNK_ROWS = 256;
const DEFAULT_PAGE_SIZE = 512;
const DEFAULT_FOREGROUND_INTERVAL_MS = 100;
const DEFAULT_FOREGROUND_START_SEQ = 900_000_000;
const DEFAULT_SPLIT_TIMEOUT_MS = 300_000;
const DEFAULT_SPLIT_POLL_MS = 1000;
const CHECKSUM_MODULUS = 10007;
const CHECKSUM_MULTIPLIER = 33;
const TRAFFIC_SPLIT_CEILING_QPM = 1_000_000;

const LARGE_PARTITION_BENCHMARK_TIER = Object.freeze({
  TIER_50MB: '50mb',
  TIER_100MB: '100mb',
  TIER_200MB: '200mb',
});

function createFrozenTierProfile({
  tier,
  targetLogicalBytes,
  payloadBytesPerRow,
  splitStorageThresholdBytes,
  expectedMinPartitionsAfterSplit,
}) {
  const logicalBytesPerRow = payloadBytesPerRow + ROW_FIXED_OVERHEAD_BYTES;
  const rowCount = Math.ceil(targetLogicalBytes / logicalBytesPerRow);
  return Object.freeze({
    expectedMinPartitionsAfterSplit,
    logicalBytesPerRow,
    payloadBytesPerRow,
    replicationFactor: 3,
    rowCount,
    seed: DEFAULT_SEED,
    splitStorageThresholdBytes,
    splitTrafficThresholdQpm: TRAFFIC_SPLIT_CEILING_QPM,
    tableName: DEFAULT_TABLE_NAME,
    targetLogicalBytes: rowCount * logicalBytesPerRow,
    tier,
  });
}

const LARGE_PARTITION_BENCHMARK_PROFILES = Object.freeze({
  [LARGE_PARTITION_BENCHMARK_TIER.TIER_50MB]: createFrozenTierProfile({
    tier: LARGE_PARTITION_BENCHMARK_TIER.TIER_50MB,
    targetLogicalBytes: 50 * MIB,
    payloadBytesPerRow: 1024,
    splitStorageThresholdBytes: 32 * MIB,
    expectedMinPartitionsAfterSplit: 2,
  }),
  [LARGE_PARTITION_BENCHMARK_TIER.TIER_100MB]: createFrozenTierProfile({
    tier: LARGE_PARTITION_BENCHMARK_TIER.TIER_100MB,
    targetLogicalBytes: 100 * MIB,
    payloadBytesPerRow: 1024,
    splitStorageThresholdBytes: 64 * MIB,
    expectedMinPartitionsAfterSplit: 2,
  }),
  [LARGE_PARTITION_BENCHMARK_TIER.TIER_200MB]: createFrozenTierProfile({
    tier: LARGE_PARTITION_BENCHMARK_TIER.TIER_200MB,
    targetLogicalBytes: 200 * MIB,
    payloadBytesPerRow: 1024,
    splitStorageThresholdBytes: 64 * MIB,
    expectedMinPartitionsAfterSplit: 4,
  }),
});

function positiveIntOr(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * Resolve a frozen benchmark profile by tier name or option overrides.
 * Fails closed on unknown tier names.
 * @param {string|Object} [tierOrOptions='50mb']
 * @return {Object} Frozen benchmark profile.
 */
function resolveLargePartitionBenchmarkProfile(
  tierOrOptions = LARGE_PARTITION_BENCHMARK_TIER.TIER_50MB,
) {
  const options = typeof tierOrOptions === 'string' ?
    {tier: tierOrOptions} :
    (tierOrOptions || {});
  const trimmedTier = typeof options.tier === 'string' ? stringTrim(options.tier) : '';
  const tier = trimmedTier.length > 0 ?
    stringToLowerCase(trimmedTier) :
    LARGE_PARTITION_BENCHMARK_TIER.TIER_50MB;
  const base = LARGE_PARTITION_BENCHMARK_PROFILES[tier];
  if (!base) {
    throw new Error(`Unsupported large-partition benchmark tier: ${String(tier)}`);
  }
  const payloadBytesPerRow = positiveIntOr(options.payloadBytesPerRow, base.payloadBytesPerRow);
  const logicalBytesPerRow = payloadBytesPerRow + ROW_FIXED_OVERHEAD_BYTES;
  const rowCount = positiveIntOr(options.rowCount, base.rowCount);
  const splitStorageThresholdBytes = positiveIntOr(
    options.splitStorageThresholdBytes,
    base.splitStorageThresholdBytes,
  );
  const expectedMinPartitionsAfterSplit = positiveIntOr(
    options.expectedMinPartitionsAfterSplit,
    base.expectedMinPartitionsAfterSplit,
  );
  const trimmedTableName = typeof options.tableName === 'string' ?
    stringTrim(options.tableName) : '';
  const tableName = trimmedTableName.length > 0 ?
    trimmedTableName :
    base.tableName;
  const seed = Number.isSafeInteger(options.seed) ? options.seed : base.seed;
  return Object.freeze({
    ...base,
    expectedMinPartitionsAfterSplit,
    logicalBytesPerRow,
    payloadBytesPerRow,
    rowCount,
    seed,
    splitStorageThresholdBytes,
    tableName,
    targetLogicalBytes: rowCount * logicalBytesPerRow,
  });
}

function buildLargePartitionTableDdl(profile, options = {}) {
  const dialect = options.dialect || 'lagrange';
  const columnsSql =
    'row_key TEXT PRIMARY KEY, ' +
    'seq_num INTEGER NOT NULL, ' +
    'checksum_bps INTEGER NOT NULL, ' +
    'payload TEXT NOT NULL';
  if (dialect === 'lagrange') {
    const withClause =
      ` WITH (split_storage_threshold = ${profile.splitStorageThresholdBytes}, ` +
      `split_traffic_threshold = ${profile.splitTrafficThresholdQpm})`;
    return Object.freeze([
      `CREATE TABLE IF NOT EXISTS ${profile.tableName} (${columnsSql})${withClause}`,
    ]);
  }
  const dropSql = `DROP TABLE IF EXISTS ${profile.tableName}`;
  const createSql = `CREATE TABLE ${profile.tableName} (${columnsSql})`;
  return Object.freeze([dropSql, createSql]);
}

function computePayloadChecksumBps(payload) {
  let acc = 0;
  for (let i = 0; i < payload.length; i += 1) {
    acc = (acc * CHECKSUM_MULTIPLIER + payload.charCodeAt(i)) % CHECKSUM_MODULUS;
  }
  return acc;
}

function advanceWord(state) {
  let x = (state ^ (state >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

function formatLargePartitionRowKey(seqNum) {
  return `k-${stringPadStart(String(seqNum), 10, '0')}`;
}

function buildDeterministicPayload(seqNum, payloadBytes, seed) {
  const safeBytes = Math.max(64, payloadBytes);
  const digest = createHash('sha256')
    .update(`lp:${seed}:${seqNum}`)
    .digest('hex');
  let word = (parseInt(stringSlice(digest, 0, 8), 16) ^ (seed >>> 0) ^ (seqNum * 2654435761)) >>> 0;
  let body = `lp|seq=${seqNum}|seed=${seed}|fp=${digest}`;
  let idx = 0;
  while (body.length < safeBytes) {
    word = advanceWord(word ^ ((idx + 1) * 0x9e3779b9));
    const w2 = advanceWord(word ^ 0xa5a5a5a5);
    const w1Hex = stringPadStart(word.toString(16), 8, '0');
    const w2Hex = stringPadStart(w2.toString(16), 8, '0');
    body += `|s${idx}=${w1Hex}${w2Hex}`;
    idx += 1;
  }
  return stringSlice(body, 0, safeBytes);
}

function generateLargePartitionRow(seqNum, payloadBytes, seed = DEFAULT_SEED) {
  const rowKey = formatLargePartitionRowKey(seqNum);
  const payload = buildDeterministicPayload(seqNum, payloadBytes, seed);
  const checksumBps = computePayloadChecksumBps(payload);
  return Object.freeze({
    checksum_bps: checksumBps,
    payload,
    row_key: rowKey,
    seq_num: seqNum,
  });
}

function* streamLargePartitionChunks(profile, options = {}) {
  const chunkRows = positiveIntOr(options.chunkRows, DEFAULT_CHUNK_ROWS);
  let chunkIndex = 0;
  let batch = [];
  for (let seq = 1; seq <= profile.rowCount; seq += 1) {
    batch.push(generateLargePartitionRow(seq, profile.payloadBytesPerRow, profile.seed));
    if (batch.length >= chunkRows) {
      chunkIndex += 1;
      yield Object.freeze({
        chunkIndex,
        logicalBytes: batch.length * profile.logicalBytesPerRow,
        rows: Object.freeze(batch),
      });
      batch = [];
    }
  }
  if (batch.length > 0) {
    chunkIndex += 1;
    yield Object.freeze({
      chunkIndex,
      logicalBytes: batch.length * profile.logicalBytesPerRow,
      rows: Object.freeze(batch),
    });
  }
}

function hashRowLine(hasher, row) {
  hasher.update(
    `${JSON.stringify({
      checksum_bps: Number(row.checksum_bps),
      payload: String(row.payload),
      row_key: String(row.row_key),
      seq_num: Number(row.seq_num),
    })}\n`,
  );
}

function computeLargePartitionExpectedDigest(profile) {
  const hasher = createHash('sha256');
  for (let seq = 1; seq <= profile.rowCount; seq += 1) {
    hashRowLine(hasher, generateLargePartitionRow(seq, profile.payloadBytesPerRow, profile.seed));
  }
  return Object.freeze({
    datasetSha256: hasher.digest('hex'),
    logicalBytes: profile.rowCount * profile.logicalBytesPerRow,
    rowCount: profile.rowCount,
  });
}

function buildInsertChunkSql(tableName, rows, dialect) {
  const isPg = dialect === 'pg' || dialect === 'lagrange';
  const values = [];
  const params = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const base = i * 4;
    values.push(isPg ?
      `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})` :
      '(?, ?, ?, ?)');
    params.push(row.row_key, row.seq_num, row.checksum_bps, row.payload);
  }
  return {
    params,
    sql:
      `INSERT INTO ${tableName} (row_key, seq_num, checksum_bps, payload) ` +
      `VALUES ${arrayJoin(values, ', ')}`,
  };
}

async function preloadLargePartitionDataset(executeSql, profile, options = {}) {
  const dialect = options.dialect || 'lagrange';
  const chunkRows = positiveIntOr(options.chunkRows, DEFAULT_CHUNK_ROWS);
  const startMs = performance.now();
  const hasher = createHash('sha256');
  let loadedRows = 0;
  let loadedBytes = 0;
  let chunks = 0;
  for (const chunk of streamLargePartitionChunks(profile, {chunkRows})) {
    const {sql, params} = buildInsertChunkSql(profile.tableName, chunk.rows, dialect);
    await executeSql(sql, params);
    for (let i = 0; i < chunk.rows.length; i += 1) {
      hashRowLine(hasher, chunk.rows[i]);
    }
    loadedRows += chunk.rows.length;
    loadedBytes += chunk.logicalBytes;
    chunks += 1;
    if (typeof options.onChunkLoaded === 'function') {
      await options.onChunkLoaded({chunks, loadedBytes, loadedRows});
    }
  }
  const durationMs = Math.max(0.001, performance.now() - startMs);
  return Object.freeze({
    chunks,
    durationMs,
    effectiveMBps: (loadedBytes / MIB) / (durationMs / 1000),
    expectedSha256: hasher.digest('hex'),
    loadedBytes,
    loadedRows,
  });
}

function extractResultRows(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.rows)) return result.rows;
  return [];
}

function buildKeysetReadPageQuery(tableName, lastKey, maxBaselineKey, pageSize, isPg) {
  const firstPlaceholder = isPg ? '$1' : '?';
  if (lastKey === null) {
    return {
      params: [maxBaselineKey],
      sql: `SELECT row_key, seq_num, checksum_bps, payload FROM ${tableName} ` +
        `WHERE row_key <= ${firstPlaceholder} ORDER BY row_key ASC LIMIT ${pageSize}`,
    };
  }
  const secondPlaceholder = isPg ? '$2' : '?';
  return {
    params: [lastKey, maxBaselineKey],
    sql: `SELECT row_key, seq_num, checksum_bps, payload FROM ${tableName} ` +
      `WHERE row_key > ${firstPlaceholder} AND row_key <= ${secondPlaceholder} ` +
      `ORDER BY row_key ASC LIMIT ${pageSize}`,
  };
}

function hashVerifiedReadPage(rows, hasher) {
  let corruptedRowCount = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (computePayloadChecksumBps(String(row.payload)) !== Number(row.checksum_bps)) {
      corruptedRowCount += 1;
    }
    hashRowLine(hasher, row);
  }
  return {
    corruptedRowCount,
    lastKey: String(rows[rows.length - 1].row_key),
  };
}

/**
 * Keyset-paginated readback verifier over the loaded table range
 * (`seq_num <= profile.rowCount`, excluding optional foreground probe rows).
 * @param {Function} executeSql
 * @param {Object} profile
 * @param {Object} [options]
 * @return {Promise<Object>}
 */
async function verifyLargePartitionReadback(executeSql, profile, options = {}) {
  const dialect = options.dialect || 'lagrange';
  const pageSize = positiveIntOr(options.pageSize, DEFAULT_PAGE_SIZE);
  const expectedSha256 = options.expectedSha256 ||
    computeLargePartitionExpectedDigest(profile).datasetSha256;
  const maxBaselineKey = formatLargePartitionRowKey(profile.rowCount);
  const isPg = dialect === 'pg' || dialect === 'lagrange';
  const startMs = performance.now();
  const hasher = createHash('sha256');
  let lastKey = null;
  let observedRowCount = 0;
  let corruptedRowCount = 0;
  let pagesRead = 0;
  for (;;) {
    const page = buildKeysetReadPageQuery(
      profile.tableName, lastKey, maxBaselineKey, pageSize, isPg,
    );
    const rows = extractResultRows(await executeSql(page.sql, page.params));
    if (rows.length === 0) break;
    pagesRead += 1;
    const stats = hashVerifiedReadPage(rows, hasher);
    corruptedRowCount += stats.corruptedRowCount;
    observedRowCount += rows.length;
    lastKey = stats.lastKey;
    if (rows.length < pageSize) break;
  }
  const observedSha256 = hasher.digest('hex');
  return Object.freeze({
    corruptedRowCount,
    durationMs: performance.now() - startMs,
    expectedRowCount: profile.rowCount,
    expectedSha256,
    observedRowCount,
    observedSha256,
    pagesRead,
    verified: corruptedRowCount === 0 &&
      observedRowCount === profile.rowCount &&
      observedSha256 === expectedSha256,
  });
}

function percentileFromSorted(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[idx];
}

function summarizeLatencySamples(samples) {
  const sorted = arraySort([...samples], (a, b) => a - b);
  return Object.freeze({
    count: sorted.length,
    maxMs: sorted.length > 0 ? sorted[sorted.length - 1] : 0,
    p50Ms: percentileFromSorted(sorted, 0.5),
    p95Ms: percentileFromSorted(sorted, 0.95),
    p99Ms: percentileFromSorted(sorted, 0.99),
  });
}

function sleepMs(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, {once: true});
  });
}

function buildSingleRowInsertSql(tableName, dialect) {
  const isPg = dialect === 'pg' || dialect === 'lagrange';
  const values = isPg ? '($1, $2, $3, $4)' : '(?, ?, ?, ?)';
  return `INSERT INTO ${tableName} (row_key, seq_num, checksum_bps, payload) VALUES ${values}`;
}

function isForegroundProbeRunning(shouldContinue, signal) {
  return shouldContinue() && !signal?.aborted;
}

async function runSingleForegroundProbeWrite(executeSql, insertSql, row, collector) {
  const t0 = performance.now();
  try {
    await executeSql(insertSql, [row.row_key, row.seq_num, row.checksum_bps, row.payload]);
    collector.latencies.push(performance.now() - t0);
    collector.committedKeys.push(row.row_key);
  } catch (error) {
    collector.latencies.push(performance.now() - t0);
    collector.errors.push({key: row.row_key, message: error?.message || String(error)});
  }
}

/**
 * Run concurrent foreground single-row writes while organic split adaptation is
 * active, measuring foreground write availability and tail latency SLO.
 * @param {Object} options
 * @return {Promise<Object>}
 */
async function runForegroundWriteSloProbe({
  executeSql,
  tableName,
  dialect = 'lagrange',
  intervalMs = DEFAULT_FOREGROUND_INTERVAL_MS,
  startSeq = DEFAULT_FOREGROUND_START_SEQ,
  seed = DEFAULT_SEED,
  shouldContinue,
  signal = null,
}) {
  const collector = {committedKeys: [], errors: [], latencies: []};
  const insertSql = buildSingleRowInsertSql(tableName, dialect);
  let seq = startSeq;
  let attempted = 0;
  while (isForegroundProbeRunning(shouldContinue, signal)) {
    const row = generateLargePartitionRow(seq, 128, seed);
    seq += 1;
    attempted += 1;
    await runSingleForegroundProbeWrite(executeSql, insertSql, row, collector);
    if (isForegroundProbeRunning(shouldContinue, signal) && intervalMs > 0) {
      await sleepMs(intervalMs, signal);
    }
  }
  const summary = summarizeLatencySamples(collector.latencies);
  return Object.freeze({
    attempted,
    committedKeys: Object.freeze(collector.committedKeys),
    errors: Object.freeze(collector.errors),
    failed: collector.errors.length,
    ...summary,
    succeeded: collector.committedKeys.length,
  });
}

function safeFileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function accumulateDbstatRow(name, bytes, counters) {
  counters.tables[name] = bytes;
  if (name === '_raft_rs_log' || stringStartsWith(name, 'sqlite_autoindex__raft_rs_log')) {
    counters.raftLogBytes += bytes;
    return;
  }
  if (stringStartsWith(name, '_partition_statement_outcomes') ||
      stringStartsWith(name, 'sqlite_autoindex__partition_statement_outcomes')) {
    counters.statementOutcomeBytes += bytes;
    return;
  }
  if (stringStartsWith(name, '_') || stringStartsWith(name, 'sqlite_') ||
      stringStartsWith(name, 'raft_rs_')) {
    counters.otherInternalBytes += bytes;
    return;
  }
  counters.userTableBytes += bytes;
}

function readReplicaDbstatPragmas(db) {
  return {
    autoVacuumMode: Number(db.pragma('auto_vacuum', {simple: true}) || 0),
    freelistCount: Number(db.pragma('freelist_count', {simple: true}) || 0),
    pageCount: Number(db.pragma('page_count', {simple: true}) || 0),
    pageSize: Number(db.pragma('page_size', {simple: true}) || 4096),
  };
}

function inspectSingleReplicaDbstat(dbPath) {
  const physicalDbBytes = safeFileSize(dbPath);
  const walBytes = safeFileSize(`${dbPath}-wal`);
  const shmBytes = safeFileSize(`${dbPath}-shm`);
  const db = new Database(dbPath, {readonly: true, fileMustExist: true});
  try {
    const {autoVacuumMode, freelistCount, pageCount, pageSize} = readReplicaDbstatPragmas(db);
    const counters = {
      otherInternalBytes: 0,
      raftLogBytes: 0,
      statementOutcomeBytes: 0,
      tables: {},
      userTableBytes: 0,
    };
    const rows = db.prepare(
      'SELECT name, SUM(pgsize) AS bytes, COUNT(*) AS pages FROM dbstat GROUP BY name',
    ).all();
    for (const row of rows) {
      accumulateDbstatRow(String(row.name || ''), Number(row.bytes || 0), counters);
    }
    return Object.freeze({
      autoVacuumMode,
      dbPath,
      freelistBytes: freelistCount * pageSize,
      otherInternalBytes: counters.otherInternalBytes,
      pageCount,
      pageSize,
      physicalDbBytes,
      physicalTotalBytes: physicalDbBytes + walBytes + shmBytes,
      raftLogBytes: counters.raftLogBytes,
      shmBytes,
      statementOutcomeBytes: counters.statementOutcomeBytes,
      tables: Object.freeze(counters.tables),
      userTableBytes: counters.userTableBytes,
      walBytes,
    });
  } finally {
    db.close();
  }
}

/**
 * Collect SQLite `dbstat` storage breakdown across one or more replica `.db`
 * files (user B-tree vs `_raft_rs_log` vs `_partition_statement_outcomes` vs
 * freelist vs WAL).
 * @param {string[]} replicaDbPaths
 * @return {Object} Aggregated and per-file storage census.
 */
function collectSqliteDbstatStorageCensus(replicaDbPaths) {
  const replicas = [];
  const totals = {
    freelistBytes: 0,
    otherInternalBytes: 0,
    physicalDbBytes: 0,
    physicalTotalBytes: 0,
    raftLogBytes: 0,
    shmBytes: 0,
    statementOutcomeBytes: 0,
    userTableBytes: 0,
    walBytes: 0,
  };
  for (const dbPath of replicaDbPaths || []) {
    if (!fs.existsSync(dbPath)) continue;
    const entry = inspectSingleReplicaDbstat(dbPath);
    replicas.push(entry);
    totals.freelistBytes += entry.freelistBytes;
    totals.otherInternalBytes += entry.otherInternalBytes;
    totals.physicalDbBytes += entry.physicalDbBytes;
    totals.physicalTotalBytes += entry.physicalTotalBytes;
    totals.raftLogBytes += entry.raftLogBytes;
    totals.shmBytes += entry.shmBytes;
    totals.statementOutcomeBytes += entry.statementOutcomeBytes;
    totals.userTableBytes += entry.userTableBytes;
    totals.walBytes += entry.walBytes;
  }
  const writeAmplificationRatio = totals.userTableBytes > 0 ?
    totals.physicalTotalBytes / totals.userTableBytes :
    null;
  return Object.freeze({
    replicaCount: replicas.length,
    replicas: Object.freeze(replicas),
    totals: Object.freeze(totals),
    writeAmplificationRatio,
  });
}

async function waitForOrganicSplitSettlement({
  queryClusterPartitions,
  tableName,
  expectedMinPartitions,
  timeoutMs = DEFAULT_SPLIT_TIMEOUT_MS,
  pollMs = DEFAULT_SPLIT_POLL_MS,
}) {
  const startMs = performance.now();
  let lastObserved = [];
  while ((performance.now() - startMs) < timeoutMs) {
    lastObserved = await queryClusterPartitions(tableName);
    const active = arrayFilter(lastObserved, (p) =>
      p.status === 'active' || p.state === 'active' || p.active === true);
    const transitioning = arraySome(lastObserved, (p) =>
      Boolean(p.transitionState) && p.transitionState !== 'none' && p.transitionState !== 'idle');
    if (active.length >= expectedMinPartitions && !transitioning) {
      return Object.freeze({
        activePartitionCount: active.length,
        durationMs: performance.now() - startMs,
        partitions: Object.freeze(lastObserved),
        settled: true,
      });
    }
    await sleepMs(pollMs);
  }
  return Object.freeze({
    activePartitionCount: lastObserved.length,
    durationMs: performance.now() - startMs,
    partitions: Object.freeze(lastObserved),
    settled: false,
  });
}

async function runSplitWindowWithForegroundProbe(options, profile, dialect) {
  let splitActive = true;
  const probeAbort = new AbortController();
  const fgProbePromise = options.enableForegroundProbe === false ?
    Promise.resolve(null) :
    runForegroundWriteSloProbe({
      dialect,
      executeSql: options.executeSql,
      intervalMs: options.foregroundProbeIntervalMs ?? DEFAULT_FOREGROUND_INTERVAL_MS,
      seed: profile.seed,
      shouldContinue: () => splitActive,
      signal: probeAbort.signal,
      tableName: profile.tableName,
    });
  let splitSettlement = null;
  try {
    if (typeof options.queryClusterPartitions === 'function') {
      splitSettlement = await waitForOrganicSplitSettlement({
        expectedMinPartitions: profile.expectedMinPartitionsAfterSplit,
        pollMs: options.splitPollMs ?? DEFAULT_SPLIT_POLL_MS,
        queryClusterPartitions: options.queryClusterPartitions,
        tableName: profile.tableName,
        timeoutMs: options.splitTimeoutMs ?? DEFAULT_SPLIT_TIMEOUT_MS,
      });
    }
  } finally {
    splitActive = false;
    probeAbort.abort();
  }
  const foregroundWriteSlo = await fgProbePromise;
  return {foregroundWriteSlo, splitSettlement};
}

async function collectBenchmarkStorageCensus(options, tableName) {
  const censusStartMs = performance.now();
  const dbPaths = typeof options.collectReplicaDbPaths === 'function' ?
    await options.collectReplicaDbPaths(tableName) :
    [];
  const storageCensus = collectSqliteDbstatStorageCensus(dbPaths);
  return {storageCensus, storageCensusMs: performance.now() - censusStartMs};
}

/**
 * Orchestrate a focused 50/100/200 MB RF=3 organic split benchmark against a
 * running 3-host cluster (or local test double).
 * @param {Object} options
 * @return {Promise<Object>} Full phase-timed benchmark report.
 */
async function runLargePartitionAdaptationBenchmark(options = {}) {
  const profile = resolveLargePartitionBenchmarkProfile(options.profile || options);
  const {executeSql} = options;
  if (typeof executeSql !== 'function') {
    throw new Error('runLargePartitionAdaptationBenchmark requires executeSql');
  }
  const dialect = options.dialect || 'lagrange';
  const totalStartMs = performance.now();

  const ddlStartMs = performance.now();
  for (const stmt of buildLargePartitionTableDdl(profile, {dialect})) {
    await executeSql(stmt, []);
  }
  const ddlMs = performance.now() - ddlStartMs;

  const preload = await preloadLargePartitionDataset(executeSql, profile, {
    chunkRows: options.chunkRows,
    dialect,
    onChunkLoaded: options.onChunkLoaded,
  });

  const {foregroundWriteSlo, splitSettlement} = await runSplitWindowWithForegroundProbe(
    options, profile, dialect,
  );
  const readback = await verifyLargePartitionReadback(executeSql, profile, {
    dialect,
    expectedSha256: preload.expectedSha256,
    pageSize: options.pageSize,
  });
  const {storageCensus, storageCensusMs} = await collectBenchmarkStorageCensus(
    options, profile.tableName,
  );
  const splitBackfillEffectiveMBps =
    splitSettlement && splitSettlement.durationMs > 0 ?
      (preload.loadedBytes / MIB) / (splitSettlement.durationMs / 1000) :
      null;

  return Object.freeze({
    foregroundWriteSlo,
    phaseTimingsMs: Object.freeze({
      ddlMs,
      preloadMs: preload.durationMs,
      readbackVerifyMs: readback.durationMs,
      splitAdaptationMs: splitSettlement?.durationMs ?? 0,
      storageCensusMs,
      totalMs: performance.now() - totalStartMs,
    }),
    preload,
    profile,
    readback,
    splitBackfillEffectiveMBps,
    splitSettlement,
    storageCensus,
  });
}

export {
  LARGE_PARTITION_BENCHMARK_TIER,
  collectSqliteDbstatStorageCensus,
  computeLargePartitionExpectedDigest,
  resolveLargePartitionBenchmarkProfile,
  runLargePartitionAdaptationBenchmark,
};
