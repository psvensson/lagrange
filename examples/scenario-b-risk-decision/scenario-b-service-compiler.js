/**
 * Scenario B (`tidb-distributed-risk-decision`) service compilation,
 * deployment record generation, stage descriptor contract, and partitioned
 * SQLite shard seeding owner.
 */

import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import Database from 'better-sqlite3';

import {
  canonicalJson,
  deriveTenantPackageId,
  sha256Json,
} from '../../src/control-plane/owners/service-install-catalog-contract.js';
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

const SERVICE_WORLD_V2 = 'service-cell-v2';
const SHA256_ALGORITHM = 'sha256';
const HEX_ENCODING = 'hex';
const TEMP_BUILD_PREFIX = 'lagrange-scenario-b-service-';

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

const LAGRANGE_DEPLOY_SERVICE_ORDER = Object.freeze([
  'related-account-risk', 'device-risk', 'merchant-risk', 'account-risk',
]);

const ALL_SCENARIO_B_CALL_BINDING_NAMES = Object.freeze(
  Object.values(SCENARIO_B_RISK_CALL_BINDINGS).sort(),
);

const INSERT_BATCH_SIZE = 64;
const CREATE_TABLE_NAME_RE = /^\s*CREATE\s+TABLE\s+([A-Za-z0-9_]+)/iu;
const INSERT_TABLE_COLS_RE = /^\s*INSERT\s+INTO\s+([A-Za-z0-9_]+)\s*\(([^)]+)\)/iu;
const EVENT_TABLE_ENTITY_COLS = Object.freeze({
  account_events: 'account_id',
  device_events: 'device_id',
  merchant_events: 'merchant_id',
  related_account_events: 'related_account_id',
});
const TRANSIENT_DDL_INSERT_RE =
  /Schema provisioning remains active|No partitions available|Partition service not found|not routable|Distributed operation failed due to participant failures|timed out|timeout|not leader|Leader is not ready|HOST_CELL_UNAVAILABLE|CALL_BINDING_NOT_FOUND|CALL_INVOCATION_DEADLINE_EXCEEDED|binding.*not found|service lifecycle command failed|Call Binding has no ready Cell|Call target moved|Call Cell transport failed|Call invocation|durable binding state|HTTP POST \/risk\/decision failed \(50[234]\)|target_unavailable|deadline_exhausted|projection wait ended|cannot yet answer it visible|query_admission_deferred|authoritative_row_source_unavailable|control_plane_pressure_degraded|Outbound queue for node|No connection to node|Connection to node|No handler registered for address|Cache update not observed for|stale partition epoch|topology_transition_active|serving admission fenced/iu;

function sleepDelayMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isTransientProvisioningError(err) {
  const errCode = String((err && err.code) || '');
  const errMsg = String((err && err.message) || '');
  return errCode === '55P03' || errCode === '57P03' || errCode === '40001' ||
    errCode === '53300' || TRANSIENT_DDL_INSERT_RE.test(errMsg);
}

// Separate from isTransientProvisioningError so non-idempotent DDL/service calls
// never blindly retry PostgreSQL 08007 (transaction_resolution_unknown).
function isAmbiguousWriteOutcomeError(err) {
  const errCode = String((err && (err.code || err.sqlState)) || '');
  const errMsg = String((err && err.message) || '');
  return errCode === '08007' || /outcome is unknown/iu.test(errMsg);
}

async function createServiceBindingsOverPgWire(executeSql, activeBindings, packageId) {
  for (const binding of activeBindings) {
    const baseBudgets = binding.budgets || {};
    const effectiveBudgets = {
      ...baseBudgets,
      context_bytes: Math.max(Number(baseBudgets.context_bytes) || 0, 262_144),
      cpu_time_ms: Math.max(Number(baseBudgets.cpu_time_ms) || 0, 10_000),
      output_bytes: Math.max(Number(baseBudgets.output_bytes) || 0, 262_144),
      wall_time_ms: Math.max(Number(baseBudgets.wall_time_ms) || 0, 90_000),
    };
    await executeWithProvisioningRetry(() => executeSql('CREATE BINDING $1', [JSON.stringify({
      budgets: effectiveBudgets,
      name: binding.name,
      schema_version: binding.schema_version,
      source: binding.source,
      target: {...binding.target, package_id: packageId},
    })]), 60, 500, `create-binding:${binding.name}`);
  }
}

async function configureServiceAccessPoliciesOverPgWire(executeSql, pkg, activeBindings) {
  const activeBindingNames = new Set(activeBindings.map((b) => b.name));
  const policied = new Set();
  for (const policy of pkg.records.accessPolicies) {
    if (!activeBindingNames.has(policy.binding_name)) continue;
    const filteredCalls = Array.isArray(policy.calls) ?
      policy.calls.filter((c) => ALL_SCENARIO_B_CALL_BINDING_NAMES.includes(c.binding)) : [];
    await executeWithProvisioningRetry(() => executeSql('CONFIGURE SERVICE ACCESS $1', [
      JSON.stringify({...policy, calls: filteredCalls}),
    ]), 60, 500, `configure-access:${policy.binding_name}`);
    policied.add(policy.binding_name);
  }
  for (const binding of activeBindings) {
    if (policied.has(binding.name)) continue;
    const kind = binding.source && binding.source.kind;
    if (kind !== 'request' && kind !== 'call') continue;
    const calls = kind === 'request' ? [] : ALL_SCENARIO_B_CALL_BINDING_NAMES
      .map((b) => ({binding: b}));
    await executeWithProvisioningRetry(() => executeSql('CONFIGURE SERVICE ACCESS $1', [
      JSON.stringify({binding_name: binding.name, calls, schema_version: 2, tables: []}),
    ]), 60, 500, `configure-${kind}-access:${binding.name}`);
  }
}

async function deployLagrangeServicePackageOverPgWire(
  executeSql, extractRowsArray, compiled, serviceName, shouldPublishArtifact = true,
) {
  const pkg = compiled.packages[serviceName];
  const manifest = pkg.records.manifest;
  const manifestDigest = sha256Json(canonicalJson(manifest));
  if (shouldPublishArtifact) {
    const componentBytes = Buffer.from(compiled.componentBytes);
    const payloadDigest = `sha256:${createHash(SHA256_ALGORITHM).update(componentBytes).digest(HEX_ENCODING)}`;
    await executeWithProvisioningRetry(() => executeSql('PUBLISH SERVICE ARTIFACT $1', [JSON.stringify({
      artifact_digest: compiled.artifactDigest,
      bytes: componentBytes.toString('base64'),
      manifest,
      media_type: (manifest.artifact && manifest.artifact.media_type) || 'application/wasm',
      payload_digest: payloadDigest,
      total_size: componentBytes.byteLength,
    })]));
  }
  const installed = await executeWithProvisioningRetry(() => executeSql('INSTALL SERVICE $1', [JSON.stringify({
    config: {},
    idempotency_key: `scenario-b-install-${serviceName}`,
    manifest,
  })]));
  const firstInstalled = extractRowsArray(installed)[0];
  const packageId = (firstInstalled && firstInstalled.package_id) ||
    deriveTenantPackageId(manifest, 'default');
  const activeBindings = pkg.records.bindings.filter((binding) =>
    binding.source && binding.source.kind === 'request' ?
      serviceName === 'account-risk' :
      ALL_SCENARIO_B_CALL_BINDING_NAMES.includes(binding.name),
  );
  await createServiceBindingsOverPgWire(executeSql, activeBindings, packageId);
  await configureServiceAccessPoliciesOverPgWire(executeSql, pkg, activeBindings);
  return {artifactDigest: compiled.artifactDigest, manifestDigest, packageId, serviceName};
}

async function awaitHttpClientHealth(httpClient, maxAttempts = 120, delayMs = 500) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await httpClient.getJson('/risk/health');
      if (res?.json?.ok === true) return;
      lastError = new Error(`Unhealthy /risk/health response: ${JSON.stringify(res?.json)}`);
    } catch (err) {
      lastError = err;
    }
    if (attempt < maxAttempts) await sleepDelayMs(delayMs);
  }
  throw lastError || new Error('Unhealthy /risk/health response');
}

const CALL_WARMUP_SPECS = Object.freeze([
  ['related-account-risk--call--evaluate-related-account', 'relatedAccountId'],
  ['device-risk--call--evaluate-device', 'deviceId'],
  ['merchant-risk--call--evaluate-merchant', 'merchantId'],
  ['account-risk--call--evaluate-account', 'accountId'],
]);

function isMissingTableError(err) {
  const errCode = String((err && err.code) || '');
  const errMsg = String((err && err.message) || '');
  return errCode === '42P01' || /no such table|table.*not found|does not exist/iu.test(errMsg);
}

async function awaitScenarioBBindingPlacement(executeSql, extractRowsArray, httpClients, o = {}) {
  const target = 5 * Math.min(3, Math.max(1, httpClients.length));
  const maxAtt = Number.isInteger(o.placementMaxAttempts) && o.placementMaxAttempts > 0 ?
    o.placementMaxAttempts : 180;
  const pollMs = Number.isInteger(o.placementPollDelayMs) ? o.placementPollDelayMs : 500;
  const settleMs = Number.isInteger(o.placementSettleDelayMs) ? o.placementSettleDelayMs : 2000;
  let lastError = null;
  let lastActiveCount = null;
  for (let attempt = 1; attempt <= maxAtt; attempt += 1) {
    try {
      const res = await executeSql(
        'SELECT COUNT(*) AS active_count FROM services WHERE service_type = \'runtime_service\' ' +
          'AND status = \'active\' AND service_id LIKE \'binding-service-%\'', [],
      );
      const rows = extractRowsArray(res);
      if (rows.length === 0 || !rows[0] || rows[0].active_count === undefined) return;
      lastError = null;
      lastActiveCount = Number(rows[0].active_count);
      if (lastActiveCount >= target) {
        if (settleMs > 0) await sleepDelayMs(settleMs);
        return;
      }
    } catch (err) {
      if (isMissingTableError(err)) return;
      if (!isTransientProvisioningError(err) || attempt === maxAtt) throw err;
      lastError = err;
    }
    if (attempt < maxAtt && pollMs > 0) await sleepDelayMs(pollMs);
  }
  if (lastError) throw lastError;
  if (lastActiveCount !== null && !(lastActiveCount >= target)) {
    throw new Error(`Binding placement timed out: ${lastActiveCount}/${target} active`);
  }
}

function resolvePrewarmProfileId(options) {
  return typeof options?.profileId === 'string' && options.profileId.length > 0 ?
    options.profileId :
    'b0-smoke';
}

function invokePrewarmCall(executeSql, bindingName, paramName, k) {
  let callAttempt = 0;
  return executeWithProvisioningRetry(() => executeSql('CALL BINDING $1', [JSON.stringify({
    arguments: {[paramName]: `__prewarm_${k}__`},
    idempotency_key: `prewarm-${bindingName}-${k}-a${callAttempt += 1}`,
    name: bindingName, schema_version: 2,
  })]), 120, 500, `prewarm:${bindingName}:${k}`);
}

function invokePrewarmHttpDecision(hc, idx, slot, sampleAccountId, prewarmProfileId) {
  let httpAttempt = 0;
  return executeWithProvisioningRetry(() => {
    httpAttempt += 1;
    const reqId = `prewarm-http-${idx}-s${slot}-a${httpAttempt}`;
    return hc.postJson('/risk/decision', {
      accountId: sampleAccountId,
      amountCents: 1500,
      profileId: prewarmProfileId,
      requestId: reqId,
      workloadVersion: 'scenario-b-dynamic-investigation-v2',
    }, {'idempotency-key': reqId});
  }, 60, 500, `prewarm-http:${idx}:${slot}`);
}

async function prewarmScenarioBCallBindings(
  executeSql, extractRowsArray, httpClients, options = {},
) {
  if (!Array.isArray(httpClients) || typeof httpClients[0]?.postJson !== 'function') return;
  await awaitScenarioBBindingPlacement(executeSql, extractRowsArray, httpClients, options);
  for (const [bindingName, paramName] of CALL_WARMUP_SPECS) {
    await Promise.all([
      invokePrewarmCall(executeSql, bindingName, paramName, 0),
      invokePrewarmCall(executeSql, bindingName, paramName, 1),
    ]);
    await invokePrewarmCall(executeSql, bindingName, paramName, 2);
  }
  if (httpClients.length > 1) {
    const accRows = extractRowsArray(
      await executeWithProvisioningRetry(
        () => executeSql(
          'SELECT account_id FROM accounts ORDER BY account_id ASC LIMIT 1',
          [],
        ),
        60,
        500,
        'prewarm-select-account',
      ),
    );
    const sampleAccountId =
      typeof accRows[0]?.account_id === 'string' && accRows[0].account_id.length > 0 ?
        accRows[0].account_id :
        'acc-1';
    const prewarmProfileId = resolvePrewarmProfileId(options);
    for (let idx = 0; idx < httpClients.length; idx += 1) {
      const hc = httpClients[idx];
      await Promise.all([
        invokePrewarmHttpDecision(hc, idx, 0, sampleAccountId, prewarmProfileId),
        invokePrewarmHttpDecision(hc, idx, 1, sampleAccountId, prewarmProfileId),
      ]);
    }
  }
}

async function deployAndAwaitLagrangeHttpServices(
  executeSql, extractRowsArray, createTypedError, httpClients, options = {},
) {
  try {
    const compiled = await compileScenarioBRiskDecisionService();
    let accountRegistration = null;
    for (let i = 0; i < LAGRANGE_DEPLOY_SERVICE_ORDER.length; i += 1) {
      const serviceName = LAGRANGE_DEPLOY_SERVICE_ORDER[i];
      const reg = await deployLagrangeServicePackageOverPgWire(
        executeSql, extractRowsArray, compiled, serviceName, i === 0,
      );
      if (serviceName === 'account-risk') accountRegistration = reg;
    }
    for (const httpClient of httpClients) {
      await awaitHttpClientHealth(httpClient);
    }
    await prewarmScenarioBCallBindings(executeSql, extractRowsArray, httpClients, options);
    return accountRegistration;
  } catch (err) {
    throw createTypedError(
      'COMPILED_RISK_SERVICE_MISSING',
      `Lagrange compiled service deployment / HTTP health check failed: ${String(err?.message || err)}`,
    );
  }
}

async function executeWithProvisioningRetry(fn, maxAttempts = 60, delayMs = 500, label = '') {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransientProvisioningError(err) || attempt === maxAttempts) {
        if (label && err && typeof err === 'object') err.message = `[${label}] ${err.message}`;
        throw err;
      }
      await sleepDelayMs(delayMs);
    }
  }
  return null;
}

async function ensureLagrangeScenarioBTable(executeSql, ddl) {
  const m = CREATE_TABLE_NAME_RE.exec(ddl);
  if (!m) return;
  const tableName = m[1];
  const checkTableExists = async () => {
    try {
      await executeWithProvisioningRetry(
        () => executeSql(`SELECT COUNT(*) AS row_count FROM ${tableName}`, []),
        60,
        500,
        `check-table:${tableName}`,
      );
      return true;
    } catch (err) {
      const errCode = String(err?.code || '');
      const errMsg = String(err?.message || '');
      if (errCode === '42P01' || /table.*not found|does not exist|no such table/iu.test(errMsg)) {
        return false;
      }
      throw err;
    }
  };
  if (await checkTableExists()) {
    await executeWithProvisioningRetry(
      () => executeSql(`TRUNCATE TABLE ${tableName}`, []),
      60,
      500,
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
        if (errCode === '42P07' || /already exists/iu.test(errMsg)) {
          return;
        }
        if (errCode === '55P03') {
          await executeWithProvisioningRetry(
            () => executeSql(`SELECT COUNT(*) AS row_count FROM ${tableName}`, []),
            60,
            500,
            `await-table:${tableName}`,
          );
          return;
        }
        throw err;
      }
    },
    60,
    500,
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
  return errCode === '23505' || /UNIQUE constraint failed|duplicate key/iu.test(errMsg);
}

async function insertSingleRowIdempotently(
  executeSql, param, tableSql, vals, maxAttempts = 60, delayMs = 500,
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
      const ambiguous = presenceCheck !== null && isAmbiguousWriteOutcomeError(err);
      if (ambiguous) sawAmbiguousOutcome = true;
      const postAmbiguousUnique =
        presenceCheck !== null && sawAmbiguousOutcome && isUniqueConstraintError(err);
      const recoverable = isTransientProvisioningError(err) || ambiguous || postAmbiguousUnique;
      if (!recoverable || attempt === maxAttempts) throw err;
      await sleepDelayMs(delayMs);
    }
  }
}

function buildBatchedInsertQuery(batch, param, tableSql, toVals) {
  let pIdx = 1;
  const tuples = [];
  const params = [];
  for (let i = 0; i < batch.length; i += 1) {
    const vals = toVals(batch[i]);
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

async function insertBatchedScenarioBRows(
  executeSql, param, tableSql, rows, toVals, onRow = null,
) {
  for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + INSERT_BATCH_SIZE);
    const {batchSql, params} = buildBatchedInsertQuery(batch, param, tableSql, toVals);
    try {
      await executeSql(batchSql, params);
    } catch (batchErr) {
      if (!isTransientProvisioningError(batchErr) && !isAmbiguousWriteOutcomeError(batchErr)) {
        throw batchErr;
      }
      await sleepDelayMs(500);
      for (let i = 0; i < batch.length; i += 1) {
        await insertSingleRowIdempotently(executeSql, param, tableSql, toVals(batch[i]));
      }
    }
    if (onRow) {
      for (let i = 0; i < batch.length; i += 1) await onRow(batch[i]);
    }
  }
}

export {
  SCENARIO_B_RISK_CALL_BINDINGS,
  SCENARIO_B_RISK_SERVICE_NAMES,
  STAGE_DESCRIPTOR_BY_BINDING,
  STAGE_PARTIAL_SCHEMA,
  compileScenarioBRiskDecisionService,
  deployAndAwaitLagrangeHttpServices,
  ensureLagrangeScenarioBTable,
  insertBatchedScenarioBRows,
  seedPartitionedDatasetShards,
  sha256Prefixed,
};
