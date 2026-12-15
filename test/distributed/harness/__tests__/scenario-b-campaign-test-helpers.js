import {createHash} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import {
  SCENARIO_B_RISK_CALL_BINDINGS,
} from '../../../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';
import {
  compileScenarioBRiskDecisionService,
  createScenarioBCompiledServiceHarness,
} from '../../../../examples/scenario-b-risk-decision/scenario-b-service-harness.js';
import {
  deriveRequestServiceDefinitionId,
} from '../../../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {CLAIM_KIND} from '../benchmark-claim-admission.js';
import {
  buildFixtureRun,
  composeFixtureRunFromDriverOutput,
  sealFixtureRun,
} from '../comparative-benchmark-fixtures.js';
import {
  BENCHMARK_SCENARIO,
  CLOSURE_STATUS,
  EXECUTION_TARGET,
  RAW_OBSERVATION_SCHEMA,
  RAW_RECORD_TYPE,
  READINESS_STATE,
  STORAGE_KIND,
  computeRunObservationsDigest,
  validateCampaignHeader,
  validateRunRecord,
} from '../raw-observation-record.js';
import {executeBenchmarkWorkload} from '../real-product-workload-drivers.js';
import {
  SCENARIO_B_EXECUTION_MODE,
  SCENARIO_B_TARGET_ID,
  getScenarioBConfiguration,
} from '../scenario-b-configuration-registry.js';
import {
  executeDynamicInvestigationWorkflow,
  verifyAndAggregateV2StageRows,
} from '../scenario-b-dynamic-investigation-oracle.js';
import {generateScenarioBRiskDataset} from '../scenario-b-risk-dataset.js';
import {computeScenarioBStageReductionFromAggregates} from '../scenario-b-risk-oracle.js';
import {
  SCENARIO_B_STAGE_PUSHDOWN_SQL,
  SCENARIO_B_STAGE_ROWS_SQL,
} from '../../scenarios/tidb-scenario-b-decision-journey.js';
import {
  FAKE_PRODUCT_FAULT,
  createFakeOltpProduct,
  startLocalResp2ValkeyServer,
} from './real-product-workload-driver-fake-product.js';

const arrayFind = Function.call.bind(Array.prototype.find);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayPush = Function.call.bind(Array.prototype.push);
const regexpExec = Function.call.bind(RegExp.prototype.exec);
const regexpTest = Function.call.bind(RegExp.prototype.test);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringToUpperCase = Function.call.bind(String.prototype.toUpperCase);
const stringTrim = Function.call.bind(String.prototype.trim);

export const ENDPOINT = Object.freeze({host: '10.0.0.1', port: 5432});
const CREDENTIALS = Object.freeze({user: 'bench', password: 'bench', database: 'bench'});
const SWEEP_DIGEST = '12345678'.repeat(8);
const GENUINE_GIT_COMMIT = '8039e45f2ad8314239ed8c67c9883ebb8b47ec9f';
const GENUINE_MANIFEST_DIGEST =
  `sha256:${createHash('sha256').update('manifest-v2').digest('hex')}`;

export const SUFFICIENT_SCENARIO_B_WORKLOAD = Object.freeze({
  profileId: 'smoke', seed: 20261030, workers: 2,
  warmupOperationsPerWorker: 2, measurementOperationsPerWorker: 50,
  targetGraphShape: 'fan-out',
});

const FAST_SCENARIO_B_WORKLOAD = Object.freeze({
  profileId: 'smoke', seed: 20261030, workers: 2,
  warmupOperationsPerWorker: 1, measurementOperationsPerWorker: 4,
  targetGraphShape: 'aggregate-mix',
});

let compiledRiskService = null;
export async function ensureCompiledRiskService() {
  if (!compiledRiskService) compiledRiskService = await compileScenarioBRiskDecisionService();
  return compiledRiskService;
}

function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

function bindPgPlaceholdersToSqlite(sql, parameters = []) {
  const boundValues = [];
  const sqliteSql = stringReplace(String(sql), /\$(\d+)/gu, (_match, idxText) => {
    const idx = Number(idxText) - 1;
    arrayPush(boundValues, parameters[idx]);
    return '?';
  });
  return {sqliteSql, finalParams: boundValues.length > 0 ? boundValues : parameters};
}

function reduceStageFromSqliteDb(db, stageName, entityId) {
  const row = db.prepare(SCENARIO_B_STAGE_PUSHDOWN_SQL[stageName].mysql).get(entityId) || {};
  return computeScenarioBStageReductionFromAggregates({
    stageName, entityId,
    rowsScanned: Number(row.rows_scanned ?? 0),
    bytesScanned: Number(row.bytes_scanned ?? 0),
    sumAmountCents: Number(row.sum_amount_cents ?? 0),
    sumRiskPoints: Number(row.sum_risk_points ?? 0),
    flaggedCount: Number(row.flagged_count ?? 0),
    crossEntityAlertCount: Number(row.cross_entity_alert_count ?? 0),
  });
}

function evaluateSqliteStoredDecisionFunction(db, parameters = []) {
  const [requestId, accountId, merchantId, deviceId, relatedAccountId] = parameters;
  const accountStage = reduceStageFromSqliteDb(db, 'account', accountId);
  let actualGraphShape;
  let stages;
  if (accountStage.scoreBps < 1000) {
    actualGraphShape = 'local-only';
    stages = [accountStage];
  } else if (accountStage.scoreBps >= 5000 && accountStage.crossEntityAlertCount > 0) {
    actualGraphShape = 'fan-out';
    stages = [
      accountStage,
      reduceStageFromSqliteDb(db, 'merchant', merchantId),
      reduceStageFromSqliteDb(db, 'device', deviceId),
      reduceStageFromSqliteDb(db, 'related-account', relatedAccountId),
    ];
  } else {
    const merchantStage = reduceStageFromSqliteDb(db, 'merchant', merchantId);
    if (merchantStage.scoreBps >= 2000) {
      actualGraphShape = 'sequential';
      stages = [accountStage, merchantStage, reduceStageFromSqliteDb(db, 'device', deviceId)];
    } else {
      actualGraphShape = 'one-remote-stage';
      stages = [accountStage, merchantStage];
    }
  }
  return {
    rows: [{decision_json: JSON.stringify({requestId, actualGraphShape, stages})}],
    rowCount: 1, command: 'SELECT',
  };
}

function buildSqliteLogicalCdcChanges(db) {
  const eventTables = [
    'account_events', 'merchant_events', 'device_events', 'related_account_events',
  ];
  const rows = [];
  for (const tbl of eventTables) {
    const tblRows = db.prepare(`SELECT * FROM ${tbl} ORDER BY event_id ASC`).all();
    for (const r of tblRows) {
      const cols = arrayJoin(
        arrayMap(Object.entries(r), ([k, v]) =>
          (typeof v === 'number' ? `${k}[integer]:${v}` : `${k}[text]:'${String(v)}'`),
        ),
        ' ',
      );
      rows.push({lsn: '0/16B4000', xid: '1001', data: `table public.${tbl}: INSERT: ${cols}`});
    }
  }
  return {rows, rowCount: rows.length, command: 'SELECT'};
}

function computeSqliteDatabaseBytes(db) {
  const pageCount = Number(db.pragma('page_count', {simple: true}) || 1);
  const pageSize = Number(db.pragma('page_size', {simple: true}) || 4096);
  const totalBytes = pageCount * pageSize;
  return {
    rows: [{physical_bytes: totalBytes, total_bytes: totalBytes}],
    rowCount: 1, command: 'SELECT',
  };
}

async function evaluateSqliteV2StoredDecisionFunction(db, params) {
  const [
    requestId, accountId, amountCents,
    maxInvestigationDepth, maxChildCallsPerStage, maxTotalChildCalls, timeCutoffEpochSeconds,
  ] = params;
  const profileConfig = {
    maxChildCallsPerStage: Number(maxChildCallsPerStage),
    maxInvestigationDepth: Number(maxInvestigationDepth),
    maxTotalChildCalls: Number(maxTotalChildCalls),
    timeCutoffEpochSeconds: Number(timeCutoffEpochSeconds),
  };
  const {decision} = await executeDynamicInvestigationWorkflow({
    profileConfig,
    readStageWithLinks: async (stageName, entityId, slotIndex = 0, cutoffSec) => {
      const sql = SCENARIO_B_STAGE_ROWS_SQL[stageName].mysql;
      const rows = db.prepare(sql).all(entityId);
      const reduced = verifyAndAggregateV2StageRows(stageName, entityId, rows, cutoffSec);
      return {
        discoveredLinks: reduced.discoveredLinks,
        span: {entityId, slotIndex, stageName},
        stage: reduced.stage,
      };
    },
    request: {
      accountId,
      amountCents: Number(amountCents),
      requestId,
      workloadVersion: 'scenario-b-dynamic-investigation-v2',
    },
  });
  return {
    rows: [{decision_json: JSON.stringify(decision)}],
    rowCount: 1, command: 'SELECT',
  };
}

const SQLITE_CLUSTER_NODE_IDS = Object.freeze(['node-1', 'node-2', 'node-3']);

const CALL_BINDING_STAGE_MAP = Object.freeze({
  [SCENARIO_B_RISK_CALL_BINDINGS.account]: Object.freeze({
    stageName: 'account', paramName: 'accountId',
  }),
  [SCENARIO_B_RISK_CALL_BINDINGS.merchant]: Object.freeze({
    stageName: 'merchant', paramName: 'merchantId',
  }),
  [SCENARIO_B_RISK_CALL_BINDINGS.device]: Object.freeze({
    stageName: 'device', paramName: 'deviceId',
  }),
  [SCENARIO_B_RISK_CALL_BINDINGS['related-account']]: Object.freeze({
    stageName: 'related-account', paramName: 'relatedAccountId',
  }),
});

const BUILTIN_META_SERVICE_IDS = Object.freeze([
  'sys-wasm-meta', 'sys-admin-meta', 'sys-postgres-wire',
]);

function initializeSqliteServiceCatalogTables(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS nodes (node_id TEXT PRIMARY KEY, status TEXT, ' +
      'connection_state TEXT);' +
    'CREATE TABLE IF NOT EXISTS service_bindings (binding_id TEXT PRIMARY KEY, ' +
      'binding_name TEXT, binding_version_id TEXT, source_kind TEXT, service_name TEXT);' +
    'CREATE TABLE IF NOT EXISTS service_definitions (service_id TEXT PRIMARY KEY, ' +
      'binding_version_id TEXT, status TEXT);' +
    'CREATE TABLE IF NOT EXISTS services (service_id TEXT PRIMARY KEY, node_id TEXT, ' +
      'status TEXT, service_type TEXT, partition_id TEXT, raft_role TEXT);' +
    'CREATE TABLE IF NOT EXISTS replica_operations (operation_id TEXT PRIMARY KEY, ' +
      'entity_type TEXT, entity_id TEXT, replica_id TEXT, partition_id TEXT, type TEXT, ' +
      'source_node_id TEXT, target_node_id TEXT, workflow_step TEXT, status TEXT, ' +
      'create_admission_state TEXT, error_message TEXT, completed_at INTEGER);' +
    'CREATE TABLE IF NOT EXISTS installed_services (service_name TEXT PRIMARY KEY, ' +
      'package_id TEXT, desired_state TEXT, rollout_state TEXT, readiness_state TEXT, ' +
      'latest_failure_id TEXT);',
  );
  const insertNode = db.prepare(
    'INSERT OR REPLACE INTO nodes (node_id, status, connection_state) VALUES (?, ?, ?)',
  );
  for (const nodeId of SQLITE_CLUSTER_NODE_IDS) {
    insertNode.run(nodeId, 'active', 'ready');
  }
  const insertDef = db.prepare(
    'INSERT OR REPLACE INTO service_definitions (service_id, binding_version_id, status) ' +
      'VALUES (?, NULL, ?)',
  );
  for (const builtinId of BUILTIN_META_SERVICE_IDS) {
    insertDef.run(builtinId, 'active');
  }
  db.prepare(
    'INSERT OR REPLACE INTO services (service_id, node_id, status, service_type, ' +
      'partition_id, raft_role) VALUES (?, ?, ?, ?, NULL, NULL)',
  ).run('sys-postgres-wire-r1', SQLITE_CLUSTER_NODE_IDS[0], 'active', 'runtime_service');
}

function firstNonEmptyString(values, fallback) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).length > 0) {
      return String(value);
    }
  }
  return fallback;
}

function handleSqliteInstallService(db, params) {
  const payload = JSON.parse(String(params?.[0] ?? '{}'));
  const manifest = payload?.manifest ?? {};
  const serviceName = firstNonEmptyString([
    manifest?.service?.name,
    manifest?.service_name,
    manifest?.name,
    payload?.service_name,
    payload?.name,
  ], 'unknown-service');
  const packageId = `service-package-${sha256Hex(`sqlite-pkg:${serviceName}`)}`;
  db.prepare(
    'INSERT OR REPLACE INTO installed_services (service_name, package_id, desired_state, ' +
      'rollout_state, readiness_state, latest_failure_id) VALUES (?, ?, ?, ?, ?, NULL)',
  ).run(serviceName, packageId, 'active', 'converged', 'ready');
  return {rows: [{package_id: packageId}], rowCount: 1, command: 'INSTALL'};
}

function handleSqliteCreateBinding(db, params) {
  const payload = JSON.parse(String(params?.[0] ?? '{}'));
  const bindingName = firstNonEmptyString(
    [payload?.name, payload?.binding_name],
    'unknown-binding',
  );
  const serviceName = firstNonEmptyString(
    [payload?.target?.service_name, payload?.service_name],
    'unknown-service',
  );
  const sourceKind = firstNonEmptyString(
    [payload?.source?.kind, payload?.source_kind],
    'request',
  );
  const bindingId = `binding-${bindingName}`;
  const bindingVersionId = `bv-${bindingName}-v1`;
  const serviceId = deriveRequestServiceDefinitionId(bindingVersionId);
  db.prepare(
    'INSERT OR REPLACE INTO service_bindings (binding_id, binding_name, binding_version_id, ' +
      'source_kind, service_name) VALUES (?, ?, ?, ?, ?)',
  ).run(bindingId, bindingName, bindingVersionId, sourceKind, serviceName);
  db.prepare(
    'INSERT OR REPLACE INTO service_definitions (service_id, binding_version_id, status) ' +
      'VALUES (?, ?, ?)',
  ).run(serviceId, bindingVersionId, 'active');
  const insertSvc = db.prepare(
    'INSERT OR REPLACE INTO services (service_id, node_id, status, service_type, partition_id, ' +
      'raft_role) VALUES (?, ?, ?, ?, NULL, NULL)',
  );
  for (let idx = 0; idx < SQLITE_CLUSTER_NODE_IDS.length; idx += 1) {
    const nodeId = SQLITE_CLUSTER_NODE_IDS[idx];
    insertSvc.run(`${serviceId}-r${idx + 1}`, nodeId, 'active', 'runtime_service');
  }
  return {
    rows: [{
      binding_id: bindingId,
      binding_name: bindingName,
      binding_version_id: bindingVersionId,
      source_kind: sourceKind,
    }],
    rowCount: 1,
    command: 'CREATE',
  };
}

function handleSqliteShowServices(db) {
  const rows = db.prepare(
    'SELECT service_name, desired_state, rollout_state, readiness_state, latest_failure_id ' +
      'FROM installed_services ORDER BY service_name ASC',
  ).all();
  return {rows, rowCount: rows.length, command: 'SHOW'};
}

function handleSqliteCallBinding(db, params) {
  const payload = JSON.parse(String(params?.[0] || '{}'));
  const bindingName = String(payload?.name || '');
  const spec = CALL_BINDING_STAGE_MAP[bindingName];
  if (!spec) {
    throw Object.assign(new Error(`Unknown CALL BINDING "${bindingName}"`), {
      code: 'CALL_BINDING_NOT_FOUND',
    });
  }
  const entityId = String(payload?.arguments?.[spec.paramName] || '');
  const stageResult = reduceStageFromSqliteDb(db, spec.stageName, entityId);
  return {
    rows: [{name: bindingName, result: JSON.stringify(stageResult)}],
    rowCount: 1,
    command: 'CALL',
  };
}

export function handleSqlitePublishArtifact(params, command = 'PUBLISH') {
  const payload = JSON.parse(String(params?.[0] ?? '{}'));
  const isSeal = payload.action === 'seal';
  return {
    command,
    rowCount: 1,
    rows: [{
      action: payload.action,
      already_sealed: false,
      artifact_digest: payload.artifact_digest,
      chunk_count: payload.chunk_count ?? 1,
      chunk_number: payload.chunk_number ?? null,
      manifest_digest: null,
      media_type: payload.media_type || 'application/wasm',
      package_id: null,
      payload_digest: payload.payload_digest,
      sealed_at: isSeal ? '1000' : null,
      state: isSeal ? 'SEALED' : 'UPLOADING',
      tenant_id: CREDENTIALS.database,
      total_size: payload.total_size ?? 1,
    }],
  };
}

const SQLITE_SPECIAL_HANDLERS = [
  [/^PUBLISH\s+SERVICE\b/iu,
    (_db, upper, params) => handleSqlitePublishArtifact(params, upper)],
  [/^INSTALL\s+SERVICE\b/iu,
    (db, _upper, params) => handleSqliteInstallService(db, params)],
  [/^CREATE\s+BINDING\b/iu,
    (db, _upper, params) => handleSqliteCreateBinding(db, params)],
  [/^CONFIGURE\s+SERVICE\b/iu,
    (_db, upper) => ({rows: [{configured: true}], rowCount: 1, command: upper})],
  [/^SHOW\s+SERVICES\b/iu,
    (db) => handleSqliteShowServices(db)],
  [/^CALL\s+BINDING\b/iu,
    (db, _upper, params) => handleSqliteCallBinding(db, params)],
  [/^SELECT\s+create_distributed_(?:table|function)/iu,
    () => ({rows: [{create_distributed_table: ''}], rowCount: 1, command: 'SELECT'})],
  [/^CREATE\s+DATABASE\b/iu,
    () => ({rows: [], rowCount: 0, command: 'CREATE'})],
  [/^CREATE\s+OR\s+REPLACE\s+FUNCTION/iu,
    () => ({rows: [], rowCount: 0, command: 'CREATE'})],
  [/pg_create_logical_replication_slot/iu,
    () => ({
      rows: [{slot_name: 'scenario_b_valkey_cdc', lsn: '0/16B3748'}],
      rowCount: 1, command: 'SELECT',
    })],
  [/pg_logical_slot_get_changes/iu, (db) => buildSqliteLogicalCdcChanges(db)],
  [/pg_drop_replication_slot|pg_replication_slots/iu,
    () => ({rows: [], rowCount: 0, command: 'SELECT'})],
  [/scenario_b_v2_evaluate_risk_decision/iu,
    (db, _upper, params) => evaluateSqliteV2StoredDecisionFunction(db, params)],
  [/scenario_b_evaluate_risk_decision/iu,
    (db, _upper, params) => evaluateSqliteStoredDecisionFunction(db, params)],
  [/pg_total_relation_size|information_schema\.tables/iu,
    (db) => computeSqliteDatabaseBytes(db)],
];

async function executeSqliteSpecialQuery(db, trimmed, upper, parameters) {
  if (upper === 'BEGIN' || upper === 'COMMIT' || upper === 'ROLLBACK') {
    return {rows: [], rowCount: 0, command: upper};
  }
  const matched = arrayFind(SQLITE_SPECIAL_HANDLERS, ([pattern]) => regexpTest(pattern, trimmed));
  return matched ? await matched[1](db, upper, parameters) : null;
}

async function runSqliteStatement(db, sql, parameters = []) {
  const trimmed = stringTrim(String(sql));
  const verbMatch = regexpExec(/^([A-Za-z]+)/u, trimmed);
  const upperVerb = verbMatch ? stringToUpperCase(verbMatch[1]) : 'SELECT';
  const special = await executeSqliteSpecialQuery(db, trimmed, upperVerb, parameters);
  if (special) return special;
  const {sqliteSql, finalParams} = bindPgPlaceholdersToSqlite(trimmed, parameters);
  const stmt = db.prepare(sqliteSql);
  if (stmt.reader) {
    const rows = stmt.all(...finalParams);
    return {rows, rowCount: rows.length, command: upperVerb};
  }
  const info = stmt.run(...finalParams);
  return {rows: [], rowCount: Number(info.changes || 0), command: upperVerb};
}

function createRealSqliteScenarioBProduct({queryDelayMs = 0} = {}) {
  const db = new Database(':memory:');
  initializeSqliteServiceCatalogTables(db);
  let nextConnId = 100;
  const waitDelay = async (sql) => {
    if (queryDelayMs > 0 && /^\s*SELECT\b/iu.test(String(sql))) {
      await new Promise((resolve) => setTimeout(resolve, queryDelayMs));
    }
  };
  const createPgClient = () => {
    nextConnId += 1;
    const pid = nextConnId;
    return {
      processID: pid,
      emulatedProduct: true,
      driverProvenance: 'sqlite-in-memory-contract-double',
      connection: {stream: {destroy() {}}},
      async connect() {},
      async query(sql, params) {
        await waitDelay(sql);
        return runSqliteStatement(db, sql, params);
      },
      async end() {},
    };
  };
  createPgClient.emulatedProduct = true;
  createPgClient.driverProvenance = 'sqlite-in-memory-contract-double';
  const createMysqlConnection = async () => {
    nextConnId += 1;
    const tid = nextConnId;
    const answer = async (sql, params) => {
      await waitDelay(sql);
      const res = await runSqliteStatement(db, sql, params);
      return res.command === 'SELECT' ? [res.rows, []] : [{affectedRows: res.rowCount}, []];
    };
    return {
      threadId: tid,
      emulatedProduct: true,
      driverProvenance: 'sqlite-in-memory-contract-double',
      beginTransaction: async () => ({}),
      commit: async () => ({}),
      rollback: async () => ({}),
      execute: answer,
      query: answer,
      async end() {},
      destroy() {},
    };
  };
  createMysqlConnection.emulatedProduct = true;
  createMysqlConnection.driverProvenance = 'sqlite-in-memory-contract-double';
  return {db, createPgClient, createMysqlConnection, close: () => db.close()};
}

function createStrippedFakeProductWrapper(fakeProduct) {
  return {
    createPgClient: (options) => {
      const inner = fakeProduct.createPgClient(options);
      return {
        processID: inner.processID,
        connect: () => inner.connect(),
        query: (sql, params) => inner.query(sql, params),
        end: () => inner.end(),
      };
    },
    createMysqlConnection: async (options) => {
      const inner = await fakeProduct.createMysqlConnection(options);
      return {
        threadId: inner.threadId,
        beginTransaction: () => inner.beginTransaction(),
        commit: () => inner.commit(),
        rollback: () => inner.rollback(),
        execute: (sql, params) => inner.execute(sql, params),
        query: (sql, params) => inner.query(sql, params),
        end: () => inner.end(),
        destroy: () => inner.destroy(),
      };
    },
  };
}

function buildHttpDecisionWirePayload(decision, httpOptions) {
  const meta = decision.executionMetadata || {};
  const baseExec = decision.execution && typeof decision.execution === 'object' ?
    decision.execution : {};
  const execution = {...baseExec};
  if (!httpOptions.omitStageSpans) execution.stageSpans = meta.stageSpans || [];
  if (meta.driverProvenance && !httpOptions.omitDriverProvenance) {
    execution.driverProvenance = meta.driverProvenance;
  }
  if (httpOptions.omitFanOutMaxInFlight) delete execution.fanOutMaxInFlight;
  return {...decision, execution};
}

async function startLocalHttpServiceServer(svcHarness, httpOptions = {}) {
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/risk/health') {
      const h = await svcHarness.checkHealth();
      res.writeHead(h.status, {'content-type': 'application/json'});
      res.end(JSON.stringify(h.body));
      return;
    }
    if (req.method === 'POST' && req.url === '/risk/decision') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const decision = await svcHarness.executeDecision(body, {
        idempotencyKey: req.headers['idempotency-key'],
      });
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify(buildHttpDecisionWirePayload(decision, httpOptions)));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    host: '127.0.0.1', port: addr.port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function normalizeDriverOptions(rawOptions = {}) {
  const subkind = rawOptions.subkind ?? 'fan-out';
  const workload = rawOptions.workload ?? FAST_SCENARIO_B_WORKLOAD;
  const isSmoke = subkind === 'smoke';
  return {
    targetId: rawOptions.targetId,
    subkind,
    repetition: rawOptions.repetition ?? 1,
    offeredRatePerSec: rawOptions.offeredRatePerSec ?? 2000,
    isSmoke,
    effectiveWorkload: isSmoke ? workload : {...workload, targetGraphShape: subkind},
    useFakeProduct: Boolean(rawOptions.useFakeProduct),
    useWrappedFakeProduct: Boolean(rawOptions.useWrappedFakeProduct),
    omitServiceInvoker: Boolean(rawOptions.omitServiceInvoker),
    omitValkeyEndpoint: Boolean(rawOptions.omitValkeyEndpoint),
    useHttpIngress: Boolean(rawOptions.useHttpIngress),
    httpServerOptions: rawOptions.httpServerOptions || {},
    queryDelayMs: rawOptions.queryDelayMs ?? 1,
    sharedServiceHarness: rawOptions.sharedServiceHarness ?? null,
  };
}

export async function createSharedScenarioBServiceHarness({
  profileId = 'smoke', seed = 20261030, stageBarrierDelayMs = 1,
} = {}) {
  const compiled = await ensureCompiledRiskService();
  const ds = generateScenarioBRiskDataset({profileId, seed});
  return createScenarioBCompiledServiceHarness({
    compiledService: compiled, dataset: ds, stageBarrierDelayMs,
  });
}

async function createDriverResources(cfg, compiled, opts) {
  let svcHarness = null;
  let ownsSvcHarness = false;
  let valkeyServer = null;
  let httpServer = null;
  if (cfg.executionMode === SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE &&
      (!opts.omitServiceInvoker || opts.useHttpIngress)) {
    if (opts.sharedServiceHarness) {
      svcHarness = opts.sharedServiceHarness;
    } else {
      const ds = generateScenarioBRiskDataset({
        profileId: opts.effectiveWorkload.profileId || 'smoke',
        seed: opts.effectiveWorkload.seed || 20261030,
      });
      svcHarness = await createScenarioBCompiledServiceHarness({
        compiledService: compiled, dataset: ds, stageBarrierDelayMs: opts.queryDelayMs,
      });
      ownsSvcHarness = true;
    }
    if (opts.useHttpIngress) {
      httpServer = await startLocalHttpServiceServer(svcHarness, opts.httpServerOptions);
    }
  }
  if (cfg.adapters.requiresCachePreloadVerification && !opts.omitValkeyEndpoint) {
    valkeyServer = await startLocalResp2ValkeyServer();
  }
  return {svcHarness, ownsSvcHarness, valkeyServer, httpServer};
}

function selectActiveDriverProduct(fakeProduct, sqliteProduct, opts) {
  if (opts.useWrappedFakeProduct) return createStrippedFakeProductWrapper(fakeProduct);
  return opts.useFakeProduct ? fakeProduct : sqliteProduct;
}

function buildDriverConnection(valkeyServer, httpServer) {
  return {
    endpoint: ENDPOINT, credentials: CREDENTIALS, databaseName: 'bench_scenario_b',
    ...(valkeyServer ? {valkeyEndpoint: {host: valkeyServer.host, port: valkeyServer.port}} : {}),
    ...(httpServer ? {httpEndpoint: {host: httpServer.host, port: httpServer.port}} : {}),
  };
}

async function cleanupDriverResources({
  httpServer, svcHarness, ownsSvcHarness, valkeyServer, sqliteProduct, evidenceDir,
}) {
  if (httpServer) await httpServer.close();
  if (svcHarness && ownsSvcHarness) await svcHarness.shutdown();
  if (valkeyServer) await valkeyServer.close();
  if (sqliteProduct) sqliteProduct.close();
  fs.rmSync(evidenceDir, {recursive: true, force: true});
}

export async function runScenarioBDriverForTarget(rawOptions = {}) {
  const compiled = await ensureCompiledRiskService();
  const opts = normalizeDriverOptions(rawOptions);
  const cfg = getScenarioBConfiguration(opts.targetId);
  const fakeProduct = createFakeOltpProduct(FAKE_PRODUCT_FAULT.NONE);
  const sqliteProduct = (opts.useFakeProduct || opts.useWrappedFakeProduct) ?
    null : createRealSqliteScenarioBProduct({queryDelayMs: opts.queryDelayMs});
  const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scen-b-test-ev-'));
  const {svcHarness, ownsSvcHarness, valkeyServer, httpServer} =
    await createDriverResources(cfg, compiled, opts);
  try {
    const serviceInvoker = (svcHarness && !opts.useHttpIngress) ?
      (req, callOpts) => svcHarness.executeDecision(req, callOpts) : undefined;
    const activeProduct = selectActiveDriverProduct(fakeProduct, sqliteProduct, opts);
    const drivers = {
      createPgClient: activeProduct.createPgClient,
      createMysqlConnection: activeProduct.createMysqlConnection,
      ...(serviceInvoker ? {serviceInvoker} : {}),
    };
    const output = await executeBenchmarkWorkload({
      targetId: opts.targetId, system: cfg.systemId,
      scenario: BENCHMARK_SCENARIO.B, subkind: opts.subkind,
      connection: buildDriverConnection(valkeyServer, httpServer),
      plan: {
        offeredRatePerSec: opts.offeredRatePerSec,
        repetition: opts.repetition, orderIndex: opts.repetition - 1,
        ...(opts.isSmoke ? {sweepPlanSha256: null} :
          {workload: opts.effectiveWorkload, sweepPlanSha256: SWEEP_DIGEST}),
      },
      drivers, evidenceDir,
    });
    const base = buildFixtureRun({
      campaignId: 'scenario-b-campaign', targetId: 'lagrange', subkind: 'main',
      offeredRatePerSec: opts.offeredRatePerSec, repetition: opts.repetition,
      profileClass: output.plan.profileClass,
    });
    const composed = JSON.parse(JSON.stringify(composeFixtureRunFromDriverOutput(base, output)));
    composed.targetId = opts.targetId;
    composed.scenario = BENCHMARK_SCENARIO.B;
    composed.subkind = opts.subkind;
    composed.claimKey =
      `${opts.targetId}/${BENCHMARK_SCENARIO.B}/${opts.subkind}/` +
      `${opts.offeredRatePerSec}/${opts.repetition}`;
    composed.correctness.semanticGate = null;
    const sealed = sealFixtureRun(composed, {keepFinalState: true});
    validateRunRecord(sealed);
    return {run: sealed, output, product: fakeProduct};
  } finally {
    await cleanupDriverResources({
      httpServer, svcHarness, ownsSvcHarness, valkeyServer, sqliteProduct, evidenceDir,
    });
  }
}

export function buildGenuineObservedLagrangeRecord(driverOutput, repetition) {
  const campaignId = 'scenario-b-observed-campaign';
  const targetId = SCENARIO_B_TARGET_ID.LAGRANGE_3NODE;
  const subkind = 'fan-out';
  const offeredRatePerSec = driverOutput.plan.offeredRatePerSec;
  const hosts = [
    {hostId: 'node-alpha', ip: '10.0.0.1', hostname: 'node-alpha.lan',
      bootId: '54c210e2-81a9-4c9a-9c56-101010101001', cpus: 8, memGb: 32},
    {hostId: 'node-beta', ip: '10.0.0.2', hostname: 'node-beta.lan',
      bootId: '54c210e2-81a9-4c9a-9c56-101010101002', cpus: 8, memGb: 32},
    {hostId: 'node-gamma', ip: '10.0.0.3', hostname: 'node-gamma.lan',
      bootId: '54c210e2-81a9-4c9a-9c56-101010101003', cpus: 8, memGb: 32},
    {hostId: 'controller-lg', ip: '10.0.0.9', hostname: 'controller.lan',
      bootId: '54c210e2-81a9-4c9a-9c56-101010101009', cpus: 8, memGb: 32},
  ];
  const imageId = `sha256:${sha256Hex('lagrange-0.4.2-image-id')}`;
  const contentIdentity = `sha256:${sha256Hex('lagrange-0.4.2-rootfs-layers')}`;
  const repoDigest = `ghcr.io/lagrange/lagrange@sha256:${sha256Hex('lagrange-0.4.2-manifest')}`;
  const products = arrayMap(hosts.slice(0, 3), (h, idx) => ({
    role: 'lagrange-node', host: h.ip,
    containerId: sha256Hex(`lagrange-container-node-${idx + 1}`),
    imageRef: 'ghcr.io/lagrange/lagrange:0.4.2',
    imageId, repoDigest, contentIdentity, imageStore: 'docker',
    provenance: `registry:${repoDigest}`, reportedVersion: 'Lagrange 0.4.2',
    entrypoint: 'lagrange-server', cmd: 'serve', startedAt: '2026-11-30T12:00:00.000Z',
  }));
  const observations = structuredClone(driverOutput.observations);
  for (const req of observations.requests) {
    delete req.effectSummary.emulatedProduct;
    req.effectSummary.driverProvenance = 'pg-wire-http-service-v1';
    for (const att of req.attempts) {
      delete att.emulatedProduct;
      att.driverProvenance = 'pg-wire-http-service-v1';
    }
  }
  const correctness = structuredClone(driverOutput.correctness);
  correctness.semanticGate = null;
  correctness.scenarioBVerification.emulatedProduct = false;
  correctness.scenarioBVerification.driverProvenance = 'pg-wire-http-service-v1';
  correctness.scenarioBVerification.status = 'verified';

  const run = {
    recordType: RAW_RECORD_TYPE.RUN,
    schemaVersion: RAW_OBSERVATION_SCHEMA.V2,
    campaignId,
    runId: `${campaignId}-${targetId}-${subkind}-${offeredRatePerSec}-${repetition}`,
    claimKey: `${targetId}/${BENCHMARK_SCENARIO.B}/${subkind}/${offeredRatePerSec}/${repetition}`,
    targetId, scenario: BENCHMARK_SCENARIO.B, subkind,
    executionTarget: EXECUTION_TARGET.LAB,
    identity: {
      harness: {
        gitCommit: GENUINE_GIT_COMMIT, checkoutDirty: false,
        driverSourceSha256: driverOutput.identity.harness.driverSourceSha256,
        adapterIds: [...driverOutput.identity.harness.adapterIds],
      },
      products,
      productsAfterWindow: structuredClone(products),
      publication: null,
    },
    plan: {...driverOutput.plan, manifestDigest: GENUINE_MANIFEST_DIGEST},
    deployment: {
      hosts,
      roles: arrayMap(products, (p) => ({role: p.role, host: p.host, containerId: p.containerId})),
      storage: arrayMap(products, (p) => ({
        containerId: p.containerId, mount: '/data', kind: STORAGE_KIND.HOST_VOLUME,
      })),
      readiness: {state: READINESS_STATE.READY, observedAt: '2026-11-30T12:00:00.000Z', evidence: {}},
      dataset: driverOutput.deployment.dataset,
      placement: null,
      endpoint: {
        host: products[0].host, port: 5432, containerId: products[0].containerId, protocol: 'pg-wire',
      },
      loadGenerator: {host: hosts[3].ip, nodeVersion: process.version, driverVersions: {pg: '8.13.0'}},
      events: [],
      closure: {status: CLOSURE_STATUS.COMPLETE, unclosed: []},
    },
    measurementProvenance: {
      executionPath: 'live-product-wire', emulatedProduct: false,
      driverProvenance: 'pg-wire-http-service-v1',
      wireBytesSource: 'not-measured', movementSource: 'not-measured',
    },
    observations, correctness, rawObservationsDigest: '',
  };
  run.rawObservationsDigest = computeRunObservationsDigest(run);
  validateRunRecord(run);
  const header = {
    recordType: RAW_RECORD_TYPE.CAMPAIGN_HEADER,
    schemaVersion: RAW_OBSERVATION_SCHEMA.V2,
    campaignId,
    startedAt: '2026-11-30T12:00:00.000Z',
    manifestDigest: GENUINE_MANIFEST_DIGEST,
    harness: {...run.identity.harness},
    executionTarget: EXECUTION_TARGET.LAB,
    physicalHosts: hosts,
    products: [{
      targetId, product: 'lagrange', role: 'lagrange-node',
      contentIdentity, reportedVersion: 'Lagrange 0.4.2',
      images: arrayMap(products, (p) => ({
        host: p.host, imageId: p.imageId, repoDigest: p.repoDigest,
        imageStore: p.imageStore, provenance: p.provenance,
      })),
    }],
  };
  validateCampaignHeader(header);
  return {run, header};
}

export function buildScenarioBClaim(targetId, subkind = 'fan-out', minDistinctHosts = 1) {
  return {
    claimKey: `${targetId}/${BENCHMARK_SCENARIO.B}/${subkind}`,
    targetId, scenario: BENCHMARK_SCENARIO.B, subkind,
    claimKind: CLAIM_KIND.DECISION_THROUGHPUT, minDistinctHosts,
    forensicReceiptIds: [], declared: null,
  };
}
