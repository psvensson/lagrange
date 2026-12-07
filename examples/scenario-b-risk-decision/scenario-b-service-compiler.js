/**
 * Scenario B (`tidb-distributed-risk-decision`) service compilation,
 * deployment record generation, stage descriptor contract, table DDL/batch
 * loader helpers, and partitioned SQLite shard seeding owner.
 */

import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import Database from 'better-sqlite3';

import {
  normalizeCallSelectorParameterSchema,
} from '../../src/service/call-selector-parameter-contract.js';
import {
  buildServiceComponent,
} from '../../src/service/service-component-build.js';
import {
  buildDeploymentRecords,
} from '../../src/service/service-deployment-record-generator.js';
import {
  emitServiceEntry,
} from '../../src/service/service-entry-generator.js';
import {
  normalizeServiceDefinition,
} from '../../src/service/service-source-contract.js';
import {
  accountRiskService,
  deviceRiskService,
  merchantRiskService,
  relatedAccountRiskService,
} from './lagrange.service.js';
import {
  DEFAULT_RETRY_ATTEMPTS,
  DEFAULT_RETRY_DELAY_MS,
  SCENARIO_B_DEPLOY_ERROR_CODE,
  SCENARIO_B_SERVICE_DEPLOY_PHASE,
  SQL_STATE,
  createDeploymentError,
  deployLagrangeScenarioBServices as deployLagrangeScenarioBServicesCore,
  executeWithProvisioningRetry,
  isAmbiguousWriteOutcomeError,
  isTransientProvisioningError,
  sleepDelayMs,
  verifyRetainedScenarioBServices,
} from './scenario-b-service-deployment.js';
import {
  awaitScenarioBBindingPlacement,
} from './scenario-b-service-placement.js';
import {
  deployAndAwaitLagrangeHttpServices as deployAndAwaitLagrangeHttpServicesCore,
  verifyScenarioBHttpAndCallIngress,
} from './scenario-b-service-ingress.js';

const SERVICE_WORLD_V2 = 'service-cell-v2';
const SHA256_ALGORITHM = 'sha256';
const HEX_ENCODING = 'hex';
const TEMP_BUILD_PREFIX = 'lagrange-scenario-b-service-';
const INSERT_BATCH_SIZE = 256;
const INSERT_BATCH_TRANSIENT_RETRIES = 3;
const MAX_INSERT_PARAMS_PER_STATEMENT = 16384;
const MAX_INSERT_PARAM_BYTES_PER_STATEMENT = 1024 * 1024;

const CREATE_TABLE_NAME_RE = /^\s*CREATE\s+TABLE\s+([A-Za-z0-9_]+)/iu;
const INSERT_TABLE_COLS_RE = /^\s*INSERT\s+INTO\s+([A-Za-z0-9_]+)\s*\(([^)]+)\)/iu;
const EVENT_TABLE_ENTITY_COLS = Object.freeze({
  account_events: 'account_id',
  device_events: 'device_id',
  merchant_events: 'merchant_id',
  related_account_events: 'related_account_id',
});

const SCENARIO_B_RISK_SERVICE_NAMES = Object.freeze([
  'account-risk',
  'merchant-risk',
  'device-risk',
  'related-account-risk',
]);

const SCENARIO_B_RISK_CALL_BINDINGS = Object.freeze({
  'account': 'account-risk--call--evaluate-account',
  'device': 'device-risk--call--evaluate-device',
  'merchant': 'merchant-risk--call--evaluate-merchant',
  'related-account': 'related-account-risk--call--evaluate-related-account',
});

const STAGE_PARTIAL_SCHEMA = Object.freeze({
  fields: {
    bytesScanned: {type: 'integer'},
    crossEntityAlertCount: {type: 'integer'},
    discoveredLinks: {items: {type: 'text'}, optional: true, type: 'array'},
    flaggedCount: {type: 'integer'},
    nestedInvestigationJson: {optional: true, type: 'text'},
    pagesProcessed: {type: 'integer'},
    rowsScanned: {type: 'integer'},
    sumAmountCents: {type: 'integer'},
    sumRiskPoints: {type: 'integer'},
  },
  type: 'record',
});

function createStageDescriptor(
  bindingName,
  callServiceId,
  entityIdField,
  nodeId,
  operationId,
  selectorSql,
  serviceName,
  stageName,
  tableName,
) {
  return Object.freeze({
    bindingName,
    callServiceId,
    entityIdField,
    nodeId,
    operationId,
    paramSchema: normalizeCallSelectorParameterSchema([
      {name: entityIdField, nullable: false, type: 'text'},
    ]),
    selectorSql,
    serviceName,
    stageName,
    tableName,
  });
}

const STAGE_DESCRIPTOR_BY_BINDING = Object.freeze({
  [SCENARIO_B_RISK_CALL_BINDINGS.account]: createStageDescriptor(
    SCENARIO_B_RISK_CALL_BINDINGS.account,
    'call-cell-account-risk',
    'accountId',
    'node-risk-1',
    'evaluateAccount',
    'SELECT event_id, account_id, amount_cents, risk_points, flagged, ' +
      'cross_entity_alert, payload_checksum, event_payload, byte_size FROM account_events ' +
      'WHERE account_id = ? ORDER BY event_id ASC',
    'account-risk',
    'account',
    'account_events',
  ),
  [SCENARIO_B_RISK_CALL_BINDINGS.merchant]: createStageDescriptor(
    SCENARIO_B_RISK_CALL_BINDINGS.merchant,
    'call-cell-merchant-risk',
    'merchantId',
    'node-risk-2',
    'evaluateMerchant',
    'SELECT event_id, merchant_id, amount_cents, risk_points, ' +
      'chargeback_flag, payload_checksum, event_payload, byte_size FROM merchant_events ' +
      'WHERE merchant_id = ? ORDER BY event_id ASC',
    'merchant-risk',
    'merchant',
    'merchant_events',
  ),
  [SCENARIO_B_RISK_CALL_BINDINGS.device]: createStageDescriptor(
    SCENARIO_B_RISK_CALL_BINDINGS.device,
    'call-cell-device-risk',
    'deviceId',
    'node-risk-3',
    'evaluateDevice',
    'SELECT event_id, device_id, risk_points, failed_auth_count, ' +
      'payload_checksum, event_payload, byte_size FROM device_events ' +
      'WHERE device_id = ? ORDER BY event_id ASC',
    'device-risk',
    'device',
    'device_events',
  ),
  [SCENARIO_B_RISK_CALL_BINDINGS['related-account']]: createStageDescriptor(
    SCENARIO_B_RISK_CALL_BINDINGS['related-account'],
    'call-cell-related-account-risk',
    'relatedAccountId',
    'node-risk-4',
    'evaluateRelatedAccount',
    'SELECT event_id, related_account_id, risk_points, flagged, ' +
      'payload_checksum, event_payload, byte_size FROM related_account_events ' +
      'WHERE related_account_id = ? ORDER BY event_id ASC',
    'related-account-risk',
    'related-account',
    'related_account_events',
  ),
});

function resolveExampleServicePath() {
  return fileURLToPath(new URL('./lagrange.service.js', import.meta.url));
}

function sha256Prefixed(input) {
  return `sha256:${createHash(SHA256_ALGORITHM).update(input).digest(HEX_ENCODING)}`;
}

function buildServiceDeploymentPackage(definition, componentBytes) {
  const normalized = normalizeServiceDefinition(definition);
  if (normalized.status !== 'accepted') {
    throw new Error(`Scenario B definition rejected: ${JSON.stringify(normalized.errors)}`);
  }
  const artifactDigest = sha256Prefixed(componentBytes);
  const recordsResult = buildDeploymentRecords({
    artifact: {
      digest: artifactDigest,
      ref: `registry.lagrange.local/scenario-b/${definition.name}:${definition.version}`,
      sizeBytes: componentBytes.byteLength,
    },
    ir: normalized.ir,
  });
  if (recordsResult.status !== 'accepted') {
    throw new Error(`Scenario B records rejected: ${JSON.stringify(recordsResult.errors)}`);
  }
  return Object.freeze({
    artifactDigest,
    ir: normalized.ir,
    records: recordsResult.records,
    serviceName: definition.name,
    version: definition.version,
  });
}

let cachedCompiledArtifactPromise = null;

async function compileScenarioBRiskDecisionService(options = {}) {
  if (options.useCache !== false && cachedCompiledArtifactPromise !== null) {
    return cachedCompiledArtifactPromise;
  }
  const buildPromise = (async () => {
    const buildDir = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_BUILD_PREFIX));
    try {
      const entryPath = path.join(buildDir, 'generated-entry.js');
      const componentPath = path.join(buildDir, 'scenario-b.component.wasm');
      await emitServiceEntry({
        moduleSpecifier: resolveExampleServicePath(),
        outputPath: entryPath,
        world: SERVICE_WORLD_V2,
      });
      const built = await buildServiceComponent({
        entryPath,
        outputPath: componentPath,
        worldName: SERVICE_WORLD_V2,
      });
      const componentBytes = built.component;
      const artifactDigest = sha256Prefixed(componentBytes);
      const packages = Object.freeze({
        'account-risk': buildServiceDeploymentPackage(accountRiskService, componentBytes),
        'device-risk': buildServiceDeploymentPackage(deviceRiskService, componentBytes),
        'merchant-risk': buildServiceDeploymentPackage(merchantRiskService, componentBytes),
        'related-account-risk': buildServiceDeploymentPackage(
          relatedAccountRiskService,
          componentBytes,
        ),
      });
      return Object.freeze({
        artifactDigest,
        componentBytes,
        digests: built.digests,
        packages,
        serviceNames: SCENARIO_B_RISK_SERVICE_NAMES,
        toolchain: built.toolchain,
      });
    } finally {
      await fs.rm(buildDir, {force: true, recursive: true});
    }
  })();
  if (options.useCache !== false) {
    cachedCompiledArtifactPromise = buildPromise;
  }
  return buildPromise;
}

function initializeShardSchema(db) {
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE account_events (
      event_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, amount_cents INTEGER NOT NULL,
      risk_points INTEGER NOT NULL, flagged INTEGER NOT NULL,
      cross_entity_alert INTEGER NOT NULL, payload_checksum INTEGER NOT NULL,
      event_payload TEXT NOT NULL, byte_size INTEGER NOT NULL
    );
    CREATE TABLE merchant_events (
      event_id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, amount_cents INTEGER NOT NULL,
      risk_points INTEGER NOT NULL, chargeback_flag INTEGER NOT NULL,
      payload_checksum INTEGER NOT NULL, event_payload TEXT NOT NULL, byte_size INTEGER NOT NULL
    );
    CREATE TABLE device_events (
      event_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, risk_points INTEGER NOT NULL,
      failed_auth_count INTEGER NOT NULL, payload_checksum INTEGER NOT NULL,
      event_payload TEXT NOT NULL, byte_size INTEGER NOT NULL
    );
    CREATE TABLE related_account_events (
      event_id TEXT PRIMARY KEY, related_account_id TEXT NOT NULL,
      risk_points INTEGER NOT NULL, flagged INTEGER NOT NULL,
      payload_checksum INTEGER NOT NULL, event_payload TEXT NOT NULL, byte_size INTEGER NOT NULL
    );
  `);
}

function hashShardIndexForEntity(entityId, shardCount) {
  let hash = 2166136261;
  const text = String(entityId || '');
  for (let j = 0; j < text.length; j += 1) {
    hash ^= text.charCodeAt(j);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash % shardCount;
}

function seedSingleTableToShards(stmts, rows, shardCount, getKey, toRowValues) {
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    stmts[hashShardIndexForEntity(getKey(r), shardCount)].run(...toRowValues(r));
  }
}

function seedPartitionedDatasetShards(rootDir, dataset, shardCount) {
  const shardDbs = [];
  for (let s = 0; s < shardCount; s += 1) {
    const db = new Database(path.join(rootDir, `scenario-b-shard-${s}.sqlite`));
    initializeShardSchema(db);
    shardDbs.push(db);
  }
  const tables = dataset.tables;
  const insertAccount = shardDbs.map((db) => db.prepare(
    'INSERT INTO account_events (event_id, account_id, amount_cents, ' +
      'risk_points, flagged, cross_entity_alert, payload_checksum, event_payload, byte_size) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ));
  const insertMerchant = shardDbs.map((db) => db.prepare(
    'INSERT INTO merchant_events (event_id, merchant_id, amount_cents, ' +
      'risk_points, chargeback_flag, payload_checksum, event_payload, byte_size) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ));
  const insertDevice = shardDbs.map((db) => db.prepare(
    'INSERT INTO device_events (event_id, device_id, risk_points, ' +
      'failed_auth_count, payload_checksum, event_payload, byte_size) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?)',
  ));
  const insertRelated = shardDbs.map((db) => db.prepare(
    'INSERT INTO related_account_events (event_id, related_account_id, ' +
      'risk_points, flagged, payload_checksum, event_payload, byte_size) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?)',
  ));
  seedSingleTableToShards(insertAccount, tables.accountEvents, shardCount, (r) => r.accountId,
    (r) => [r.eventId, r.accountId, r.amountCents, r.riskPoints,
      r.flagged, r.crossEntityAlert, r.payloadChecksum || 0, r.eventPayload || '', r.byteSize]);
  seedSingleTableToShards(insertMerchant, tables.merchantEvents, shardCount, (r) => r.merchantId,
    (r) => [r.eventId, r.merchantId, r.amountCents, r.riskPoints, r.chargebackFlag,
      r.payloadChecksum || 0, r.eventPayload || '', r.byteSize]);
  seedSingleTableToShards(insertDevice, tables.deviceEvents, shardCount, (r) => r.deviceId,
    (r) => [r.eventId, r.deviceId, r.riskPoints, r.failedAuthCount,
      r.payloadChecksum || 0, r.eventPayload || '', r.byteSize]);
  seedSingleTableToShards(
    insertRelated, tables.relatedAccountEvents, shardCount, (r) => r.relatedAccountId,
    (r) => [r.eventId, r.relatedAccountId, r.riskPoints, r.flagged,
      r.payloadChecksum || 0, r.eventPayload || '', r.byteSize]);
  return shardDbs;
}

async function ensureLagrangeScenarioBTable(executeSql, ddl) {
  const m = CREATE_TABLE_NAME_RE.exec(ddl);
  if (!m) {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.INVALID_TABLE_DDL,
      null,
      `Invalid Scenario B DDL statement (expected CREATE TABLE): ${String(ddl)}`,
    );
  }
  const tableName = m[1];
  const checkTableExists = async () => {
    try {
      await executeWithProvisioningRetry(
        () => executeSql(`SELECT COUNT(*) AS row_count FROM ${tableName}`, []),
        DEFAULT_RETRY_ATTEMPTS,
        DEFAULT_RETRY_DELAY_MS,
        `check-table:${tableName}`,
      );
      return true;
    } catch (err) {
      const errCode = String(err?.code || '');
      const errMsg = String(err?.message || '');
      if (errCode === SQL_STATE.UNDEFINED_TABLE ||
          /table.*not found|does not exist|no such table/iu.test(errMsg)) {
        return false;
      }
      throw err;
    }
  };
  if (await checkTableExists()) {
    await executeWithProvisioningRetry(
      () => executeSql(`TRUNCATE TABLE ${tableName}`, []),
      DEFAULT_RETRY_ATTEMPTS,
      DEFAULT_RETRY_DELAY_MS,
      `truncate-table:${tableName}`,
    );
    return;
  }
  await executeWithProvisioningRetry(
    async () => {
      try {
        await executeSql(ddl, []);
      } catch (err) {
        const errCode = String(err?.code || '');
        const errMsg = String(err?.message || '');
        if (errCode === SQL_STATE.DUPLICATE_TABLE || /already exists/iu.test(errMsg)) return;
        if (errCode === SQL_STATE.LOCK_NOT_AVAILABLE) {
          await executeWithProvisioningRetry(
            () => executeSql(`SELECT COUNT(*) AS row_count FROM ${tableName}`, []),
            DEFAULT_RETRY_ATTEMPTS,
            DEFAULT_RETRY_DELAY_MS,
            `await-table:${tableName}`,
          );
          return;
        }
        throw err;
      }
    },
    DEFAULT_RETRY_ATTEMPTS,
    DEFAULT_RETRY_DELAY_MS,
    `create-table:${tableName}`,
  );
}

function buildSingleRowPresenceCheck(param, tableSql, vals) {
  const m = INSERT_TABLE_COLS_RE.exec(tableSql);
  if (!m) return null;
  const tableName = m[1];
  const cols = m[2].split(',').map((c) => c.trim()).filter((c) => c.length > 0);
  if (cols.length === 0) return null;
  const entityCol = EVENT_TABLE_ENTITY_COLS[tableName];
  if (entityCol) {
    const entityIdx = cols.indexOf(entityCol);
    const eventIdx = cols.indexOf('event_id');
    if (entityIdx >= 0 && eventIdx >= 0) {
      return {
        params: [vals[entityIdx], vals[eventIdx]],
        sql:
          `SELECT COUNT(*) AS row_count FROM ${tableName} ` +
          `WHERE ${entityCol} = ${param(1)} AND event_id = ${param(2)}`,
      };
    }
  }
  return {
    params: [vals[0]],
    sql: `SELECT COUNT(*) AS row_count FROM ${tableName} WHERE ${cols[0]} = ${param(1)}`,
  };
}

function extractRowCount(countRes) {
  const countRows = Array.isArray(countRes) ?
    countRes :
    (countRes?.rows || countRes?.results || []);
  return Number(countRows[0]?.row_count ?? 0);
}

function isUniqueConstraintError(err) {
  const errCode = String((err && (err.code || err.sqlState)) || '');
  const errMsg = String((err && err.message) || '');
  return errCode === SQL_STATE.UNIQUE_VIOLATION ||
    /UNIQUE constraint failed|duplicate key/iu.test(errMsg);
}

function isRecoverableSingleRowError(err, presenceCheck, sawAmbiguousOutcome) {
  if (isTransientProvisioningError(err)) return true;
  if (presenceCheck === null) return false;
  if (isAmbiguousWriteOutcomeError(err)) return true;
  return sawAmbiguousOutcome && isUniqueConstraintError(err);
}

async function insertSingleRowIdempotently(
  executeSql, param, tableSql, vals,
  maxAttempts = DEFAULT_RETRY_ATTEMPTS, delayMs = DEFAULT_RETRY_DELAY_MS,
) {
  const presenceCheck = buildSingleRowPresenceCheck(param, tableSql, vals);
  const pList = vals.map((_, idx) => param(idx + 1));
  const rowSql = `${tableSql} VALUES (${pList.join(', ')})`;
  let sawAmbiguousOutcome = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (presenceCheck) {
        const countRes = await executeSql(presenceCheck.sql, presenceCheck.params);
        if (extractRowCount(countRes) > 0) return;
      }
      await executeSql(rowSql, vals);
      return;
    } catch (err) {
      if (presenceCheck !== null && isAmbiguousWriteOutcomeError(err)) {
        sawAmbiguousOutcome = true;
      }
      const recoverable = isRecoverableSingleRowError(err, presenceCheck, sawAmbiguousOutcome);
      if (!recoverable || attempt === maxAttempts) throw err;
      await sleepDelayMs(delayMs);
    }
  }
}

function estimateRowParamBytes(vals) {
  let bytes = 0;
  for (let i = 0; i < vals.length; i += 1) {
    const val = vals[i];
    if (typeof val === 'string') bytes += Buffer.byteLength(val, 'utf8') + 8;
    else if (val === null || val === undefined) bytes += 4;
    else bytes += 24;
  }
  return bytes;
}

function takeNextInsertBatch(rows, startOffset, toVals) {
  const batchRows = [];
  const batchVals = [];
  let paramCount = 0;
  let paramBytes = 0;
  let offset = startOffset;
  while (offset < rows.length && batchRows.length < INSERT_BATCH_SIZE) {
    const vals = toVals(rows[offset]);
    const rowBytes = estimateRowParamBytes(vals);
    const exceedsParams = paramCount + vals.length > MAX_INSERT_PARAMS_PER_STATEMENT;
    const exceedsBytes = paramBytes + rowBytes > MAX_INSERT_PARAM_BYTES_PER_STATEMENT;
    if (batchRows.length > 0 && (exceedsParams || exceedsBytes)) break;
    batchRows.push(rows[offset]);
    batchVals.push(vals);
    paramCount += vals.length;
    paramBytes += rowBytes;
    offset += 1;
  }
  return {batchRows, batchVals, nextOffset: offset};
}

function buildBatchedInsertQueryFromVals(batchVals, param, tableSql) {
  let pIdx = 1;
  const tuples = [];
  const params = [];
  for (let i = 0; i < batchVals.length; i += 1) {
    const vals = batchVals[i];
    const pList = [];
    for (let c = 0; c < vals.length; c += 1) {
      pList.push(param(pIdx));
      pIdx += 1;
      params.push(vals[c]);
    }
    tuples.push(`(${pList.join(', ')})`);
  }
  return {batchSql: `${tableSql} VALUES ${tuples.join(', ')}`, params};
}

// Definitive server-typed pre-commit refusal codes guaranteed by PG wire
// (pgwire-transaction-outcome.js + pgwire-result-mapper.js) to be emitted ONLY
// when the commit point was never reached. Error-message matching alone must
// NEVER authorize retrying a multi-row INSERT batch.
const DEFINITIVE_PRE_COMMIT_BATCH_SQLSTATES = new Set([
  '40001', // serialization_failure (pre-commit write/prepare conflict)
  '55P03', // lock_not_available (topology_transition_active / lock / provisioning pending)
  '57P03', // cannot_connect_now (provisioning_unavailable / formation_pending)
]);
const DEFINITIVE_PRE_COMMIT_ENGINE_ERROR_CODES = new Set([
  'STALE_PARTITION_EPOCH',
  'PARTITION_EPOCH_EVIDENCE_DEFERRED',
  'TOPOLOGY_TRANSITION_ACTIVE',
  'LOCK_NOT_AVAILABLE',
  'PROVISIONING_UNAVAILABLE',
  'FORMATION_PENDING',
  'TRANSACTION_CONFLICT',
  'WRITE_CONFLICT',
]);

function isDefinitivePreCommitBatchRetryableError(err) {
  if (!err || typeof err !== 'object' || isAmbiguousWriteOutcomeError(err)) {
    return false;
  }
  if (err.committed === true || err.commitPointReached === true) {
    return false;
  }
  const sqlState = String(err.sqlState || err.code || '');
  if (DEFINITIVE_PRE_COMMIT_BATCH_SQLSTATES.has(sqlState)) {
    return true;
  }
  const engineCode = String(err.errorCode || '');
  return DEFINITIVE_PRE_COMMIT_ENGINE_ERROR_CODES.has(engineCode);
}

async function executeBatchedInsertWithRetry(executeSql, batchSql, params) {
  let lastBatchErr = null;
  for (let attempt = 1; attempt <= INSERT_BATCH_TRANSIENT_RETRIES; attempt += 1) {
    try {
      await executeSql(batchSql, params);
      return null;
    } catch (batchErr) {
      lastBatchErr = batchErr;
      if (!isDefinitivePreCommitBatchRetryableError(batchErr)) {
        return lastBatchErr;
      }
      if (attempt < INSERT_BATCH_TRANSIENT_RETRIES) {
        await sleepDelayMs(DEFAULT_RETRY_DELAY_MS);
      }
    }
  }
  return lastBatchErr;
}

async function insertBatchedScenarioBRows(
  executeSql, param, tableSql, rows, toVals, onRow = null,
) {
  let offset = 0;
  while (offset < rows.length) {
    const {batchRows, batchVals, nextOffset} = takeNextInsertBatch(rows, offset, toVals);
    offset = nextOffset;
    const {batchSql, params} = buildBatchedInsertQueryFromVals(batchVals, param, tableSql);
    const batchErr = await executeBatchedInsertWithRetry(executeSql, batchSql, params);
    if (batchErr !== null) {
      if (!isTransientProvisioningError(batchErr) && !isAmbiguousWriteOutcomeError(batchErr)) {
        throw batchErr;
      }
      await sleepDelayMs(DEFAULT_RETRY_DELAY_MS);
      for (let i = 0; i < batchVals.length; i += 1) {
        await insertSingleRowIdempotently(executeSql, param, tableSql, batchVals[i]);
      }
    }
    if (onRow) {
      for (let i = 0; i < batchRows.length; i += 1) await onRow(batchRows[i]);
    }
  }
}

function deployLagrangeScenarioBServices(options = {}) {
  return deployLagrangeScenarioBServicesCore({
    compileService: compileScenarioBRiskDecisionService,
    ...options,
  });
}

function deployAndAwaitLagrangeHttpServices(
  executeSql, extractRowsArray, createTypedError, httpClients, options = {},
) {
  return deployAndAwaitLagrangeHttpServicesCore(
    executeSql,
    extractRowsArray,
    createTypedError,
    httpClients,
    {
      compileService: compileScenarioBRiskDecisionService,
      ...options,
    },
  );
}

export {
  SCENARIO_B_DEPLOY_ERROR_CODE,
  SCENARIO_B_RISK_CALL_BINDINGS,
  SCENARIO_B_RISK_SERVICE_NAMES,
  SCENARIO_B_SERVICE_DEPLOY_PHASE,
  STAGE_DESCRIPTOR_BY_BINDING,
  STAGE_PARTIAL_SCHEMA,
  awaitScenarioBBindingPlacement,
  compileScenarioBRiskDecisionService,
  deployAndAwaitLagrangeHttpServices,
  deployLagrangeScenarioBServices,
  ensureLagrangeScenarioBTable,
  executeWithProvisioningRetry,
  insertBatchedScenarioBRows,
  isTransientProvisioningError,
  seedPartitionedDatasetShards,
  sha256Prefixed,
  verifyRetainedScenarioBServices,
  verifyScenarioBHttpAndCallIngress,
};
