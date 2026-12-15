/**
 * Discriminating unit and negative-control tests for Scenario B across all 14
 * canonical configurations.
 */
import assert from 'node:assert/strict';
import {after, before, describe, it} from 'node:test';

import {
  ADMISSION_REASON,
  CLAIM_CELL_STATUS,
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
  sealFixtureRun,
} from '../comparative-benchmark-fixtures.js';
import {deployComparativeTarget} from '../real-product-cluster-deployers.js';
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
  evaluateScenarioBRequestOracle,
  verifyScenarioBDecisionResult,
} from '../scenario-b-risk-oracle.js';
import {
  buildLagrangeHttpServiceResponse,
  createScenarioBTargetAdapter,
  readObservedDatasetSnapshot,
} from '../scenario-b-workload-adapters.js';
import {
  FAKE_PRODUCT_FAULT,
  createFakeOltpProduct,
  startLocalResp2ValkeyServer,
} from './real-product-workload-driver-fake-product.js';
import {
  ENDPOINT,
  SUFFICIENT_SCENARIO_B_WORKLOAD,
  buildGenuineObservedLagrangeRecord,
  buildScenarioBClaim,
  createSharedScenarioBServiceHarness,
  ensureCompiledRiskService,
  runScenarioBDriverForTarget,
} from './scenario-b-campaign-test-helpers.js';

let sharedServiceHarness = null;
let cachedSufficientLagrangeOutputs = null;

before(async () => {
  await ensureCompiledRiskService();
  sharedServiceHarness = await createSharedScenarioBServiceHarness();
});

after(async () => {
  if (sharedServiceHarness) {
    await sharedServiceHarness.shutdown();
    sharedServiceHarness = null;
  }
});

function runDriver(options) {
  return runScenarioBDriverForTarget({sharedServiceHarness, ...options});
}

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySlice = Function.call.bind(Array.prototype.slice);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringPadStart = Function.call.bind(String.prototype.padStart);

describe('Workstream 4: Single Canonical Configuration Registry (All 14 Configurations)', () => {
  it('registers all 14 configurations with distinct identities, truthful labels, and resource budgets', () => {
    assert.equal(SCENARIO_B_CONFIGURATIONS.length, 14);
    assert.equal(new Set(ALL_SCENARIO_B_TARGET_IDS).size, 14);
    for (const pgHaId of [
      SCENARIO_B_TARGET_ID.PG_SYNC_STANDBY_HA, SCENARIO_B_TARGET_ID.PG_PLPGSQL_SYNC_STANDBY_HA,
    ]) {
      const cfg = getScenarioBConfiguration(pgHaId);
      assert.equal(cfg.replicationContract.claimsPatroni, false);
      assert.equal(cfg.replicationContract.haManager, null);
      assert.match(cfg.label, /synchronous_standby_names/u);
      assert.equal(/Patroni/u.test(cfg.label), false);
    }
    for (const citusId of [
      SCENARIO_B_TARGET_ID.CITUS_SQL_SERVICE, SCENARIO_B_TARGET_ID.CITUS_DISTRIBUTED_FUNCTION,
    ]) {
      const cfg = getScenarioBConfiguration(citusId);
      assert.equal(cfg.engineFamily, SCENARIO_B_ENGINE_FAMILY.CITUS);
      assert.equal(cfg.replicationContract.requiresShardReplicationVerification, true);
    }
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
      'sequential', COMPARATIVE_SCENARIO_B_CAPACITY_PROFILE,
    );
    const capManifest = buildComparativeCampaignManifest({
      campaignId: 'camp-all14-cap', profile: shapeProfile, targets: ALL_SCENARIO_B_TARGET_IDS,
    });
    assert.equal(capManifest.comparable, true);
    assert.equal(capManifest.runs.length, 14 * 14 * 2);
    assert.equal(
      new Set(arrayMap(capManifest.runs, (r) => r.claimKey)).size, capManifest.runs.length,
    );
  });
});

describe('Workstream 6: Deterministic Working-Set Profiles, Independent Oracle & 1 KiB Bound', () => {
  it('generates actual deterministic payload content and preserves all 4 graph shapes as history grows', () => {
    for (const profileId of [
      SCENARIO_B_DATA_PROFILE.SMOKE, SCENARIO_B_DATA_PROFILE.RISK,
      SCENARIO_B_DATA_PROFILE.HEAVY_CORRELATION, SCENARIO_B_DATA_PROFILE.HEAVY_WORKING_SET,
    ]) {
      const ds = generateScenarioBRiskDataset({profileId, seed: 20261030});
      assert.ok(ds.dataAccounting.logicalContentBytes > 0);
      assert.ok(ds.dataAccounting.serializedTableJsonBytes > 0);
      assert.equal(ds.dataAccounting.verifiedLoadedData.status, 'unverified');
      assert.equal(ds.dataAccounting.physicalStorageBytes, null);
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
        assert.equal(observedShapes.has(shape), true, `Profile ${profileId} must preserve ${shape}`);
      }
    }
  });

  it('rejects any product request payload containing leaked oracle or expectation fields', () => {
    const clean = toScenarioBProductRequestPayload({
      requestId: 'req-1', accountId: 'acc-1', merchantId: 'mer-1',
      deviceId: 'dev-1', relatedAccountId: 'rel-1', amountCents: 1500,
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
    assert.throws(
      () => verifyScenarioBDecisionResult(oracle, {
        ...oracle, decisionBytes: 120, rawHistoryRowsShippedToClient: 'x'.repeat(1200),
      }),
      /Serialized response byte length .* exceeds 1 KiB limit/u,
    );
  });
});

describe('Workstream 6 & 7: Removal of Synthetic Timing and Default-Metric Paths', () => {
  it('refuses unawaited Promise-returning adapters in synchronous runObservedScenarioBHarnessComparison', () => {
    const asyncAdapter = async () => ({});
    assert.throws(
      () => runObservedScenarioBHarnessComparison({
        profile: 'smoke', lagrangeAdapter: asyncAdapter, tidbAdapter: asyncAdapter,
      }),
      /returned a Promise to synchronous comparison helper/u,
    );
  });

  it('executes warmup with distinct identities, awaits async adapters, and withholds comparability without full fairness evidence', async () => {
    const ds = generateScenarioBRiskDataset({profileId: 'smoke', seed: 20261030});
    const seenPhases = [];
    const asyncOracleAdapter = async (req) => {
      assertScenarioBProductRequestClean(req);
      seenPhases.push(req.phase);
      await new Promise((resolve) => setTimeout(resolve, 1));
      return evaluateScenarioBRequestOracle(ds, req);
    };
    const report = await runAsyncObservedScenarioBHarnessComparison({
      dataset: ds, lagrangeAdapter: asyncOracleAdapter, tidbAdapter: asyncOracleAdapter,
    });
    assert.equal(report.warmupEvidence.lagrange.warmStateVerified, true);
    assert.equal(report.warmupEvidence.tidb.warmStateVerified, true);
    assert.ok(arrayIncludes(seenPhases, 'warmup'));
    assert.ok(arrayIncludes(seenPhases, 'measurement'));
    assert.equal(report.comparable, false);
    assert.equal(report.movementComparison.status, 'not measured');
    assert.equal(report.edgeSummary.crossIslandBytesPerRequest, null);
    const emptyGate = evaluateScenarioBFairnessGate({});
    assert.equal(emptyGate.comparable, false);
    assert.equal(emptyGate.failedChecks.length, 7);
    await assert.rejects(
      () => createScenarioBTargetAdapter({targetId: 'non-existent-target', dataset: ds}),
      /Unknown comparative configuration targetId/u,
    );
  });
});

describe('Workstream 7 & 8: All 14 Configurations End-to-End Execution & DECISION_THROUGHPUT Claim Admission', () => {
  it('fails closed when compiled service invoker, Valkey RESP client, or logical CDC slot is missing', async () => {
    const noLagrangeSvc = await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, subkind: 'fan-out', omitServiceInvoker: true,
    });
    assert.equal(noLagrangeSvc.output.observations.runStatus, 'setup-failed');
    assert.equal(noLagrangeSvc.output.observations.setup.code, 'COMPILED_RISK_SERVICE_MISSING');

    const noIgniteJob = await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.IGNITE3_COLOCATED_COMPUTE,
      subkind: 'fan-out', omitServiceInvoker: true,
    });
    assert.equal(noIgniteJob.output.observations.runStatus, 'setup-failed');
    assert.equal(noIgniteJob.output.observations.setup.code, 'COLOCATED_COMPUTE_JOB_MISSING');

    const noValkey = await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH,
      subkind: 'fan-out', omitValkeyEndpoint: true,
    });
    assert.equal(noValkey.output.observations.runStatus, 'setup-failed');
    assert.equal(noValkey.output.observations.setup.code, 'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE');
  });

  it('verifies TCP RESP2 Valkey client, test_decoding CDC preload, public HTTP service ingress, and independent dataset readback checksums', async () => {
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

      const [syncOut, asyncOut, httpLagrange] = await Promise.all([
        runDriver({
          targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH, subkind: 'fan-out',
        }),
        runDriver({
          targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM, subkind: 'fan-out',
        }),
        runDriver({
          targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
          subkind: 'fan-out',
          useHttpIngress: true,
          omitServiceInvoker: true,
        }),
      ]);
      assert.equal(syncOut.run.observations.accounting.committed, 8);
      assert.equal(
        syncOut.run.observations.requests[0].effectSummary.preloadMode, 'synchronous-write-through',
      );

      assert.equal(asyncOut.run.observations.accounting.committed, 8);
      assert.equal(
        asyncOut.run.observations.requests[0].effectSummary.preloadMode, 'asynchronous-cdc-stream',
      );
      assert.equal(asyncOut.run.deployment.dataset.verification.cdcSlotPlugin, 'test_decoding');
      assert.ok(asyncOut.run.deployment.dataset.verification.cdcDecodedChanges > 0);
      for (const req of asyncOut.run.observations.requests) {
        for (const stmt of req.attempts[0].statements) {
          const cmdText = typeof stmt === 'string' ? stmt : stmt.sql;
          assert.equal(stringIncludes(cmdText, 'LRANGE scenario-b:events:'), true, cmdText);
          assert.equal(stringIncludes(cmdText, 'SELECT'), false, cmdText);
        }
      }

      // Public HTTP service ingress deployment & invocation for Lagrange
      assert.equal(httpLagrange.run.observations.accounting.committed, 8);
      assert.equal(httpLagrange.run.correctness.scenarioBVerification.emulatedProduct, true);
      assert.equal(httpLagrange.run.measurementProvenance.emulatedProduct, true);
      assert.equal(
        httpLagrange.run.observations.requests[0].effectSummary.emulatedProduct, true,
      );
      const firstHttpStmt = httpLagrange.run.observations.requests[0].attempts[0].statements[0];
      assert.equal(firstHttpStmt.sql, 'HTTP POST /risk/decision');
      assert.equal(firstHttpStmt.receipt.kind, 'http-response');
      assert.equal(firstHttpStmt.receipt.statusCode, 200);

      const ds = generateScenarioBRiskDataset({profileId: 'smoke', seed: 20261030});
      const pgClient = product.createPgClient({});
      await pgClient.connect();
      const adapter = await createScenarioBTargetAdapter({
        targetId: SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY,
        dataset: ds, endpoint: ENDPOINT, createPgClient: product.createPgClient,
      });
      await adapter.prepareDataset();
      const snapBefore = await adapter.observeDatasetSnapshot();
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

  it('executes all 14 configurations through executeBenchmarkWorkload, rejects SQLite-double and fixture-laundered runs, and admits genuine observed records', async () => {
    const nonColocatedTargets = arrayFilter(
      ALL_SCENARIO_B_TARGET_IDS,
      (id) => getScenarioBConfiguration(id).executionMode !==
        SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE,
    );
    const colocatedTargets = arrayFilter(
      ALL_SCENARIO_B_TARGET_IDS,
      (id) => getScenarioBConfiguration(id).executionMode ===
        SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE,
    );
    const nonColocatedResults = await Promise.all(
      arrayMap(nonColocatedTargets, async (targetId) => ({
        targetId,
        ...(await runDriver({targetId, subkind: 'fan-out', repetition: 1})),
      })),
    );
    const colocatedResults = [];
    for (const targetId of colocatedTargets) {
      colocatedResults.push({
        targetId,
        ...(await runDriver({targetId, subkind: 'fan-out', repetition: 1})),
      });
    }
    for (const {targetId, run, output} of [...nonColocatedResults, ...colocatedResults]) {
      assert.equal(output.dispatch.status, 'executed', targetId);
      assert.equal(run.observations.accounting.committed, 8, targetId);
      assert.equal(run.correctness.finalState.status, 'reconciled', targetId);
      assert.equal(run.correctness.scenarioBVerification.warmupDistinctFromMeasurement, true);
      // SQLite contract double / in-process harness runs are truthfully stamped emulatedProduct: true
      assert.equal(run.correctness.scenarioBVerification.emulatedProduct, true, targetId);
    }

    // 1. SQLite contract double + fixture run is rejected with EMULATED_PRODUCT
    const sqliteDouble1 = await runDriver({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, subkind: 'fan-out',
      repetition: 1, workload: SUFFICIENT_SCENARIO_B_WORKLOAD,
    });
    const sqliteDouble2 = await runDriver({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, subkind: 'fan-out',
      repetition: 2, workload: SUFFICIENT_SCENARIO_B_WORKLOAD,
    });
    cachedSufficientLagrangeOutputs = [sqliteDouble1.output, sqliteDouble2.output];
    const fixtureHeader = buildFixtureHeader({
      campaignId: sqliteDouble1.run.campaignId,
      targetIds: ['lagrange'],
      harness: sqliteDouble1.run.identity.harness,
    });
    const claim = buildScenarioBClaim(SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, 'fan-out', 1);
    const sqliteDoubleCell = evaluateBenchmarkClaimAdmission({
      claim,
      runs: [
        {file: 'raw.ndjson', run: sqliteDouble1.run},
        {file: 'raw.ndjson', run: sqliteDouble2.run},
      ],
      campaignHeaders: new Map([[fixtureHeader.campaignId, fixtureHeader]]),
      retainedReferences: [],
      invalidations: [],
    });
    assert.equal(sqliteDoubleCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(sqliteDoubleCell.reasons, ADMISSION_REASON.EMULATED_PRODUCT));
    assert.ok(
      arrayIncludes(sqliteDoubleCell.reasons, ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED),
    );

    // 2. Wrapped fake product is also rejected with EMULATED_PRODUCT
    const wrappedFakeResults = await Promise.all([
      runDriver({
        targetId: SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY, subkind: 'fan-out',
        repetition: 1, workload: SUFFICIENT_SCENARIO_B_WORKLOAD, useWrappedFakeProduct: true,
      }),
      runDriver({
        targetId: SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY, subkind: 'fan-out',
        repetition: 2, workload: SUFFICIENT_SCENARIO_B_WORKLOAD, useWrappedFakeProduct: true,
      }),
    ]);
    const [wrappedFake1, wrappedFake2] = arrayMap(wrappedFakeResults, (res) => res.run);
    const wrappedCell = evaluateBenchmarkClaimAdmission({
      claim: buildScenarioBClaim(SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY, 'fan-out', 1),
      runs: [{file: 'raw.ndjson', run: wrappedFake1}, {file: 'raw.ndjson', run: wrappedFake2}],
      campaignHeaders: new Map([[fixtureHeader.campaignId, fixtureHeader]]),
      retainedReferences: [],
      invalidations: [],
    });
    assert.equal(wrappedCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(wrappedCell.reasons, ADMISSION_REASON.EMULATED_PRODUCT));

    // 3. Genuine observed 3-node Lagrange record (2 repetitions x 100 committed decisions) admitted as VALID_OBSERVED
    const {run: r1, header} = buildGenuineObservedLagrangeRecord(sqliteDouble1.output, 1);
    const {run: r2} = buildGenuineObservedLagrangeRecord(sqliteDouble2.output, 2);
    const genuineClaim = buildScenarioBClaim(SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, 'fan-out', 3);
    const cell = evaluateBenchmarkClaimAdmission({
      claim: genuineClaim,
      runs: [{file: 'raw.ndjson', run: r1}, {file: 'raw.ndjson', run: r2}],
      campaignHeaders: new Map([[header.campaignId, header]]),
      retainedReferences: [],
      invalidations: [],
    });
    assert.equal(cell.status, CLAIM_CELL_STATUS.VALID_OBSERVED, arrayJoin(cell.reasons, ', '));
    assert.equal(cell.metrics.accounting.committed, 200);
    assert.equal(cell.metrics.capacity.byRate[0].repetitions, 2);
    assert.equal(typeof cell.metrics.capacity.byRate[0].terminalCompletedPerSec.mean, 'number');
  });

  it('rejects every Scenario B DECISION_THROUGHPUT negative-control violation in claim admission', async () => {
    const [out1, out2] = cachedSufficientLagrangeOutputs ?? [
      (await runDriver({
        targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, subkind: 'fan-out', repetition: 1,
      })).output,
      (await runDriver({
        targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, subkind: 'fan-out', repetition: 2,
      })).output,
    ];
    const {run: base1, header} = buildGenuineObservedLagrangeRecord(out1, 1);
    const {run: base2} = buildGenuineObservedLagrangeRecord(out2, 2);
    const claim = buildScenarioBClaim(SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, 'fan-out', 3);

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

    const cases = [
      [(run) => {
        run.timingSource = 'deterministic-contract-model';
      }, ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED],
      [(run) => {
        run.observations.requests[0].effectSummary.executedProductStatementsCount = 0;
      }, ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED],
      [(run) => {
        run.observations.requests[0].effectSummary.unawaitedPromise = true;
      }, ADMISSION_REASON.UNAWAITED_ASYNC_PROMISE],
      [(run) => {
        run.observations.requests[0].effectSummary.stageDigests.merchant = '0'.repeat(64);
      }, ADMISSION_REASON.SCENARIO_B_STAGE_DIGEST_MISMATCH],
      [(run) => {
        run.observations.requests[0].effectSummary.decision = 'APPROVE';
      }, ADMISSION_REASON.SCENARIO_B_ORACLE_MISMATCH],
      [(run) => {
        run.observations.requests[0].effectSummary.fanOutConcurrent = false;
        run.observations.requests[0].effectSummary.concurrencyMode = 'serial';
      }, ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION],
      [(run) => {
        const spans = run.observations.requests[0].effectSummary.stageSpans;
        spans[1] = {...spans[1], slotIndex: 0, startedAtMs: 10, endedAtMs: 20};
        spans[2] = {...spans[2], slotIndex: 1, startedAtMs: 30, endedAtMs: 40};
        spans[3] = {...spans[3], slotIndex: 2, startedAtMs: 50, endedAtMs: 60};
      }, ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION],
      [(run) => {
        const req = run.observations.requests[0];
        const s = req.executionStartedAtMs;
        const e = req.completedAtMs;
        req.effectSummary.stageSpans = arrayMap(req.effectSummary.stageSpans, (sp) => ({
          ...sp, startedAtMs: s, endedAtMs: e, completedAtMs: e,
        }));
      }, ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION],
      [(run) => {
        const spans = run.observations.requests[0].effectSummary.stageSpans;
        spans[1] = {...spans[1], slotIndex: 0, startedAtMs: 100, endedAtMs: 120};
        spans[2] = {...spans[2], slotIndex: 1, startedAtMs: 100, endedAtMs: 120};
        spans[3] = {...spans[3], slotIndex: 2, startedAtMs: 100, endedAtMs: 120};
      }, ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION],
      [(run) => {
        run.observations.requests[0].effectSummary.stageSpans = [];
      }, ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION],
      [(run) => {
        run.observations.requests[0].effectSummary.decisionBytes = 120;
        run.observations.requests[0].effectSummary.serializedResponseBytes = 2048;
      }, ADMISSION_REASON.SCENARIO_B_RESPONSE_OVER_1KIB],
      [(run) => {
        run.observations.requests[0].effectSummary.preloadVerified = false;
      }, ADMISSION_REASON.PRELOAD_DATA_MISSING],
      [(run) => {
        const warmupInvId = run.observations.warmup.warmupInvocationIds[0];
        run.observations.requests[0].effectSummary.invocationId = warmupInvId;
      }, ADMISSION_REASON.WARMUP_IDENTITY_REPLAYED],
      [(run) => {
        run.correctness.scenarioBVerification.movementClaimed = true;
        run.measurementProvenance = {movementSource: 'not-measured'};
      }, ADMISSION_REASON.UNOBSERVED_REMOTE_TRAFFIC_OR_MOVEMENT],
      [(run) => {
        run.correctness.finalState.after.tableRows.account_events += 5;
      }, ADMISSION_REASON.FINAL_STATE_UNRECONCILED],
      [(run) => {
        run.correctness.finalState.after.logicalChecksum = `sha256:${'f'.repeat(64)}`;
      }, ADMISSION_REASON.FINAL_STATE_UNRECONCILED],
      [(run) => {
        run.observations.requests[0].effectSummary.compiledServiceArtifactDigest = null;
      }, ADMISSION_REASON.COMPILED_RISK_SERVICE_MISSING],
      [(run) => {
        run.identity.products[0].imageRef = 'example/lagrange:fixture';
      }, ADMISSION_REASON.EMULATED_PRODUCT],
      [(run) => {
        run.identity.products[0].imageRef = 'postgres:17-alpine';
        run.identity.products[0].reportedVersion = 'PostgreSQL 17.2';
      }, ADMISSION_REASON.CANDIDATE_IMAGE_IS_COMPARATOR_IMAGE],
      [(run) => {
        const slotCid = `${'a'.repeat(56)}00000001`;
        run.identity.products[0].containerId = slotCid;
      }, ADMISSION_REASON.EMULATED_PRODUCT],
      [(run) => {
        run.deployment.hosts[0].hostId = 'lab-host-1';
        run.deployment.hosts[0].bootId = 'boot-1';
      }, ADMISSION_REASON.EMULATED_PRODUCT],
    ];

    for (const [mutate, expectedReason] of cases) {
      const mutatedCell = checkMutated(mutate);
      assert.equal(mutatedCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
      assert.ok(
        arrayIncludes(mutatedCell.reasons, expectedReason),
        `Expected ${expectedReason} in [${arrayJoin(mutatedCell.reasons, ', ')}]`,
      );
    }

    const sampleAccounting = {
      offered: 100, issued: 100, unissued: 0, committed: 75,
      abortedBySpecification: 0, conflictExhausted: 0,
      terminalFailures: {
        product_error: 25, transport_failure: 0, correctness_failure: 0, harness_fault: 0,
      },
      unresolved: 0,
    };
    const rates = summarizeBenchmarkRates(sampleAccounting, {scheduledMs: 5000, drainMs: 5000});
    assert.equal(rates.committedPerSec, 15);
    assert.equal(rates.terminalCompletedPerSec, 20);
    assert.equal(benchmarkTerminalCompletedCount(sampleAccounting), 100);
  });

  it('fails closed on HTTP responses omitting fanOutMaxInFlight or stageSpans, preserves emulatedProduct across HTTP JSON, and enforces comparator role engine alignment', async () => {
    const reg = {
      artifactDigest: `sha256:${'1'.repeat(64)}`,
      manifestDigest: `sha256:${'2'.repeat(64)}`,
      packageId: `service-package-${'3'.repeat(64)}`,
    };
    // (a) Omitting execution.fanOutMaxInFlight or stageSpans/servicesInvoked fails closed (no ?? 3 fabrication)
    const missingFanOutRes = buildLagrangeHttpServiceResponse({
      requestId: 'req-http-1',
      actualGraphShape: 'fan-out',
      stageDigests: {'account': 'a', 'merchant': 'b', 'device': 'c', 'related-account': 'd'},
      execution: {
        stageSpans: [
          {stageName: 'account', entityId: 'acc-1', slotIndex: 0, startedAtMs: 1, endedAtMs: 2},
          {stageName: 'merchant', entityId: 'mer-1', slotIndex: 0, startedAtMs: 3, endedAtMs: 10},
          {stageName: 'device', entityId: 'dev-1', slotIndex: 1, startedAtMs: 4, endedAtMs: 11},
          {stageName: 'related-account', entityId: 'rel-1', slotIndex: 2, startedAtMs: 5, endedAtMs: 12},
        ],
      },
    }, 0, 15, reg);
    assert.equal(missingFanOutRes.executionMetadata.fanOutMaxInFlight, 0);
    assert.equal(missingFanOutRes.executionMetadata.overlappingExecutionProven, false);
    assert.equal(missingFanOutRes.executionMetadata.fanOutConcurrent, false);

    const missingSpansRes = buildLagrangeHttpServiceResponse({
      requestId: 'req-http-2',
      actualGraphShape: 'fan-out',
      stageDigests: {'account': 'a', 'merchant': 'b', 'device': 'c', 'related-account': 'd'},
      execution: {fanOutMaxInFlight: 3},
    }, 0, 15, reg);
    assert.deepEqual(missingSpansRes.executionMetadata.stageSpans, []);
    assert.equal(missingSpansRes.executionMetadata.overlappingExecutionProven, false);

    const httpNoFanOut = await runDriver({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      subkind: 'fan-out',
      useHttpIngress: true,
      omitServiceInvoker: true,
      httpServerOptions: {omitFanOutMaxInFlight: true},
    });
    assert.equal(httpNoFanOut.run.observations.accounting.committed, 0);

    // (c) HTTP response from emulated harness cannot lose emulatedProduct: true and pass admission
    const httpEmu1 = await runDriver({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      subkind: 'fan-out',
      repetition: 1,
      useHttpIngress: true,
      omitServiceInvoker: true,
      httpServerOptions: {omitDriverProvenance: true},
    });
    const httpEmu2 = await runDriver({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      subkind: 'fan-out',
      repetition: 2,
      useHttpIngress: true,
      omitServiceInvoker: true,
      httpServerOptions: {omitDriverProvenance: true},
    });
    assert.equal(httpEmu1.output.measurementProvenance.emulatedProduct, true);
    assert.equal(httpEmu1.output.correctness.scenarioBVerification.emulatedProduct, true);
    // The local HTTP double sends no runtime-trace header: admission sees an empty list.
    assert.deepEqual(httpEmu1.output.observations.requests[0].effectSummary.servicesInvoked, []);
    const {
      run: emuRun1, header: emuHeader,
    } = buildGenuineObservedLagrangeRecord(httpEmu1.output, 1);
    const {run: emuRun2} = buildGenuineObservedLagrangeRecord(httpEmu2.output, 2);
    // Restore the actual HTTP-observed effectSummary/provenance (not laundered)
    emuRun1.observations.requests = structuredClone(httpEmu1.output.observations.requests);
    emuRun2.observations.requests = structuredClone(httpEmu2.output.observations.requests);
    emuRun1.measurementProvenance.emulatedProduct =
      httpEmu1.output.measurementProvenance.emulatedProduct;
    emuRun2.measurementProvenance.emulatedProduct =
      httpEmu2.output.measurementProvenance.emulatedProduct;
    sealFixtureRun(emuRun1, {keepFinalState: true});
    sealFixtureRun(emuRun2, {keepFinalState: true});
    const emuHttpCell = evaluateBenchmarkClaimAdmission({
      claim: buildScenarioBClaim(SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, 'fan-out', 3),
      runs: [{file: 'raw.ndjson', run: emuRun1}, {file: 'raw.ndjson', run: emuRun2}],
      campaignHeaders: new Map([[emuHeader.campaignId, emuHeader]]),
      retainedReferences: [],
      invalidations: [],
    });
    assert.equal(emuHttpCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(emuHttpCell.reasons, ADMISSION_REASON.EMULATED_PRODUCT));
    assert.ok(arrayIncludes(emuHttpCell.reasons, ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED));

    // (d) MEDIUM-2: Comparator role engine alignment rejects mismatched engines (without topology count drift)
    const genuineRoleSamples = {
      'tidb': ['pingcap/tidb:v8.5.8', '8.0.11-TiDB-v8.5.8'],
      'tikv': ['pingcap/tikv:v8.5.8', 'TiKV v8.5.8'],
      'pd': ['pingcap/pd:v8.5.8', 'PD v8.5.8'],
      'citus-coordinator': ['citusdata/citus:13.0.0-pg17', 'PostgreSQL 17.2'],
      'citus-worker': ['citusdata/citus:13.0.0-pg17', 'PostgreSQL 17.2'],
      'yugabyted-node': ['yugabytedb/yugabyte:2024.2.2.0-b70', 'PostgreSQL 15.2-YB-2024.2.2.0'],
      'ignite3-node': ['apacheignite/ignite:3.0.0', 'Apache Ignite 3.0.0'],
    };
    const roleMismatchTargets = [
      [SCENARIO_B_TARGET_ID.TIDB_TIKV, 'tidb'],
      [SCENARIO_B_TARGET_ID.TIDB_TIKV, 'tikv'],
      [SCENARIO_B_TARGET_ID.TIDB_TIKV, 'pd'],
      [SCENARIO_B_TARGET_ID.CITUS_SQL_SERVICE, 'citus-coordinator'],
      [SCENARIO_B_TARGET_ID.CITUS_SQL_SERVICE, 'citus-worker'],
      [SCENARIO_B_TARGET_ID.YUGABYTEDB_YSQL_RF3, 'yugabyted-node'],
      [SCENARIO_B_TARGET_ID.IGNITE3_COLOCATED_COMPUTE, 'ignite3-node'],
    ];
    for (const [targetId, mismatchRole] of roleMismatchTargets) {
      const cfg = getScenarioBConfiguration(targetId);
      const products = [];
      let seq = 1;
      for (const reqRole of cfg.resourceAccounting.mandatoryRoles) {
        if (reqRole.role === 'app-risk-coordinator') continue;
        for (let i = 0; i < reqRole.count; i += 1) {
          const isBad = reqRole.role === mismatchRole && i === 0;
          const [img, ver] = isBad ?
            ['postgres:17-alpine', 'PostgreSQL 17.2'] :
            genuineRoleSamples[reqRole.role];
          const cid = `${stringPadStart(String(seq), 8, 'a')}${'b'.repeat(40)}${stringPadStart(String(seq), 16, 'c')}`;
          seq += 1;
          products.push({
            ...emuRun1.identity.products[0],
            role: reqRole.role,
            containerId: cid,
            imageRef: img,
            repoDigest: `${img}@sha256:${'4'.repeat(64)}`,
            reportedVersion: ver,
          });
        }
      }
      const badRun = structuredClone(emuRun1);
      badRun.targetId = targetId;
      badRun.claimKey =
        `${targetId}/${badRun.scenario}/${badRun.subkind}/${badRun.plan.offeredRatePerSec}/1`;
      badRun.identity.products = products;
      badRun.identity.productsAfterWindow = structuredClone(products);
      badRun.deployment.roles = arrayMap(products, (p) => ({
        role: p.role, host: p.host, containerId: p.containerId,
      }));
      badRun.deployment.storage = arrayMap(products, (p) => ({
        containerId: p.containerId, mount: '/data', kind: 'host-volume',
      }));
      badRun.deployment.endpoint.containerId = products[0].containerId;
      sealFixtureRun(badRun, {keepFinalState: true});
      const cell = evaluateBenchmarkClaimAdmission({
        claim: buildScenarioBClaim(targetId, 'fan-out', 1),
        runs: [{file: 'raw.ndjson', run: badRun}],
        campaignHeaders: new Map([[emuHeader.campaignId, emuHeader]]),
        retainedReferences: [],
        invalidations: [],
      });
      assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT, `${targetId}/${mismatchRole}`);
      assert.equal(
        arrayIncludes(cell.reasons, ADMISSION_REASON.TOPOLOGY_MISMATCH),
        false,
        `${targetId}/${mismatchRole} should match topology counts`,
      );
      assert.ok(
        arrayIncludes(cell.reasons, ADMISSION_REASON.PRODUCT_IDENTITY_MISMATCH),
        `${targetId}/${mismatchRole} must reject mismatched engine`,
      );
    }
  });
});

describe('Workstream 7: Topology Impairment & Live Movement Execution Hooks', () => {
  it('applies tc netem impairment, diffs directional edge counters, and guarantees restoration on failure', async () => {
    const topology = buildScenarioBLatencyGroupTopology({
      topologyProfile: SCENARIO_B_TOPOLOGY_PROFILE.THREE_ISLAND_FIVE_NODE_RF3,
      interIslandRttMs: 12,
    });
    const hostByNodeId = new Map([
      ['node-1', '10.0.0.1'], ['node-2', '10.0.0.2'], ['node-3', '10.0.0.3'],
      ['node-4', '10.0.0.4'], ['node-5', '10.0.0.5'],
    ]);
    const hostMetaByIp = new Map([
      ['10.0.0.1', {primaryIface: 'eth0'}], ['10.0.0.2', {primaryIface: 'eth0'}],
      ['10.0.0.3', {primaryIface: 'eth0'}], ['10.0.0.4', {primaryIface: 'eth0'}],
      ['10.0.0.5', {primaryIface: 'eth0'}],
    ]);
    const netemActive = new Set();
    const sshRun = async (host, _opts, cmd) => {
      if (stringIncludes(cmd, 'tc qdisc replace')) netemActive.add(host);
      if (stringIncludes(cmd, 'tc qdisc del')) netemActive.delete(host);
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
    assert.equal(netemActive.size, 0);
    assert.equal(result.restoration.restored, true);
    assert.equal(result.edgeSummary.crossIslandBytes, 1280);
    assert.equal(result.edgeSummary.intraIslandBytes, 256);
    assert.equal(result.edgeSummary.crossIslandBytesPerRequest, 320);

    await assert.rejects(
      withScenarioBLatencyGroupImpairment(
        {topology, hostByNodeId, hostMetaByIp, sshRun},
        async () => {
          throw new Error('simulated workload error');
        },
      ),
      (err) => err.message === 'simulated workload error' && err.restoration?.restored === true,
    );
    assert.equal(netemActive.size, 0);
  });

  it('executes live placement movement subphase concurrently with duringMove requests and refuses missing measured bytesMoved or routingConvergenceMs', async () => {
    const ds = generateScenarioBRiskDataset({profileId: 'smoke', seed: 20261030});
    const movePlan = createScenarioBMovementPlan({
      preMoveRequests: 4, duringMoveRequests: 4, postMoveRequests: 4,
    });
    let currentLeader = 'node-1';
    const report = await executeLiveScenarioBMovementSubphase({
      system: 'lagrange', dataset: ds, movementPlan: movePlan,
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
          bytesMoved: 4194304, routingConvergenceMs: 22.5,
          automaticServiceColocationConverged: true, externalCoordinatorReconfigRequired: false,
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

    // Omitting measured bytesMoved or routingConvergenceMs must NOT fall back to elapsed/planned
    const noMetricsReport = await executeLiveScenarioBMovementSubphase({
      system: 'lagrange', dataset: ds, movementPlan: movePlan,
      executeDecision: async (req) => ({
        ...evaluateScenarioBRequestOracle(ds, req),
        serviceIdentity: movePlan.serviceIdentity, staleRouteRedirectCount: 0,
      }),
      triggerPartitionMove: async () => ({
        automaticServiceColocationConverged: true, externalCoordinatorReconfigRequired: false,
      }),
    });
    assert.equal(noMetricsReport.dataPlacementBytesMoved, null);
    assert.equal(noMetricsReport.routingConvergenceMs, null);
    assert.equal(noMetricsReport.comparable, false);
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
      ['docker image inspect', JSON.stringify({
        RepoDigests: [`example@sha256:${'a'.repeat(64)}`],
        RootFS: {Layers: [`sha256:${'b'.repeat(64)}`]},
        Config: {Labels: null}, Created: '2026-11-29T00:00:00Z',
      })],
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
          Name: '/ctr', Mounts: [],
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
      SCENARIO_B_TARGET_ID.CITUS_SQL_SERVICE, SCENARIO_B_TARGET_ID.CITUS_DISTRIBUTED_FUNCTION,
      SCENARIO_B_TARGET_ID.YUGABYTEDB_YSQL_RF3, SCENARIO_B_TARGET_ID.YUGABYTEDB_STORED_PROC,
      SCENARIO_B_TARGET_ID.IGNITE3_COLOCATED_COMPUTE,
      SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH,
      SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM,
    ]) {
      firstContainerOfArm = null;
      const deployed = await deployComparativeTarget(targetId, {
        hosts: ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.5'],
        campaignId: 'camp-deploy-b', sshRun: fakeSsh, sleep: async () => {},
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
