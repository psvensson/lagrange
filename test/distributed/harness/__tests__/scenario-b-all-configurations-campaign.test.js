/**
 * Discriminating unit and negative-control tests for Scenario B across all 14
 * canonical configurations:
 * 1. Canonical 14-configuration registry, truthful replication labels,
 *    architecture-native vs matched-total-budget resource accounting, and
 *    collision-free multi-configuration campaign manifests.
 * 2. Deterministic working-set profiles with real payload content contributing
 *    to stage reductions, stable 4-shape graph branching as history grows,
 *    harness-isolated oracle expectations, and actual serialized 1 KiB bound
 *    enforcement.
 * 3. Removal of unawaited Promises, fake sum/4 duration division, unexecuted
 *    warmup requests, fixed movement latencies, and unearned fairness flags.
 * 4. End-to-end execution of all 14 configurations across all 4 graph shapes
 *    through `executeBenchmarkWorkload` -> v2 raw observation record ->
 *    `admitClaim` (`DECISION_THROUGHPUT`) + all negative-control rejections.
 * 5. Topology impairment (`withScenarioBLatencyGroupImpairment`) with
 *    directional edge counters and guaranteed restoration, and live movement
 *    (`executeLiveScenarioBMovementSubphase`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {before, describe, it} from 'node:test';

import Database from 'better-sqlite3';

import {
  compileScenarioBRiskDecisionService,
  createScenarioBCompiledServiceHarness,
} from '../../../../examples/scenario-b-risk-decision/scenario-b-service-harness.js';
import {
  ADMISSION_REASON,
  CLAIM_CELL_STATUS,
  CLAIM_KIND,
  evaluateBenchmarkClaimAdmission,
} from '../benchmark-claim-admission.js';
import {createValkeyRespClient} from '../benchmark-oltp-attempt-capture.js';
import {
  benchmarkTerminalCompletedCount,
  summarizeBenchmarkRates,
} from '../benchmark-operation-outcome.js';
import {
  COMPARATIVE_SCENARIO_B_CAPACITY_PROFILE,
  COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
  buildComparativeCampaignManifest,
  scenarioBProfileForShape,
} from '../comparative-benchmark-campaign-manifest.js';
import {
  buildFixtureHeader,
  buildFixtureRun,
  composeFixtureRunFromDriverOutput,
  sealFixtureRun,
} from '../comparative-benchmark-fixtures.js';
import {
  BENCHMARK_SCENARIO,
  validateRunRecord,
} from '../raw-observation-record.js';
import {deployComparativeTarget} from '../real-product-cluster-deployers.js';
import {executeBenchmarkWorkload} from '../real-product-workload-drivers.js';
import {
  ALL_SCENARIO_B_TARGET_IDS,
  SCENARIO_B_CONFIGURATIONS,
  SCENARIO_B_ENGINE_FAMILY,
  SCENARIO_B_EXECUTION_MODE,
  SCENARIO_B_TARGET_ID,
  getScenarioBConfiguration,
  listScenarioBConfigurations,
} from '../scenario-b-configuration-registry.js';
import {
  runAsyncObservedScenarioBHarnessComparison,
  runObservedScenarioBHarnessComparison,
} from '../scenario-b-comparators.js';
import {evaluateScenarioBFairnessGate} from '../scenario-b-fairness-gate.js';
import {
  SCENARIO_B_TOPOLOGY_PROFILE,
  buildScenarioBLatencyGroupTopology,
  withScenarioBLatencyGroupImpairment,
} from '../scenario-b-latency-group-owner.js';
import {
  createScenarioBMovementPlan,
  executeLiveScenarioBMovementSubphase,
} from '../scenario-b-movement-subphase.js';
import {
  SCENARIO_B_DATA_PROFILE,
  SCENARIO_B_GRAPH_SHAPE_LADDER,
  assertScenarioBProductRequestClean,
  buildScenarioBWorkloadPlan,
  generateScenarioBRiskDataset,
  toScenarioBProductRequestPayload,
} from '../scenario-b-risk-dataset.js';
import {
  SCENARIO_B_MAX_DECISION_BYTES,
  computeScenarioBStageReductionFromAggregates,
  evaluateScenarioBRequestOracle,
  verifyScenarioBDecisionResult,
} from '../scenario-b-risk-oracle.js';
import {SCENARIO_B_STAGE_PUSHDOWN_SQL} from '../../scenarios/tidb-scenario-b-decision-journey.js';
import {
  createScenarioBTargetAdapter,
  readObservedDatasetSnapshot,
} from '../scenario-b-workload-adapters.js';
import {
  FAKE_PRODUCT_FAULT,
  createFakeOltpProduct,
  startLocalResp2ValkeyServer,
} from './real-product-workload-driver-fake-product.js';

let compiledRiskService = null;
before(async () => {
  compiledRiskService = await compileScenarioBRiskDecisionService();
});

const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayPush = Function.call.bind(Array.prototype.push);
const arraySlice = Function.call.bind(Array.prototype.slice);
const arraySort = Function.call.bind(Array.prototype.sort);
const regexpExec = Function.call.bind(RegExp.prototype.exec);
const regexpTest = Function.call.bind(RegExp.prototype.test);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringPadStart = Function.call.bind(String.prototype.padStart);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringToUpperCase = Function.call.bind(String.prototype.toUpperCase);
const stringTrim = Function.call.bind(String.prototype.trim);

const ENDPOINT = Object.freeze({host: '10.0.0.1', port: 5432});
const CREDENTIALS = Object.freeze({user: 'bench', password: 'bench', database: 'bench'});
const SWEEP_DIGEST = 'a'.repeat(64);

const SUFFICIENT_SCENARIO_B_WORKLOAD = Object.freeze({
  profileId: 'smoke',
  seed: 20261030,
  workers: 2,
  warmupOperationsPerWorker: 2,
  measurementOperationsPerWorker: 50,
  targetGraphShape: 'fan-out',
});

const FAST_SCENARIO_B_WORKLOAD = Object.freeze({
  profileId: 'smoke',
  seed: 20261030,
  workers: 2,
  warmupOperationsPerWorker: 1,
  measurementOperationsPerWorker: 4,
  targetGraphShape: 'aggregate-mix',
});

function bindPgPlaceholdersToSqlite(sql, parameters = []) {
  const boundValues = [];
  const sqliteSql = stringReplace(String(sql), /\$(\d+)/gu, (_match, idxText) => {
    const idx = Number(idxText) - 1;
    arrayPush(boundValues, parameters[idx]);
    return '?';
  });
  const finalParams = boundValues.length > 0 ? boundValues : parameters;
  return {sqliteSql, finalParams};
}

function reduceStageFromSqliteDb(db, stageName, entityId) {
  const row = db.prepare(SCENARIO_B_STAGE_PUSHDOWN_SQL[stageName].mysql).get(entityId) || {};
  return computeScenarioBStageReductionFromAggregates({
    stageName,
    entityId,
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
    rowCount: 1,
    command: 'SELECT',
  };
}

function executeSqliteSpecialQuery(db, trimmed, upper, parameters) {
  if (upper === 'BEGIN' || upper === 'COMMIT' || upper === 'ROLLBACK') {
    return {rows: [], rowCount: 0, command: upper};
  }
  if (regexpTest(/^SELECT\s+create_distributed_(?:table|function)/iu, trimmed)) {
    return {rows: [{create_distributed_table: ''}], rowCount: 1, command: 'SELECT'};
  }
  if (regexpTest(/^CREATE\s+OR\s+REPLACE\s+FUNCTION/iu, trimmed)) {
    return {rows: [], rowCount: 0, command: 'CREATE'};
  }
  if (regexpTest(/pg_current_wal_lsn\(\)/iu, trimmed)) {
    return {rows: [{lsn: '0/16B3748'}], rowCount: 1, command: 'SELECT'};
  }
  if (regexpTest(/scenario_b_evaluate_risk_decision/iu, trimmed)) {
    return evaluateSqliteStoredDecisionFunction(db, parameters);
  }
  if (regexpTest(/pg_total_relation_size|information_schema\.tables/iu, trimmed)) {
    const pageCount = Number(db.pragma('page_count', {simple: true}) || 1);
    const pageSize = Number(db.pragma('page_size', {simple: true}) || 4096);
    const totalBytes = pageCount * pageSize;
    return {
      rows: [{physical_bytes: totalBytes, total_bytes: totalBytes}],
      rowCount: 1,
      command: 'SELECT',
    };
  }
  return null;
}

function runSqliteStatement(db, sql, parameters = []) {
  const trimmed = stringTrim(String(sql));
  const verbMatch = regexpExec(/^([A-Za-z]+)/u, trimmed);
  const upperVerb = verbMatch ? stringToUpperCase(verbMatch[1]) : 'SELECT';
  const special = executeSqliteSpecialQuery(db, trimmed, upperVerb, parameters);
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
  let nextConnId = 100;
  const waitDelay = async () => {
    if (queryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, queryDelayMs));
    }
  };
  const createPgClient = () => {
    nextConnId += 1;
    const pid = nextConnId;
    return {
      processID: pid,
      connection: {stream: {destroy() {}}},
      async connect() {},
      async query(sql, params) {
        await waitDelay();
        return runSqliteStatement(db, sql, params);
      },
      async end() {},
    };
  };
  const createMysqlConnection = async () => {
    nextConnId += 1;
    const tid = nextConnId;
    const answer = async (sql, params) => {
      await waitDelay();
      const res = runSqliteStatement(db, sql, params);
      return res.command === 'SELECT' ? [res.rows, []] : [{affectedRows: res.rowCount}, []];
    };
    return {
      threadId: tid,
      beginTransaction: async () => ({}),
      commit: async () => ({}),
      rollback: async () => ({}),
      execute: answer,
      query: answer,
      async end() {},
      destroy() {},
    };
  };
  return {
    db,
    createPgClient,
    createMysqlConnection,
    close() {
      db.close();
    },
  };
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

function applyObservedProductIdentity(productPin, targetId) {
  productPin.targetId = targetId;
  productPin.imageRef = `ghcr.io/lagrange/${targetId}:1.0.0`;
  productPin.reportedVersion = `1.0.0-observed-${targetId}`;
  return productPin;
}

async function createTargetHarnessResources({
  cfg,
  effectiveWorkload,
  omitServiceInvoker,
  omitValkeyEndpoint,
  queryDelayMs,
}) {
  let svcHarness = null;
  let valkeyServer = null;
  if (cfg.executionMode === SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE &&
      !omitServiceInvoker) {
    const ds = generateScenarioBRiskDataset({
      profileId: effectiveWorkload.profileId || 'smoke',
      seed: effectiveWorkload.seed || 20261030,
    });
    svcHarness = await createScenarioBCompiledServiceHarness({
      compiledService: compiledRiskService,
      dataset: ds,
      stageBarrierDelayMs: queryDelayMs,
    });
  }
  if (cfg.adapters.requiresCachePreloadVerification && !omitValkeyEndpoint) {
    valkeyServer = await startLocalResp2ValkeyServer();
  }
  return {svcHarness, valkeyServer};
}

function buildTargetDrivers({
  fakeProduct,
  sqliteProduct,
  svcHarness,
  useFakeProduct,
  useWrappedFakeProduct,
}) {
  const serviceInvoker = svcHarness ?
    (req, callOpts) => svcHarness.executeDecision(req, callOpts) :
    undefined;
  if (useWrappedFakeProduct) {
    const wrapped = createStrippedFakeProductWrapper(fakeProduct);
    return {
      createPgClient: wrapped.createPgClient,
      createMysqlConnection: wrapped.createMysqlConnection,
      ...(serviceInvoker ? {serviceInvoker} : {}),
    };
  }
  const activeProduct = useFakeProduct ? fakeProduct : sqliteProduct;
  return {
    createPgClient: activeProduct.createPgClient,
    createMysqlConnection: activeProduct.createMysqlConnection,
    ...(serviceInvoker ? {serviceInvoker} : {}),
  };
}

function finalizeScenarioBComposedRun({
  output,
  targetId,
  subkind,
  offeredRatePerSec,
  repetition,
  useFakeProduct,
}) {
  const base = buildFixtureRun({
    campaignId: 'scenario-b-campaign',
    targetId: 'lagrange',
    subkind: 'main',
    offeredRatePerSec,
    repetition,
    profileClass: output.plan.profileClass,
  });
  const composed = JSON.parse(JSON.stringify(composeFixtureRunFromDriverOutput(base, output)));
  composed.targetId = targetId;
  composed.scenario = BENCHMARK_SCENARIO.B;
  composed.subkind = subkind;
  composed.claimKey =
    `${targetId}/${BENCHMARK_SCENARIO.B}/${subkind}/${offeredRatePerSec}/${repetition}`;
  composed.correctness.semanticGate = null;
  for (const p of [...composed.identity.products, ...composed.identity.productsAfterWindow]) {
    if (useFakeProduct) p.targetId = targetId;
    else applyObservedProductIdentity(p, targetId);
  }
  const sealed = sealFixtureRun(composed, {keepFinalState: true});
  validateRunRecord(sealed);
  return sealed;
}

async function shutdownTargetHarnessResources(
  svcHarness, valkeyServer, sqliteProduct, evidenceDir,
) {
  if (svcHarness) await svcHarness.shutdown();
  if (valkeyServer) await valkeyServer.close();
  if (sqliteProduct) sqliteProduct.close();
  fs.rmSync(evidenceDir, {recursive: true, force: true});
}

function buildScenarioBConnectionForTarget(valkeyServer) {
  return {
    endpoint: ENDPOINT,
    credentials: CREDENTIALS,
    databaseName: 'bench_scenario_b',
    ...(valkeyServer ?
      {valkeyEndpoint: {host: valkeyServer.host, port: valkeyServer.port}} : {}),
  };
}

function buildScenarioBPlanForTarget(offeredRatePerSec, repetition, isSmoke, effectiveWorkload) {
  return {
    offeredRatePerSec,
    repetition,
    orderIndex: repetition - 1,
    ...(isSmoke ?
      {sweepPlanSha256: null} :
      {workload: effectiveWorkload, sweepPlanSha256: SWEEP_DIGEST}),
  };
}

function normalizeDriverRunOptions(options = {}) {
  return {
    targetId: options.targetId,
    subkind: options.subkind ?? 'fan-out',
    repetition: options.repetition ?? 1,
    offeredRatePerSec: options.offeredRatePerSec ?? 2000,
    workload: options.workload ?? FAST_SCENARIO_B_WORKLOAD,
    useFakeProduct: Boolean(options.useFakeProduct),
    useWrappedFakeProduct: Boolean(options.useWrappedFakeProduct),
    omitServiceInvoker: Boolean(options.omitServiceInvoker),
    omitValkeyEndpoint: Boolean(options.omitValkeyEndpoint),
    queryDelayMs: options.queryDelayMs ?? 1,
  };
}

async function runScenarioBDriverForTarget(rawOptions = {}) {
  const {
    targetId,
    subkind,
    repetition,
    offeredRatePerSec,
    workload,
    useFakeProduct,
    useWrappedFakeProduct,
    omitServiceInvoker,
    omitValkeyEndpoint,
    queryDelayMs,
  } = normalizeDriverRunOptions(rawOptions);
  const cfg = getScenarioBConfiguration(targetId);
  const fakeProduct = createFakeOltpProduct(FAKE_PRODUCT_FAULT.NONE);
  const sqliteProduct = (useFakeProduct || useWrappedFakeProduct) ?
    null :
    createRealSqliteScenarioBProduct({queryDelayMs});
  const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scen-b-test-ev-'));
  const isSmoke = subkind === 'smoke';
  const effectiveWorkload = isSmoke ? workload : {...workload, targetGraphShape: subkind};
  const {svcHarness, valkeyServer} = await createTargetHarnessResources({
    cfg,
    effectiveWorkload,
    omitServiceInvoker,
    omitValkeyEndpoint,
    queryDelayMs,
  });
  try {
    const drivers = buildTargetDrivers({
      fakeProduct,
      sqliteProduct,
      svcHarness,
      useFakeProduct,
      useWrappedFakeProduct,
    });
    const output = await executeBenchmarkWorkload({
      targetId,
      system: cfg.systemId,
      scenario: BENCHMARK_SCENARIO.B,
      subkind,
      connection: buildScenarioBConnectionForTarget(valkeyServer),
      plan: buildScenarioBPlanForTarget(offeredRatePerSec, repetition, isSmoke, effectiveWorkload),
      drivers,
      evidenceDir,
    });
    const sealed = finalizeScenarioBComposedRun({
      output,
      targetId,
      subkind,
      offeredRatePerSec,
      repetition,
      useFakeProduct,
    });
    return {run: sealed, output, product: fakeProduct};
  } finally {
    await shutdownTargetHarnessResources(svcHarness, valkeyServer, sqliteProduct, evidenceDir);
  }
}

function buildScenarioBHeaderForRuns(runs, {useFakeProduct = false} = {}) {
  const first = runs[0];
  const harness = first.identity.harness;
  const adapterIds = arraySort([
    ...new Set(arrayMap(runs, (r) => r.identity.harness.adapterIds[0])),
  ]);
  const baseHeader = buildFixtureHeader({
    campaignId: first.campaignId,
    targetIds: ['lagrange'],
    harness: {
      gitCommit: harness.gitCommit,
      checkoutDirty: false,
      driverSourceSha256: harness.driverSourceSha256,
      adapterIds,
    },
  });
  const targetIds = [...new Set(arrayMap(runs, (r) => r.targetId))];
  const products = [];
  for (const targetId of targetIds) {
    for (const templatePin of baseHeader.products) {
      const pin = {...templatePin, targetId};
      if (!useFakeProduct) {
        pin.reportedVersion = `1.0.0-observed-${targetId}`;
      }
      products.push(pin);
    }
  }
  return {...baseHeader, products};
}

function buildScenarioBClaim(targetId, subkind = 'fan-out', minDistinctHosts = 1) {
  return {
    claimKey: `${targetId}/${BENCHMARK_SCENARIO.B}/${subkind}`,
    targetId,
    scenario: BENCHMARK_SCENARIO.B,
    subkind,
    claimKind: CLAIM_KIND.DECISION_THROUGHPUT,
    minDistinctHosts,
    forensicReceiptIds: [],
    declared: null,
  };
}

describe('Workstream 4: Single Canonical Configuration Registry (All 14 Configurations)', () => {
  it('registers all 14 configurations with distinct identities, truthful labels, and resource budgets', () => {
    assert.equal(SCENARIO_B_CONFIGURATIONS.length, 14);
    assert.equal(new Set(ALL_SCENARIO_B_TARGET_IDS).size, 14);

    // PostgreSQL sync-standby configurations truthfully state streaming replication, never Patroni
    for (const pgHaId of [
      SCENARIO_B_TARGET_ID.PG_SYNC_STANDBY_HA,
      SCENARIO_B_TARGET_ID.PG_PLPGSQL_SYNC_STANDBY_HA,
    ]) {
      const cfg = getScenarioBConfiguration(pgHaId);
      assert.equal(cfg.replicationContract.claimsPatroni, false);
      assert.equal(cfg.replicationContract.haManager, null);
      assert.match(cfg.label, /synchronous_standby_names/u);
      assert.equal(/Patroni/u.test(cfg.label), false);
    }

    // Citus configurations require shard replication verification rather than unearned RF=3
    for (const citusId of [
      SCENARIO_B_TARGET_ID.CITUS_SQL_SERVICE,
      SCENARIO_B_TARGET_ID.CITUS_DISTRIBUTED_FUNCTION,
    ]) {
      const cfg = getScenarioBConfiguration(citusId);
      assert.equal(cfg.engineFamily, SCENARIO_B_ENGINE_FAMILY.CITUS);
      assert.equal(cfg.replicationContract.requiresShardReplicationVerification, true);
    }

    // Every configuration separates architecture-native and matched-total-budget views
    // and keeps the load generator outside the product budget
    for (const cfg of SCENARIO_B_CONFIGURATIONS) {
      assert.equal(cfg.resourceAccounting.loadGeneratorExcluded, true);
      const nativeView = cfg.resourceAccounting.views['architecture-native'];
      const matchedView = cfg.resourceAccounting.views['matched-total-budget'];
      assert.equal(nativeView.loadGeneratorExcluded, true);
      assert.equal(matchedView.loadGeneratorExcluded, true);
      assert.ok(nativeView.totalProductContainers >= cfg.minDistinctHosts);
      if (cfg.executionMode === SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR) {
        assert.equal(cfg.resourceAccounting.includesMandatoryAppCoordinator, true);
      }
    }

    const appCoords = listScenarioBConfigurations({
      executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    });
    const serverProcs = listScenarioBConfigurations({
      executionMode: SCENARIO_B_EXECUTION_MODE.SERVER_FUNCTION_OR_PROCEDURE,
    });
    const colocated = listScenarioBConfigurations({
      executionMode: SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE,
    });
    assert.equal(appCoords.length + serverProcs.length + colocated.length, 14);
  });

  it('builds a Scenario B campaign manifest across all 14 configurations without system collision', () => {
    const smokeManifest = buildComparativeCampaignManifest({
      campaignId: 'camp-all14-smoke',
      profile: COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
      targets: ALL_SCENARIO_B_TARGET_IDS,
    });
    assert.equal(smokeManifest.runs.length, 14);
    assert.equal(new Set(arrayMap(smokeManifest.runs, (r) => r.claimKey)).size, 14);

    const shapeProfile = scenarioBProfileForShape(
      'sequential',
      COMPARATIVE_SCENARIO_B_CAPACITY_PROFILE,
    );
    const capManifest = buildComparativeCampaignManifest({
      campaignId: 'camp-all14-cap',
      profile: shapeProfile,
      targets: ALL_SCENARIO_B_TARGET_IDS,
    });
    assert.equal(capManifest.comparable, true);
    // 14 targets (even) -> minimumRepetitions = 14, 2 rates -> 14 * 14 * 2 = 392 runs
    assert.equal(capManifest.runs.length, 14 * 14 * 2);
    assert.equal(
      new Set(arrayMap(capManifest.runs, (r) => r.claimKey)).size,
      capManifest.runs.length,
    );
  });
});

describe('Workstream 6: Deterministic Working-Set Profiles, Independent Oracle & 1 KiB Bound', () => {
  it('generates actual deterministic payload content and preserves all 4 graph shapes as history grows', () => {
    for (const profileId of [
      SCENARIO_B_DATA_PROFILE.SMOKE,
      SCENARIO_B_DATA_PROFILE.RISK,
      SCENARIO_B_DATA_PROFILE.HEAVY_CORRELATION,
      SCENARIO_B_DATA_PROFILE.HEAVY_WORKING_SET,
    ]) {
      const ds = generateScenarioBRiskDataset({profileId, seed: 20261030});
      assert.ok(ds.dataAccounting.logicalContentBytes > 0);
      assert.ok(ds.dataAccounting.serializedTableJsonBytes > 0);
      assert.equal(ds.dataAccounting.verifiedLoadedData.status, 'unverified');
      assert.equal(ds.dataAccounting.physicalStorageBytes, null);

      const firstEvent = ds.tables.accountEvents[0];
      assert.equal(typeof firstEvent.eventPayload, 'string');
      assert.ok(firstEvent.eventPayload.length >= 32);
      assert.equal(typeof firstEvent.payloadChecksum, 'number');

      const plan = buildScenarioBWorkloadPlan({dataset: ds, requestCount: 16});
      const observedShapes = new Set();
      for (const req of plan.productRequests) {
        assertScenarioBProductRequestClean(req);
        assert.equal(Object.hasOwn(req, 'expectedGraphShape'), false);
        const oracle = evaluateScenarioBRequestOracle(ds, req);
        observedShapes.add(oracle.actualGraphShape);
        assert.ok(Buffer.byteLength(JSON.stringify(oracle), 'utf8') <= SCENARIO_B_MAX_DECISION_BYTES);
      }
      for (const shape of SCENARIO_B_GRAPH_SHAPE_LADDER) {
        assert.equal(
          observedShapes.has(shape),
          true,
          `Profile ${profileId} must preserve graph shape ${shape}`,
        );
      }
    }
  });

  it('rejects any product request payload containing leaked oracle or expectation fields', () => {
    const clean = toScenarioBProductRequestPayload({
      requestId: 'req-1',
      accountId: 'acc-1',
      merchantId: 'mer-1',
      deviceId: 'dev-1',
      relatedAccountId: 'rel-1',
      amountCents: 1500,
      expectedGraphShape: 'local-only',
    });
    assert.equal(Object.hasOwn(clean, 'expectedGraphShape'), false);
    assert.equal(assertScenarioBProductRequestClean(clean), true);
    assert.throws(
      () => assertScenarioBProductRequestClean({...clean, expectedGraphShape: 'local-only'}),
      /must not contain harness expectation field/u,
    );
  });

  it('rejects responses whose actual serialized JSON exceeds 1024 bytes even if decisionBytes lies', () => {
    const ds = generateScenarioBRiskDataset({profileId: 'smoke', seed: 20261030});
    const plan = buildScenarioBWorkloadPlan({dataset: ds, requestCount: 4});
    const oracle = evaluateScenarioBRequestOracle(ds, plan.productRequests[0]);

    const bloatedResponse = {
      ...oracle,
      decisionBytes: 120,
      rawHistoryRowsShippedToClient: 'x'.repeat(1200),
    };
    assert.throws(
      () => verifyScenarioBDecisionResult(oracle, bloatedResponse),
      /Serialized response byte length .* exceeds 1 KiB limit/u,
    );
  });
});

describe('Workstream 6 & 7: Removal of Synthetic Timing and Default-Metric Paths', () => {
  it('refuses unawaited Promise-returning adapters in synchronous runObservedScenarioBHarnessComparison', () => {
    const asyncAdapter = async () => ({});
    assert.throws(
      () => runObservedScenarioBHarnessComparison({
        profile: 'smoke',
        lagrangeAdapter: asyncAdapter,
        tidbAdapter: asyncAdapter,
      }),
      /returned a Promise to synchronous comparison helper/u,
    );
  });

  it('executes warmup with distinct identities, awaits async adapters, and Withholds comparability without full fairness evidence', async () => {
    const ds = generateScenarioBRiskDataset({profileId: 'smoke', seed: 20261030});
    const seenPhases = [];
    const asyncOracleAdapter = async (req) => {
      assertScenarioBProductRequestClean(req);
      seenPhases.push(req.phase);
      await new Promise((resolve) => setTimeout(resolve, 1));
      return evaluateScenarioBRequestOracle(ds, req);
    };
    const report = await runAsyncObservedScenarioBHarnessComparison({
      dataset: ds,
      lagrangeAdapter: asyncOracleAdapter,
      tidbAdapter: asyncOracleAdapter,
    });
    assert.equal(report.warmupEvidence.lagrange.warmStateVerified, true);
    assert.equal(report.warmupEvidence.tidb.warmStateVerified, true);
    assert.ok(arrayIncludes(seenPhases, 'warmup'));
    assert.ok(arrayIncludes(seenPhases, 'measurement'));
    // Without movement, edge counters, pushdown verification, and resource parity,
    // adapter presence alone must NOT make the report comparable!
    assert.equal(report.comparable, false);
    assert.equal(report.movementComparison.status, 'not measured');
    assert.equal(report.edgeSummary.crossIslandBytesPerRequest, null);

    // Fairness gate requires positive evidence for all 7 checks and adapter rejects unknown targetId
    const emptyGate = evaluateScenarioBFairnessGate({});
    assert.equal(emptyGate.comparable, false);
    assert.equal(emptyGate.failedChecks.length, 7);
    await assert.rejects(
      () => createScenarioBTargetAdapter({
        targetId: 'non-existent-target',
        dataset: ds,
      }),
      /Unknown comparative configuration targetId/u,
    );
  });
});

describe('Workstream 7 & 8: All 14 Configurations End-to-End Execution & DECISION_THROUGHPUT Claim Admission', () => {
  it('fails closed when compiled service invoker or Valkey RESP client is missing', async () => {
    const noLagrangeSvc = await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      subkind: 'fan-out',
      omitServiceInvoker: true,
    });
    assert.equal(noLagrangeSvc.output.observations.runStatus, 'setup-failed');
    assert.equal(noLagrangeSvc.output.observations.setup.code, 'COMPILED_RISK_SERVICE_MISSING');

    const noIgniteJob = await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.IGNITE3_COLOCATED_COMPUTE,
      subkind: 'fan-out',
      omitServiceInvoker: true,
    });
    assert.equal(noIgniteJob.output.observations.runStatus, 'setup-failed');
    assert.equal(noIgniteJob.output.observations.setup.code, 'COLOCATED_COMPUTE_JOB_MISSING');

    const noValkey = await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH,
      subkind: 'fan-out',
      omitValkeyEndpoint: true,
    });
    assert.equal(noValkey.output.observations.runStatus, 'setup-failed');
    assert.equal(noValkey.output.observations.setup.code, 'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE');
  });

  it('verifies TCP RESP2 Valkey client, distinct sync/async preload maintenance, zero SQL during Valkey decisions, and independent dataset readback checksums', async () => {
    const product = createFakeOltpProduct(FAKE_PRODUCT_FAULT.NONE);
    const valkeyServer = await startLocalResp2ValkeyServer();
    const client = createValkeyRespClient({host: valkeyServer.host, port: valkeyServer.port});
    try {
      await client.connect();
      assert.equal(await client.ping(), 'PONG');
      assert.equal(await client.set('test-key', 'val-1'), 'OK');
      assert.equal(await client.get('test-key'), 'val-1');
      assert.equal(await client.rpush('test-list', 'a', 'b'), 2);
      assert.deepEqual(await client.lrange('test-list', 0, -1), ['a', 'b']);
      assert.equal(await client.del('test-key'), 1);
      assert.equal(await client.flushdb(), 'OK');
      assert.equal(await client.dbsize(), 0);

      const syncOut = await runScenarioBDriverForTarget({
        targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH,
        subkind: 'fan-out',
      });
      assert.equal(syncOut.run.observations.accounting.committed, 8);
      assert.equal(
        syncOut.run.observations.requests[0].effectSummary.preloadMode,
        'synchronous-write-through',
      );
      assert.equal(
        syncOut.run.deployment.dataset.verification.checksumSource,
        'observed-storage-readback',
      );
      assert.equal(
        typeof syncOut.run.deployment.dataset.verification.observedValkeyLogicalChecksum,
        'string',
      );

      const asyncOut = await runScenarioBDriverForTarget({
        targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM,
        subkind: 'fan-out',
      });
      assert.equal(asyncOut.run.observations.accounting.committed, 8);
      assert.equal(
        asyncOut.run.observations.requests[0].effectSummary.preloadMode,
        'asynchronous-cdc-stream',
      );
      // Verify Valkey preload measurement requests issued only RESP LRANGE commands, zero SQL
      for (const req of asyncOut.run.observations.requests) {
        for (const stmt of req.attempts[0].statements) {
          const cmdText = typeof stmt === 'string' ? stmt : stmt.sql;
          assert.equal(stringIncludes(cmdText, 'LRANGE scenario-b:events:'), true, cmdText);
          assert.equal(stringIncludes(cmdText, 'SELECT'), false, cmdText);
        }
      }

      // Independent dataset checksum readback detects single-cell corruption even with same row count
      const ds = generateScenarioBRiskDataset({profileId: 'smoke', seed: 20261030});
      const pgClient = product.createPgClient({});
      await pgClient.connect();
      const adapter = await createScenarioBTargetAdapter({
        targetId: SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY,
        dataset: ds,
        endpoint: ENDPOINT,
        createPgClient: product.createPgClient,
      });
      await adapter.prepareDataset();
      const snapBefore = await adapter.observeDatasetSnapshot();
      assert.equal(snapBefore.checksumSource, 'observed-storage-readback');
      const snapAfter = await readObservedDatasetSnapshot({
        executeSql: async (sql, params) => {
          const rows = (await pgClient.query(sql, params)).rows;
          if (stringIncludes(sql, 'FROM account_events')) {
            return [
              {...rows[0], risk_points: Number(rows[0].risk_points) + 77},
              ...arraySlice(rows, 1),
            ];
          }
          return rows;
        },
      });
      assert.deepEqual(snapAfter.tableRows, snapBefore.tableRows);
      assert.notEqual(snapAfter.logicalChecksum, snapBefore.logicalChecksum);
      await adapter.close();
      await pgClient.end();
    } finally {
      await client.quit();
      await valkeyServer.close();
    }
  });

  it('executes all 14 configurations through executeBenchmarkWorkload and admits valid Scenario B runs while rejecting fake-product fixture runs', async () => {
    for (const targetId of ALL_SCENARIO_B_TARGET_IDS) {
      const {run, output} = await runScenarioBDriverForTarget({
        targetId,
        subkind: 'fan-out',
        repetition: 1,
      });
      assert.equal(output.dispatch.status, 'executed', targetId);
      assert.equal(run.observations.accounting.committed, 8, targetId);
      assert.equal(run.correctness.finalState.status, 'reconciled', targetId);
      assert.equal(run.correctness.scenarioBVerification.warmupDistinctFromMeasurement, true);
      assert.equal(run.correctness.scenarioBVerification.emulatedProduct, false, targetId);
    }

    // Fake-product fixture run is structurally rejected with EMULATED_PRODUCT
    const fake1 = (await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.TIDB_TIKV,
      subkind: 'fan-out',
      repetition: 1,
      workload: SUFFICIENT_SCENARIO_B_WORKLOAD,
      useFakeProduct: true,
    })).run;
    const fake2 = (await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.TIDB_TIKV,
      subkind: 'fan-out',
      repetition: 2,
      workload: SUFFICIENT_SCENARIO_B_WORKLOAD,
      useFakeProduct: true,
    })).run;
    const fakeHeader = buildScenarioBHeaderForRuns([fake1, fake2], {useFakeProduct: true});
    const fakeClaim = buildScenarioBClaim(SCENARIO_B_TARGET_ID.TIDB_TIKV, 'fan-out', 1);
    const fakeCell = evaluateBenchmarkClaimAdmission({
      claim: fakeClaim,
      runs: [{file: 'raw.ndjson', run: fake1}, {file: 'raw.ndjson', run: fake2}],
      campaignHeaders: new Map([[fakeHeader.campaignId, fakeHeader]]),
      retainedReferences: [],
      invalidations: [],
    });
    assert.equal(fakeCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(fakeCell.reasons, ADMISSION_REASON.EMULATED_PRODUCT));
    assert.ok(arrayIncludes(fakeCell.reasons, ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED));

    // Even when createFakeOltpProduct is wrapped in an outer object that strips top-level
    // isFakeProductDriver and product identity is replaced, query-result provenance still taints it
    const wrappedFake1 = (await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY,
      subkind: 'fan-out',
      repetition: 1,
      workload: SUFFICIENT_SCENARIO_B_WORKLOAD,
      useWrappedFakeProduct: true,
    })).run;
    const wrappedFake2 = (await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY,
      subkind: 'fan-out',
      repetition: 2,
      workload: SUFFICIENT_SCENARIO_B_WORKLOAD,
      useWrappedFakeProduct: true,
    })).run;
    const wrappedHeader = buildScenarioBHeaderForRuns([wrappedFake1, wrappedFake2]);
    const wrappedClaim = buildScenarioBClaim(SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY, 'fan-out', 1);
    const wrappedCell = evaluateBenchmarkClaimAdmission({
      claim: wrappedClaim,
      runs: [{file: 'raw.ndjson', run: wrappedFake1}, {file: 'raw.ndjson', run: wrappedFake2}],
      campaignHeaders: new Map([[wrappedHeader.campaignId, wrappedHeader]]),
      retainedReferences: [],
      invalidations: [],
    });
    assert.equal(wrappedCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(wrappedCell.reasons, ADMISSION_REASON.EMULATED_PRODUCT));
    assert.ok(arrayIncludes(wrappedCell.reasons, ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED));

    // Full sufficient paired run (2 repetitions x 100 committed decisions) with real compiled WASM service admitted as VALID_OBSERVED
    const r1 = (await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      subkind: 'fan-out',
      repetition: 1,
      workload: SUFFICIENT_SCENARIO_B_WORKLOAD,
    })).run;
    const r2 = (await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      subkind: 'fan-out',
      repetition: 2,
      workload: SUFFICIENT_SCENARIO_B_WORKLOAD,
    })).run;
    const header = buildScenarioBHeaderForRuns([r1, r2]);
    const claim = buildScenarioBClaim(SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, 'fan-out', 1);
    const cell = evaluateBenchmarkClaimAdmission({
      claim,
      runs: [{file: 'raw.ndjson', run: r1}, {file: 'raw.ndjson', run: r2}],
      campaignHeaders: new Map([[header.campaignId, header]]),
      retainedReferences: [],
      invalidations: [],
    });
    assert.equal(cell.status, CLAIM_CELL_STATUS.VALID_OBSERVED, arrayJoin(cell.reasons, ', '));
    assert.equal(cell.metrics.accounting.committed, 200);
    assert.equal(cell.metrics.capacity.byRate[0].repetitions, 2);
    assert.equal(
      typeof cell.metrics.capacity.byRate[0].terminalCompletedPerSec.mean,
      'number',
    );
  });

  it('rejects every Scenario B DECISION_THROUGHPUT negative-control violation in claim admission', async () => {
    const base1 = (await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      subkind: 'fan-out',
      repetition: 1,
    })).run;
    const base2 = (await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      subkind: 'fan-out',
      repetition: 2,
    })).run;
    const header = buildScenarioBHeaderForRuns([base1, base2]);
    const claim = buildScenarioBClaim(SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, 'fan-out', 1);

    const checkMutated = (mutate) => {
      const copy1 = structuredClone(base1);
      const copy2 = structuredClone(base2);
      mutate(copy1);
      sealFixtureRun(copy1, {keepFinalState: true});
      return evaluateBenchmarkClaimAdmission({
        claim,
        runs: [{file: 'raw.ndjson', run: copy1}, {file: 'raw.ndjson', run: copy2}],
        campaignHeaders: new Map([[header.campaignId, header]]),
        retainedReferences: [],
        invalidations: [],
      });
    };

    // 1. Model / local-oracle answering without product execution
    const modelCell = checkMutated((run) => {
      run.timingSource = 'deterministic-contract-model';
    });
    assert.equal(modelCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(modelCell.reasons, ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED));

    // 2. Zero executed product statements on a committed request
    const zeroStmtCell = checkMutated((run) => {
      run.observations.requests[0].effectSummary.executedProductStatementsCount = 0;
    });
    assert.equal(zeroStmtCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(zeroStmtCell.reasons, ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED));

    // 3. Unawaited async Promise
    const promiseCell = checkMutated((run) => {
      run.observations.requests[0].effectSummary.unawaitedPromise = true;
    });
    assert.equal(promiseCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(promiseCell.reasons, ADMISSION_REASON.UNAWAITED_ASYNC_PROMISE));

    // 4. Wrong intermediate stage digest
    const stageDigestCell = checkMutated((run) => {
      run.observations.requests[0].effectSummary.stageDigests.merchant = '0'.repeat(64);
    });
    assert.equal(stageDigestCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(
      arrayIncludes(stageDigestCell.reasons, ADMISSION_REASON.SCENARIO_B_STAGE_DIGEST_MISMATCH),
    );

    // 5. Wrong final decision / oracle mismatch
    const decisionCell = checkMutated((run) => {
      run.observations.requests[0].effectSummary.decision = 'APPROVE';
    });
    assert.equal(decisionCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(decisionCell.reasons, ADMISSION_REASON.SCENARIO_B_ORACLE_MISMATCH));

    // 6. Serial execution labelled as concurrent fan-out (or non-overlapping 3-slot spans)
    const serialFanOutCell = checkMutated((run) => {
      run.observations.requests[0].effectSummary.fanOutConcurrent = false;
      run.observations.requests[0].effectSummary.concurrencyMode = 'serial';
    });
    assert.equal(serialFanOutCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(serialFanOutCell.reasons, ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION));

    const nonOverlappingFanOutCell = checkMutated((run) => {
      const spans = run.observations.requests[0].effectSummary.stageSpans;
      spans[1] = {...spans[1], slotIndex: 0, startedAtMs: 10, endedAtMs: 20};
      spans[2] = {...spans[2], slotIndex: 1, startedAtMs: 30, endedAtMs: 40};
      spans[3] = {...spans[3], slotIndex: 2, startedAtMs: 50, endedAtMs: 60};
    });
    assert.equal(nonOverlappingFanOutCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(
      arrayIncludes(nonOverlappingFanOutCell.reasons, ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION),
    );

    // 7. Response over 1 KiB despite self-reported decisionBytes <= 1024
    const over1KibCell = checkMutated((run) => {
      run.observations.requests[0].effectSummary.decisionBytes = 120;
      run.observations.requests[0].effectSummary.serializedResponseBytes = 2048;
    });
    assert.equal(over1KibCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(over1KibCell.reasons, ADMISSION_REASON.SCENARIO_B_RESPONSE_OVER_1KIB));

    // 8. Missing preload data
    const preloadMissingCell = checkMutated((run) => {
      run.observations.requests[0].effectSummary.preloadVerified = false;
    });
    assert.equal(preloadMissingCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(preloadMissingCell.reasons, ADMISSION_REASON.PRELOAD_DATA_MISSING));

    // 9. Replayed warmup identity in measurement
    const warmupReplayCell = checkMutated((run) => {
      const warmupInvId = run.observations.warmup.warmupInvocationIds[0];
      run.observations.requests[0].effectSummary.invocationId = warmupInvId;
    });
    assert.equal(warmupReplayCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(warmupReplayCell.reasons, ADMISSION_REASON.WARMUP_IDENTITY_REPLAYED));

    // 10. Claimed remote traffic or movement without execution evidence
    const unobservedMoveCell = checkMutated((run) => {
      run.correctness.scenarioBVerification.movementClaimed = true;
      run.measurementProvenance = {movementSource: 'not-measured'};
    });
    assert.equal(unobservedMoveCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(
      arrayIncludes(
        unobservedMoveCell.reasons,
        ADMISSION_REASON.UNOBSERVED_REMOTE_TRAFFIC_OR_MOVEMENT,
      ),
    );

    // 11. Mutated read-only history tables or checksum during measurement
    const mutatedHistoryCell = checkMutated((run) => {
      run.correctness.finalState.after.tableRows.account_events += 5;
    });
    assert.equal(mutatedHistoryCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(mutatedHistoryCell.reasons, ADMISSION_REASON.FINAL_STATE_UNRECONCILED));

    const mutatedChecksumCell = checkMutated((run) => {
      run.correctness.finalState.after.logicalChecksum = `sha256:${'f'.repeat(64)}`;
    });
    assert.equal(mutatedChecksumCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(
      arrayIncludes(mutatedChecksumCell.reasons, ADMISSION_REASON.FINAL_STATE_UNRECONCILED),
    );

    // 12. Missing compiled service artifact digest on Lagrange
    const missingArtifactDigestCell = checkMutated((run) => {
      run.observations.requests[0].effectSummary.compiledServiceArtifactDigest = null;
    });
    assert.equal(missingArtifactDigestCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(
      arrayIncludes(
        missingArtifactDigestCell.reasons,
        ADMISSION_REASON.COMPILED_RISK_SERVICE_MISSING,
      ),
    );

    // 13. Placeholder fixture imageRef rejected as EMULATED_PRODUCT
    const fixtureImageCell = checkMutated((run) => {
      run.identity.products[0].imageRef = 'example/lagrange:fixture';
    });
    assert.equal(fixtureImageCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(fixtureImageCell.reasons, ADMISSION_REASON.EMULATED_PRODUCT));

    // 14. Separate committedPerSec vs terminalCompletedPerSec
    const sampleAccounting = {
      offered: 100,
      issued: 100,
      unissued: 0,
      committed: 75,
      abortedBySpecification: 0,
      conflictExhausted: 0,
      terminalFailures: {
        product_error: 25,
        transport_failure: 0,
        correctness_failure: 0,
        harness_fault: 0,
      },
      unresolved: 0,
    };
    const rates = summarizeBenchmarkRates(sampleAccounting, {scheduledMs: 5000, drainMs: 5000});
    assert.equal(rates.committedPerSec, 15);
    assert.equal(rates.terminalCompletedPerSec, 20);
    assert.equal(benchmarkTerminalCompletedCount(sampleAccounting), 100);
  });
});

describe('Workstream 7: Topology Impairment & Live Movement Execution Hooks', () => {
  it('applies tc netem impairment, diffs directional edge counters, and guarantees restoration on failure', async () => {
    const topology = buildScenarioBLatencyGroupTopology({
      topologyProfile: SCENARIO_B_TOPOLOGY_PROFILE.THREE_ISLAND_FIVE_NODE_RF3,
      interIslandRttMs: 12,
    });
    const hostByNodeId = new Map([
      ['node-1', '10.0.0.1'],
      ['node-2', '10.0.0.2'],
      ['node-3', '10.0.0.3'],
      ['node-4', '10.0.0.4'],
      ['node-5', '10.0.0.5'],
    ]);
    const hostMetaByIp = new Map([
      ['10.0.0.1', {primaryIface: 'eth0'}],
      ['10.0.0.2', {primaryIface: 'eth0'}],
      ['10.0.0.3', {primaryIface: 'eth0'}],
      ['10.0.0.4', {primaryIface: 'eth0'}],
      ['10.0.0.5', {primaryIface: 'eth0'}],
    ]);
    const netemActive = new Set();
    const sshRun = async (host, _opts, cmd) => {
      if (stringIncludes(cmd, 'tc qdisc replace')) {
        netemActive.add(host);
        return '';
      }
      if (stringIncludes(cmd, 'tc qdisc del')) {
        netemActive.delete(host);
        return '';
      }
      if (stringIncludes(cmd, 'tc qdisc show')) {
        return netemActive.has(host) ? 'qdisc netem 8001: root delay 6.0ms' : 'qdisc fq_codel 0:';
      }
      return '';
    };

    let counterPoll = 0;
    const readEdgeCounters = async () => {
      counterPoll += 1;
      const mult = counterPoll === 1 ? 1 : 2;
      return [
        {fromNodeId: 'node-1', toNodeId: 'node-3', packets: 10 * mult, bytes: 1280 * mult},
        {fromNodeId: 'node-1', toNodeId: 'node-2', packets: 4 * mult, bytes: 256 * mult},
      ];
    };

    const result = await withScenarioBLatencyGroupImpairment(
      {topology, hostByNodeId, hostMetaByIp, sshRun, readEdgeCounters},
      async ({impairment}) => {
        assert.equal(impairment.applied, true);
        assert.equal(netemActive.size, 5);
        return {completedRequests: 4};
      },
    );
    assert.equal(netemActive.size, 0, 'netem must be restored after window');
    assert.equal(result.restoration.restored, true);
    assert.equal(result.edgeSummary.crossIslandBytes, 1280);
    assert.equal(result.edgeSummary.intraIslandBytes, 256);
    assert.equal(result.edgeSummary.crossIslandBytesPerRequest, 320);

    // Even when the callback throws, restoration is guaranteed
    await assert.rejects(
      withScenarioBLatencyGroupImpairment(
        {topology, hostByNodeId, hostMetaByIp, sshRun},
        async () => {
          assert.equal(netemActive.size, 5);
          throw new Error('simulated workload error');
        },
      ),
      (err) => err.message === 'simulated workload error' && err.restoration?.restored === true,
    );
    assert.equal(netemActive.size, 0);
  });

  it('executes live placement movement subphase concurrently with duringMove requests and refuses missing measured bytesMoved', async () => {
    const ds = generateScenarioBRiskDataset({profileId: 'smoke', seed: 20261030});
    const movePlan = createScenarioBMovementPlan({
      preMoveRequests: 4,
      duringMoveRequests: 4,
      postMoveRequests: 4,
    });
    let currentLeader = 'node-1';
    const report = await executeLiveScenarioBMovementSubphase({
      system: 'lagrange',
      dataset: ds,
      movementPlan: movePlan,
      executeDecision: async (req) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return {
          ...evaluateScenarioBRequestOracle(ds, req),
          serviceIdentity: movePlan.serviceIdentity,
          staleRouteRedirectCount: 0,
        };
      },
      triggerPartitionMove: async ({targetNodeId}) => {
        await new Promise((resolve) => setTimeout(resolve, 4));
        currentLeader = targetNodeId;
        return {
          bytesMoved: 4194304,
          routingConvergenceMs: 22.5,
          automaticServiceColocationConverged: true,
          externalCoordinatorReconfigRequired: false,
        };
      },
      observePlacement: async () => ({leaderNodeId: currentLeader}),
    });
    assert.equal(report.comparable, true);
    assert.equal(report.oracleAndIdentityPreserved, true);
    assert.equal(report.failedRequestCount, 0);
    assert.equal(report.routingConvergenceMs, 22.5);
    assert.ok(report.overlappingDuringMoveRequestCount > 0);
    assert.equal(report.placementTransition.beforePlacement.leaderNodeId, 'node-1');
    assert.equal(report.placementTransition.afterPlacement.leaderNodeId, 'node-3');

    // Omitting measured bytesMoved must NOT fall back to planned replicaBytesToMove
    let leaderNoBytes = 'node-1';
    const noBytesReport = await executeLiveScenarioBMovementSubphase({
      system: 'lagrange',
      dataset: ds,
      movementPlan: movePlan,
      executeDecision: async (req) => ({
        ...evaluateScenarioBRequestOracle(ds, req),
        serviceIdentity: movePlan.serviceIdentity,
        staleRouteRedirectCount: 0,
      }),
      triggerPartitionMove: async ({targetNodeId}) => {
        leaderNoBytes = targetNodeId;
        return {
          routingConvergenceMs: 18.0,
          automaticServiceColocationConverged: true,
          externalCoordinatorReconfigRequired: false,
        };
      },
      observePlacement: async () => ({leaderNodeId: leaderNoBytes}),
    });
    assert.equal(noBytesReport.dataPlacementBytesMoved, null);
    assert.equal(noBytesReport.comparable, false);
  });

  it('deploys and verifies readiness of comparative Scenario B targets via deployComparativeTarget', async () => {
    let containerSeq = 0;
    let firstContainerOfArm = null;
    const cannedResponses = [
      ['citus_get_active_worker_nodes', '10.0.0.2\n10.0.0.3\n'],
      ['pg_isready', 'accepting connections\n'],
      ['yb_servers()', '10.0.0.1\n10.0.0.2\n10.0.0.3\n'],
      ['ignite3 cluster topology physical', '10.0.0.1 10.0.0.2 10.0.0.3\n'],
      ['SELECT version()', 'PostgreSQL 17.6 / YugabyteDB 2024.2.8.0\n'],
      ['valkey-server --version', 'Valkey server v=8.0.6\n'],
      ['ignite3 --version', 'Apache Ignite 3.0.0\n'],
      ['PING', 'PONG\n'],
      ['docker info', 'overlay2|[]\n'],
      [
        'docker image inspect',
        JSON.stringify({
          RepoDigests: [`example@sha256:${'a'.repeat(64)}`],
          RootFS: {Layers: [`sha256:${'b'.repeat(64)}`]},
          Config: {Labels: null},
          Created: '2026-11-29T00:00:00Z',
        }),
      ],
    ];
    const fakeSsh = async (_host, _opts, cmd) => {
      const matched = arrayFind(cannedResponses, ([token]) => stringIncludes(cmd, token));
      if (matched) return matched[1];
      if (stringIncludes(cmd, 'listener-probe')) {
        return firstContainerOfArm && stringIncludes(cmd, firstContainerOfArm) ?
          'owner=yes\n' : 'owner=no\n';
      }
      if (stringIncludes(cmd, 'docker inspect')) {
        return JSON.stringify({
          State: {Running: true, StartedAt: '2026-11-29T12:00:00Z'},
          Config: {Image: 'example:1.0', Entrypoint: ['serve'], Cmd: []},
          Image: `sha256:${'c'.repeat(64)}`,
          Id: firstContainerOfArm || 'a'.repeat(64),
          Name: '/ctr',
          Mounts: [],
        });
      }
      if (stringIncludes(cmd, 'docker run -d')) {
        containerSeq += 1;
        const hexId = stringPadStart(containerSeq.toString(16), 64, '0');
        if (!firstContainerOfArm) firstContainerOfArm = hexId;
        return `${hexId}\n`;
      }
      return 'ok\n';
    };

    for (const targetId of [
      SCENARIO_B_TARGET_ID.CITUS_SQL_SERVICE,
      SCENARIO_B_TARGET_ID.CITUS_DISTRIBUTED_FUNCTION,
      SCENARIO_B_TARGET_ID.YUGABYTEDB_YSQL_RF3,
      SCENARIO_B_TARGET_ID.YUGABYTEDB_STORED_PROC,
      SCENARIO_B_TARGET_ID.IGNITE3_COLOCATED_COMPUTE,
      SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH,
      SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM,
    ]) {
      firstContainerOfArm = null;
      const deployed = await deployComparativeTarget(targetId, {
        hosts: ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.5'],
        campaignId: 'camp-deploy-b',
        sshRun: fakeSsh,
      });
      assert.equal(deployed.targetId, targetId);
      assert.equal(deployed.readiness.state, 'ready', targetId);
      assert.ok(deployed.roles.length >= 1, targetId);
      for (const productPin of deployed.identity.products) {
        assert.equal(typeof productPin.reportedVersion, 'string', targetId);
        assert.ok(productPin.reportedVersion.length > 0, targetId);
      }
    }
  });
});
