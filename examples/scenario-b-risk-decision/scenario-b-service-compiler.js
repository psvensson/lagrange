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

  for (let i = 0; i < tables.accountEvents.length; i += 1) {
    const r = tables.accountEvents[i];
    insertAccount[i % shardCount].run(
      r.eventId, r.accountId, r.amountCents, r.riskPoints,
      r.flagged, r.crossEntityAlert, r.payloadChecksum ?? 0, r.eventPayload ?? '', r.byteSize,
    );
  }
  for (let i = 0; i < tables.merchantEvents.length; i += 1) {
    const r = tables.merchantEvents[i];
    insertMerchant[i % shardCount].run(
      r.eventId, r.merchantId, r.amountCents, r.riskPoints, r.chargebackFlag,
      r.payloadChecksum ?? 0, r.eventPayload ?? '', r.byteSize,
    );
  }
  for (let i = 0; i < tables.deviceEvents.length; i += 1) {
    const r = tables.deviceEvents[i];
    insertDevice[i % shardCount].run(
      r.eventId, r.deviceId, r.riskPoints, r.failedAuthCount,
      r.payloadChecksum ?? 0, r.eventPayload ?? '', r.byteSize,
    );
  }
  for (let i = 0; i < tables.relatedAccountEvents.length; i += 1) {
    const r = tables.relatedAccountEvents[i];
    insertRelated[i % shardCount].run(
      r.eventId, r.relatedAccountId, r.riskPoints, r.flagged,
      r.payloadChecksum ?? 0, r.eventPayload ?? '', r.byteSize,
    );
  }
  return shardDbs;
}

export {
  SCENARIO_B_RISK_CALL_BINDINGS,
  SCENARIO_B_RISK_SERVICE_NAMES,
  STAGE_DESCRIPTOR_BY_BINDING,
  STAGE_PARTIAL_SCHEMA,
  compileScenarioBRiskDecisionService,
  seedPartitionedDatasetShards,
  sha256Prefixed,
};
