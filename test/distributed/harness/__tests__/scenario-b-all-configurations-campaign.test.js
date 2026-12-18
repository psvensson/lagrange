/**
 * End-to-end execution matrix for all 14 Scenario B configurations through
 * `executeBenchmarkWorkload`, compiled WASM risk service, TCP RESP2 Valkey +
 * `test_decoding` CDC preload, public HTTP service ingress, independent dataset
 * readback checksums, and emulated-vs-genuine claim admission.
 *
 * Pure registry, identity, role, provenance, oracle, negative-control,
 * impairment, live-movement, and comparative deployer tests live separately in
 * `scenario-b-configuration-contracts.test.js`.
 */
import assert from 'node:assert/strict';
import {before, describe, it} from 'node:test';

import {
  ADMISSION_REASON,
  CLAIM_CELL_STATUS,
  evaluateBenchmarkClaimAdmission,
} from '../benchmark-claim-admission.js';
import {createValkeyRespClient} from '../benchmark-oltp-attempt-capture.js';
import {
  buildFixtureHeader,
  sealFixtureRun,
} from '../comparative-benchmark-fixtures.js';
import {
  ALL_SCENARIO_B_TARGET_IDS,
  SCENARIO_B_TARGET_ID,
} from '../scenario-b-configuration-registry.js';
import {generateScenarioBRiskDataset} from '../scenario-b-risk-dataset.js';
import {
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
  ensureCompiledRiskService,
  runScenarioBDriverForTarget,
} from './scenario-b-campaign-test-helpers.js';
import {
  buildGenuineObservedLagrangeRecord,
  buildScenarioBClaim,
} from './scenario-b-claim-fixture-helpers.js';

before(async () => {
  await ensureCompiledRiskService();
});

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arraySlice = Function.call.bind(Array.prototype.slice);
const stringIncludes = Function.call.bind(String.prototype.includes);

describe('Workstream 7 & 8: All 14 Configurations End-to-End Execution & Claim Admission', () => {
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

      const syncOut = await runScenarioBDriverForTarget({
        targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH, subkind: 'fan-out',
      });
      assert.equal(syncOut.run.observations.accounting.committed, 8);
      assert.equal(
        syncOut.run.observations.requests[0].effectSummary.preloadMode, 'synchronous-write-through',
      );

      const asyncOut = await runScenarioBDriverForTarget({
        targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM, subkind: 'fan-out',
      });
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

      const httpLagrange = await runScenarioBDriverForTarget({
        targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
        subkind: 'fan-out',
        useHttpIngress: true,
        omitServiceInvoker: true,
      });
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
    for (const targetId of ALL_SCENARIO_B_TARGET_IDS) {
      const {run, output} = await runScenarioBDriverForTarget({
        targetId, subkind: 'fan-out', repetition: 1,
      });
      assert.equal(output.dispatch.status, 'executed', targetId);
      assert.equal(run.observations.accounting.committed, 8, targetId);
      assert.equal(run.correctness.finalState.status, 'reconciled', targetId);
      assert.equal(run.correctness.scenarioBVerification.warmupDistinctFromMeasurement, true);
      assert.equal(run.correctness.scenarioBVerification.emulatedProduct, true, targetId);
    }

    const sqliteDouble1 = await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, subkind: 'fan-out',
      repetition: 1, workload: SUFFICIENT_SCENARIO_B_WORKLOAD,
    });
    const sqliteDouble2 = await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE, subkind: 'fan-out',
      repetition: 2, workload: SUFFICIENT_SCENARIO_B_WORKLOAD,
    });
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

    const wrappedFake1 = (await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY, subkind: 'fan-out',
      repetition: 1, workload: SUFFICIENT_SCENARIO_B_WORKLOAD, useWrappedFakeProduct: true,
    })).run;
    const wrappedFake2 = (await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY, subkind: 'fan-out',
      repetition: 2, workload: SUFFICIENT_SCENARIO_B_WORKLOAD, useWrappedFakeProduct: true,
    })).run;
    const wrappedCell = evaluateBenchmarkClaimAdmission({
      claim: buildScenarioBClaim(SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY, 'fan-out', 1),
      runs: [{file: 'raw.ndjson', run: wrappedFake1}, {file: 'raw.ndjson', run: wrappedFake2}],
      campaignHeaders: new Map([[fixtureHeader.campaignId, fixtureHeader]]),
      retainedReferences: [],
      invalidations: [],
    });
    assert.equal(wrappedCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(wrappedCell.reasons, ADMISSION_REASON.EMULATED_PRODUCT));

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

  it('fails closed on live HTTP responses omitting fanOutMaxInFlight and preserves emulatedProduct across HTTP JSON into admission', async () => {
    const httpNoFanOut = await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      subkind: 'fan-out',
      useHttpIngress: true,
      omitServiceInvoker: true,
      httpServerOptions: {omitFanOutMaxInFlight: true},
    });
    assert.equal(httpNoFanOut.run.observations.accounting.committed, 0);

    const httpEmu1 = await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      subkind: 'fan-out',
      repetition: 1,
      useHttpIngress: true,
      omitServiceInvoker: true,
      httpServerOptions: {omitDriverProvenance: true},
    });
    const httpEmu2 = await runScenarioBDriverForTarget({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      subkind: 'fan-out',
      repetition: 2,
      useHttpIngress: true,
      omitServiceInvoker: true,
      httpServerOptions: {omitDriverProvenance: true},
    });
    assert.equal(httpEmu1.output.measurementProvenance.emulatedProduct, true);
    assert.equal(httpEmu1.output.correctness.scenarioBVerification.emulatedProduct, true);
    assert.deepEqual(httpEmu1.output.observations.requests[0].effectSummary.servicesInvoked, []);
    const {
      run: emuRun1, header: emuHeader,
    } = buildGenuineObservedLagrangeRecord(httpEmu1.output, 1);
    const {run: emuRun2} = buildGenuineObservedLagrangeRecord(httpEmu2.output, 2);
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
  });
});
