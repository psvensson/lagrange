/**
 * Discriminating witness tests for Quest Q2 (`scenario-b-dynamic-investigation-workload`):
 * - Frozen v2 dynamic investigation workload manifest & preserved v1 shallow digests
 * - Independent dynamic investigation oracle with wrong-child, wrong-depth, cycle,
 *   duplicate-branch, mutated-row, and request-cell-only fan-out discrimination
 * - All 4 preserved shallow control shapes + 4 deep multi-hop shapes (depths 1..5),
 *   7-node RF=3 partition engagement, and compiled WASM partition-cell nested execution
 * - Semantic equivalence across SQL, stored-procedure, Valkey, and colocated comparators
 *   plus shallow negative controls
 * - Observed SQL and Valkey logical-CDC storage readback content checksum verification
 */
import assert from 'node:assert/strict';
import {before, describe, it} from 'node:test';

import {
  createScenarioBCompiledServiceHarness,
} from '../../../../examples/scenario-b-risk-decision/scenario-b-service-harness.js';
import {createValkeyRespClient} from '../benchmark-oltp-attempt-capture.js';
import {OLTP_DATASET_VERIFICATION_STATUS} from '../benchmark-oltp-state-reconciliation.js';
import * as comparatorsModule from '../scenario-b-comparators.js';
import {SCENARIO_B_TARGET_ID} from '../scenario-b-configuration-registry.js';
import * as datasetModule from '../scenario-b-risk-dataset.js';
import * as oracleModule from '../scenario-b-risk-oracle.js';
import {createScenarioBTargetAdapter} from '../scenario-b-workload-adapters.js';
import {
  FAKE_PRODUCT_FAULT,
  createFakeOltpProduct,
  startLocalResp2ValkeyServer,
} from './real-product-workload-driver-fake-product.js';
import {
  ENDPOINT,
  ensureCompiledRiskService,
  runScenarioBDriverForTarget,
} from './scenario-b-campaign-test-helpers.js';

const {
  SCENARIO_B_DATA_PROFILE,
  SCENARIO_B_GRAPH_SHAPE_LADDER,
  assertScenarioBProductRequestClean,
  buildScenarioBWorkloadPlan,
  generateScenarioBRiskDataset,
  toScenarioBProductRequestPayload,
} = datasetModule;

const {
  SCENARIO_B_MAX_DECISION_BYTES,
  evaluateScenarioBRequestOracle,
  populateScenarioBSqlTables,
  valkeyEventKey,
  verifyScenarioBDecisionResult,
  verifyScenarioBLoadedDataset,
} = oracleModule;

const {runScenarioBPairedComparison} = comparatorsModule;

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySlice = Function.call.bind(Array.prototype.slice);
const arraySome = Function.call.bind(Array.prototype.some);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringReplace = Function.call.bind(String.prototype.replace);

const V1_SEED = 20261030;
const V2_SEED = 20261130;
const EXPECTED_V1_SMOKE_DATASET_SHA256 =
  'bf9048185d14810a9a3451ae72cd13aa5ef08ebb735523492498126f13460869';

before(async () => {
  await ensureCompiledRiskService();
});

function assertHealthyV1PositiveControl() {
  const v1Smoke = generateScenarioBRiskDataset({profileId: 'smoke', seed: V1_SEED});
  assert.equal(v1Smoke.profileId, 'smoke');
  assert.equal(v1Smoke.tables.accounts.length, 4);
  const v1Plan = buildScenarioBWorkloadPlan({dataset: v1Smoke, requestCount: 4});
  assert.equal(v1Plan.productRequests.length, 4);
  const v1Oracle = evaluateScenarioBRequestOracle(v1Smoke, v1Plan.productRequests[0]);
  assert.equal(verifyScenarioBDecisionResult(v1Oracle, v1Oracle), true);
  return {v1Oracle, v1Plan, v1Smoke};
}

function assertFrozenV2ProfilesManifest(manifest) {
  assert.ok(manifest && typeof manifest === 'object');
  const expected = [
    ['b0-smoke', 32, 3, 1, 8],
    ['b1-primary', 48, 3, 8, 32],
    ['b2-large', 64, 4, 16, 64],
    ['b3-extended', 128, 5, 32, 128],
  ];
  for (const [id, parts, maxDepth, minTouch, maxTouch] of expected) {
    const entry = manifest.profiles?.[id];
    assert.ok(entry, `Missing frozen v2 profile ${id}`);
    assert.equal(entry.applicationPartitions, parts);
    assert.equal(entry.replicationFactor, 3);
    assert.equal(entry.maxInvestigationDepth, maxDepth);
    assert.equal(entry.targetDistinctPartitionsPerComplexRequest.min, minTouch);
    assert.equal(entry.targetDistinctPartitionsPerComplexRequest.max, maxTouch);
  }
}

function assertStreamedDatasetChunks(streamFn) {
  assert.equal(typeof streamFn, 'function');
  let chunkCount = 0;
  let totalRows = 0;
  let totalBytes = 0;
  for (const chunk of streamFn({
    chunkRowBound: 32, entityCount: 8,
    eventsPerAccount: 8, eventsPerDevice: 6, eventsPerMerchant: 6, eventsPerRelatedAccount: 6,
    profileId: 'b2-large', seed: V2_SEED,
  })) {
    chunkCount += 1;
    assert.ok(Array.isArray(chunk.rows) && chunk.rows.length > 0 && chunk.rows.length <= 32);
    totalRows += chunk.rows.length;
    totalBytes += chunk.logicalBytes;
  }
  assert.ok(chunkCount >= 4);
  assert.equal(totalRows, 8 * (4 + 8 + 6 + 6 + 6));
  assert.ok(totalBytes > 0);
}

function assertV2RootOnlyRequestContract(b1Ds) {
  const b1Plan = buildScenarioBWorkloadPlan({dataset: b1Ds, requestCount: 16});
  assert.equal(b1Plan.productRequests.length, 16);
  for (const req of b1Plan.productRequests) {
    assert.equal(req.workloadVersion, 'scenario-b-dynamic-investigation-v2');
    assert.equal(req.profileId, 'b1-primary');
    assert.equal(typeof req.accountId, 'string');
    assert.equal(typeof req.amountCents, 'number');
    assert.equal(Object.hasOwn(req, 'merchantId'), false);
    assert.equal(Object.hasOwn(req, 'deviceId'), false);
    assert.equal(Object.hasOwn(req, 'relatedAccountId'), false);
    assert.equal(Object.hasOwn(req, 'expectedGraphShape'), false);
    assert.equal(assertScenarioBProductRequestClean(req), true);
  }
  const sampleReq = b1Plan.productRequests[0];
  for (const forbidden of ['merchantId', 'deviceId', 'relatedAccountId', 'routingHints']) {
    assert.throws(
      () => assertScenarioBProductRequestClean({...sampleReq, [forbidden]: 'leaked-value'}),
      /must not contain precomputed child entity or routing field/u,
    );
  }
}

function assertOracleDiscriminatesAdversarialControls(b0Ds, dagReq, oracle) {
  const verifyDynamic = oracleModule.verifyScenarioBDynamicInvestigationResult;
  assert.equal(typeof verifyDynamic, 'function');
  assert.equal(verifyDynamic(oracle, oracle), true);

  // 1. Mutated row in dataset (corrupted payload without checksum update)
  const corruptedEvents = arrayMap(b0Ds.tables.accountEvents, (ev, idx) =>
    (idx === 0 ? Object.freeze({...ev, eventPayload: `${ev.eventPayload}CORRUPT`}) : ev),
  );
  const corruptedDs = Object.freeze({
    ...b0Ds,
    tables: Object.freeze({...b0Ds.tables, accountEvents: Object.freeze(corruptedEvents)}),
  });
  assert.throws(
    () => evaluateScenarioBRequestOracle(corruptedDs, dagReq),
    /SCENARIO_B_ROW_CHECKSUM_MISMATCH/u,
  );

  // 2. Wrong child key / altered graphTraceDigest
  assert.throws(
    () => verifyDynamic(oracle, {...oracle, graphTraceDigest: '0'.repeat(64)}),
    /graphTraceDigest|SCENARIO_B_WRONG_CHILD_KEY/u,
  );

  // 3. Wrong depth
  assert.throws(
    () => verifyScenarioBDecisionResult(oracle, {
      ...oracle, maxObservedDepth: oracle.maxObservedDepth - 1,
    }),
    /maxObservedDepth mismatch/u,
  );

  // 4. Un-deduplicated duplicate branch or unrefused cycle
  assert.throws(
    () => verifyDynamic(oracle, {
      ...oracle, deduplicatedBranchCount: 0, totalScoreBps: oracle.totalScoreBps + 400,
    }),
    /totalScoreBps|deduplicatedBranchCount|SCENARIO_B_DEDUP_OR_CYCLE_VIOLATION/u,
  );
  assert.throws(
    () => verifyDynamic(oracle, {...oracle, cycleRefusedCount: 0}),
    /cycleRefusedCount|SCENARIO_B_DEDUP_OR_CYCLE_VIOLATION/u,
  );

  // 5. Request-cell-only fan-out (missing partition-cell nested origin)
  const fakeRequestCellOnly = {...oracle};
  Object.defineProperty(fakeRequestCellOnly, 'executionMetadata', {
    enumerable: false,
    value: {
      stageExecutions: [
        {depth: 1, originCellWorld: 'request-cell', stageName: 'account'},
        {depth: 2, originCellWorld: 'request-cell', parentStage: null, stageName: 'merchant'},
      ],
    },
  });
  assert.throws(
    () => verifyDynamic(oracle, fakeRequestCellOnly, {requireNestedPartitionCustody: true}),
    /SCENARIO_B_REQUEST_CELL_FANOUT_ONLY/u,
  );
}

async function assertCompiledWasmNestedExecution(b1Ds, b1Plan) {
  const verifyDynamic = oracleModule.verifyScenarioBDynamicInvestigationResult;
  const harness = await createScenarioBCompiledServiceHarness({
    dataset: b1Ds, pageRowBound: 8, shardCount: 4,
  });
  try {
    let deepVerified = 0;
    for (const req of arraySlice(b1Plan.productRequests, 0, 8)) {
      const expected = evaluateScenarioBRequestOracle(b1Ds, req);
      const decision = await harness.executeDecision(req);
      assert.equal(verifyScenarioBDecisionResult(expected, decision), true);
      assert.equal(
        verifyDynamic(expected, decision, {requireNestedPartitionCustody: true}),
        true,
      );
      if (expected.maxObservedDepth >= 3) {
        deepVerified += 1;
        const execs = decision.executionMetadata.stageExecutions;
        assert.equal(execs.length, expected.visitedStageCount);
        const nestedExecs = arrayFilter(execs, (s) => s.depth >= 2);
        assert.ok(nestedExecs.length >= 2);
        for (const childExec of nestedExecs) {
          assert.equal(childExec.originCellWorld, 'call-cell');
          assert.equal(typeof childExec.parentStage, 'string');
          assert.equal(typeof childExec.parentEntityId, 'string');
          assert.equal(typeof childExec.parentInvocationId, 'string');
        }
      }
    }
    assert.ok(deepVerified >= 4);
  } finally {
    await harness.shutdown();
  }
}

describe('Quest Q2: Scenario B Dynamic Data-Dependent Graph Investigation Workload & Oracle', () => {
  it('frozen-v2-workload-manifest: preserves v1 shallow profile digests and freezes v2 dynamic investigation profiles and root-only caller contract', () => {
    const {v1Smoke} = assertHealthyV1PositiveControl();
    assert.equal(v1Smoke.datasetSha256, EXPECTED_V1_SMOKE_DATASET_SHA256);
    for (const v1Profile of [
      SCENARIO_B_DATA_PROFILE.SMOKE, SCENARIO_B_DATA_PROFILE.RISK,
      SCENARIO_B_DATA_PROFILE.HEAVY_CORRELATION, SCENARIO_B_DATA_PROFILE.HEAVY_WORKING_SET,
    ]) {
      const ds = generateScenarioBRiskDataset({profileId: v1Profile, seed: V1_SEED});
      const plan = buildScenarioBWorkloadPlan({dataset: ds, requestCount: 8});
      for (const shape of SCENARIO_B_GRAPH_SHAPE_LADDER) {
        assert.ok(
          arraySome(plan.requests, (r) => r.expectedGraphShape === shape),
          `v1 profile ${v1Profile} must preserve ${shape}`,
        );
      }
    }

    assert.equal(
      datasetModule.SCENARIO_B_WORKLOAD_VERSION?.V1_SHALLOW,
      'scenario-b-shallow-v1',
    );
    assert.equal(
      datasetModule.SCENARIO_B_WORKLOAD_VERSION?.V2_DYNAMIC_INVESTIGATION,
      'scenario-b-dynamic-investigation-v2',
    );
    assertFrozenV2ProfilesManifest(datasetModule.SCENARIO_B_V2_WORKLOAD_MANIFEST);

    const b0Ds = generateScenarioBRiskDataset({profileId: 'b0-smoke', seed: V2_SEED});
    const b1Ds = generateScenarioBRiskDataset({profileId: 'b1-primary', seed: V2_SEED});
    assert.equal(b0Ds.workloadVersion, 'scenario-b-dynamic-investigation-v2');
    assert.equal(b1Ds.workloadVersion, 'scenario-b-dynamic-investigation-v2');
    assert.equal(b1Ds.profileConfig.applicationPartitions, 48);
    assert.equal(b1Ds.profileConfig.replicationFactor, 3);
    assertStreamedDatasetChunks(datasetModule.createScenarioBRiskDatasetChunkStream);
    assertV2RootOnlyRequestContract(b1Ds);

    const strippedV2 = toScenarioBProductRequestPayload({
      accountId: 'acc-1', amountCents: 1800, deviceId: 'dev-1',
      expectedGraphShape: 'fan-out', merchantId: 'mer-1',
      profileId: 'b1-primary', relatedAccountId: 'rel-1',
      requestId: 'req-v2-clean', workloadVersion: 'scenario-b-dynamic-investigation-v2',
    });
    assert.equal(Object.hasOwn(strippedV2, 'merchantId'), false);
    assert.equal(Object.hasOwn(strippedV2, 'deviceId'), false);
    assert.equal(Object.hasOwn(strippedV2, 'relatedAccountId'), false);
    assert.equal(assertScenarioBProductRequestClean(strippedV2), true);
  });

  it('oracle-discriminates-wrong-child-and-dedup: derives independent dynamic graph decisions and rejects mutated row, wrong child, wrong depth, duplicate branch, cycle, and no-nesting controls', () => {
    assertHealthyV1PositiveControl();
    const b0Ds = generateScenarioBRiskDataset({profileId: 'b0-smoke', seed: V2_SEED});
    const b0Plan = buildScenarioBWorkloadPlan({dataset: b0Ds, requestCount: 16});
    const dagReq = arrayFind(b0Plan.productRequests, (req) => {
      const out = evaluateScenarioBRequestOracle(b0Ds, req);
      return out.actualGraphShape === 'nested-cycle-bounded-dag';
    });
    assert.ok(dagReq, 'Expected nested-cycle-bounded-dag request in b0-smoke plan');

    const oracle = evaluateScenarioBRequestOracle(b0Ds, dagReq);
    assert.equal(oracle.workloadVersion, 'scenario-b-dynamic-investigation-v2');
    assert.ok(oracle.maxObservedDepth >= 3);
    assert.ok(oracle.visitedStageCount >= 4);
    assert.ok(oracle.deduplicatedBranchCount >= 1);
    assert.ok(oracle.cycleRefusedCount >= 1);
    assert.equal(typeof oracle.graphTraceDigest, 'string');
    assert.equal(oracle.graphTraceDigest.length, 64);
    assert.ok(Buffer.byteLength(JSON.stringify(oracle), 'utf8') <= SCENARIO_B_MAX_DECISION_BYTES);
    assert.ok(Array.isArray(oracle.investigationTrace?.discoveredChildren));
    assert.ok(oracle.investigationTrace.discoveredChildren.length >= 3);

    assertOracleDiscriminatesAdversarialControls(b0Ds, dagReq, oracle);
  });

  it('four-shapes-and-deep-graph-coverage: executes all 4 shallow control shapes and 4 deep multi-hop shapes through compiled WASM partition Call Cells and engages >=5 of 7 nodes', async () => {
    const {v1Plan, v1Smoke} = assertHealthyV1PositiveControl();
    const v1Harness = await createScenarioBCompiledServiceHarness({dataset: v1Smoke});
    try {
      const v1Res = await v1Harness.executeDecision(v1Plan.productRequests[0]);
      const v1Expected = evaluateScenarioBRequestOracle(v1Smoke, v1Plan.productRequests[0]);
      assert.equal(verifyScenarioBDecisionResult(v1Expected, v1Res), true);
    } finally {
      await v1Harness.shutdown();
    }

    const b1Ds = generateScenarioBRiskDataset({profileId: 'b1-primary', seed: V2_SEED});
    const b1Plan = buildScenarioBWorkloadPlan({dataset: b1Ds, requestCount: 16});
    const observedShapes = new Set();
    const observedDepths = new Set();
    const aggregateNodes = new Set();
    let complexMultiNodeCount = 0;

    for (const req of b1Plan.productRequests) {
      const oracle = evaluateScenarioBRequestOracle(b1Ds, req);
      observedShapes.add(oracle.actualGraphShape);
      observedDepths.add(oracle.maxObservedDepth);
      const trace = oracle.investigationTrace;
      assert.ok(trace, 'Expected non-enumerable investigationTrace on v2 oracle output');
      for (const nodeId of trace.distinctNodesEngaged) aggregateNodes.add(nodeId);
      if (oracle.actualGraphShape === 'nested-wide-correlation' ||
          oracle.actualGraphShape === 'nested-cycle-bounded-dag') {
        complexMultiNodeCount += 1;
        assert.ok(
          trace.distinctPartitionsTouched.length >= 8 &&
            trace.distinctPartitionsTouched.length <= 32,
          `Expected 8..32 partitions touched, got ${trace.distinctPartitionsTouched.length}`,
        );
        assert.ok(
          trace.distinctNodesEngaged.length >= 5,
          `Expected >=5 physical nodes engaged, got ${trace.distinctNodesEngaged.length}`,
        );
      }
    }

    for (const requiredShape of [
      'local-only', 'one-remote-stage', 'sequential', 'fan-out',
      'nested-two-hop-fanout', 'nested-three-hop-chain',
      'nested-cycle-bounded-dag', 'nested-wide-correlation',
    ]) {
      assert.equal(observedShapes.has(requiredShape), true, `Missing shape ${requiredShape}`);
    }
    for (const d of [1, 2, 3, 4]) {
      assert.equal(observedDepths.has(d), true, `Missing depth ${d} in b1-primary`);
    }
    assert.ok(complexMultiNodeCount >= 2);
    assert.equal(aggregateNodes.size, 7, 'Aggregate b1-primary workload must engage all 7 nodes');

    // Verify depth 5 coverage on b3-extended profile
    const b3Ds = generateScenarioBRiskDataset({
      entityCount: 16, eventsPerAccount: 16, eventsPerDevice: 10,
      eventsPerMerchant: 12, eventsPerRelatedAccount: 10,
      profileId: 'b3-extended', seed: V2_SEED,
    });
    const b3Plan = buildScenarioBWorkloadPlan({dataset: b3Ds, requestCount: 16});
    const hasDepth5 = arraySome(
      b3Plan.productRequests,
      (req) => evaluateScenarioBRequestOracle(b3Ds, req).maxObservedDepth === 5,
    );
    assert.equal(hasDepth5, true, 'b3-extended must reach investigation depth 5');

    await assertCompiledWasmNestedExecution(b1Ds, b1Plan);
  });

  it('comparator-semantics-and-negative-controls: verifies semantic equivalence across SQL, stored-procedure, Valkey, and colocated comparators plus shallow negative controls', async () => {
    const {v1Smoke} = assertHealthyV1PositiveControl();
    const v1Paired = runScenarioBPairedComparison({dataset: v1Smoke});
    assert.equal(v1Paired.lagrange.totalDecisions, v1Paired.tidbTikv.totalDecisions);

    for (const targetId of [
      SCENARIO_B_TARGET_ID.TIDB_TIKV,
      SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY,
      SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
      SCENARIO_B_TARGET_ID.CITUS_DISTRIBUTED_FUNCTION,
      SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH,
      SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
    ]) {
      const {output, run} = await runScenarioBDriverForTarget({
        repetition: 1,
        subkind: 'aggregate-mix',
        targetId,
        useHttpIngress: targetId === SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
        workload: {
          measurementOperationsPerWorker: 4,
          profileId: 'b0-smoke',
          seed: V2_SEED,
          targetGraphShape: 'aggregate-mix',
          warmupOperationsPerWorker: 1,
          workers: 2,
        },
      });
      assert.equal(output.dispatch.status, 'executed', targetId);
      assert.equal(run.observations.accounting.committed, 8, targetId);
      assert.equal(run.correctness.finalState.status, 'reconciled', targetId);
    }

    const b0Ds = generateScenarioBRiskDataset({profileId: 'b0-smoke', seed: V2_SEED});
    const evaluateNegativeControls =
      comparatorsModule.evaluateScenarioBComparatorNegativeControls;
    assert.equal(typeof evaluateNegativeControls, 'function');
    const controls = evaluateNegativeControls({dataset: b0Ds});
    assert.equal(controls.allOracleVerified, true);
    assert.equal(controls.shallowLocalOnlyControl.serverFunctionExternalRounds, 1);
    assert.equal(controls.shallowLocalOnlyControl.valkeyCacheExternalRounds, 1);
    assert.equal(controls.shallowLocalOnlyControl.sqlAndCacheWinOrTieOnShallow, true);
    assert.ok(
      controls.deepMultiHopInvestigation.appCoordinatorExternalRounds >
        controls.deepMultiHopInvestigation.colocatedExternalCoordinatorRounds,
    );
  });

  it('observed-storage-readback: verifies SQL and Valkey CDC storage readback content checksums for v2 dynamic datasets and rejects row-count-preserving content mutations', async () => {
    const {v1Smoke} = assertHealthyV1PositiveControl();
    const v1Product = createFakeOltpProduct(FAKE_PRODUCT_FAULT.NONE);
    const v1Client = v1Product.createPgClient({});
    await v1Client.connect();
    await populateScenarioBSqlTables(
      (sql, params) => v1Client.query(sql, params),
      'pg',
      v1Smoke,
      {adapters: {requiresServerProcedureInstall: false}, engineFamily: 'postgresql'},
    );
    const v1Ver = await verifyScenarioBLoadedDataset({
      dataset: v1Smoke,
      executeSql: (sql, params) => v1Client.query(sql, params),
    });
    assert.equal(v1Ver.status, OLTP_DATASET_VERIFICATION_STATUS.VERIFIED);
    assert.equal(v1Ver.checksumSource, 'observed-storage-readback');
    await v1Client.end();

    const b0Ds = generateScenarioBRiskDataset({profileId: 'b0-smoke', seed: V2_SEED});
    const valkeyServer = await startLocalResp2ValkeyServer();
    const valkeyClient = createValkeyRespClient({
      host: valkeyServer.host, port: valkeyServer.port,
    });
    const {output: asyncOut} = await runScenarioBDriverForTarget({
      repetition: 1,
      subkind: 'aggregate-mix',
      targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM,
      workload: {
        measurementOperationsPerWorker: 4,
        profileId: 'b0-smoke',
        seed: V2_SEED,
        targetGraphShape: 'aggregate-mix',
        warmupOperationsPerWorker: 1,
        workers: 2,
      },
    });
    assert.equal(
      asyncOut.deployment.dataset.verification.status,
      OLTP_DATASET_VERIFICATION_STATUS.VERIFIED,
    );
    assert.equal(asyncOut.deployment.dataset.verification.cdcSlotPlugin, 'test_decoding');
    assert.equal(
      asyncOut.deployment.dataset.verification.cdcDecodedChanges,
      b0Ds.tableStats.totalEventRows,
    );

    const v2Product = createFakeOltpProduct(FAKE_PRODUCT_FAULT.NONE);
    const adapter = await createScenarioBTargetAdapter({
      createPgClient: v2Product.createPgClient,
      createValkeyClient: (opts) => createValkeyRespClient(opts),
      dataset: b0Ds,
      endpoint: ENDPOINT,
      targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH,
      valkeyEndpoint: {host: valkeyServer.host, port: valkeyServer.port},
    });
    try {
      await valkeyClient.connect();
      await adapter.prepareDataset();
      const verified = await adapter.verifyDataset();
      assert.equal(verified.status, OLTP_DATASET_VERIFICATION_STATUS.VERIFIED);

      // Mutate SQL content while preserving exact row counts across all 8 tables
      const pgClient = v2Product.createPgClient({});
      await pgClient.connect();
      const mutatedSqlVer = await verifyScenarioBLoadedDataset({
        dataset: b0Ds,
        executeSql: async (sql, params) => {
          const res = await pgClient.query(sql, params);
          if (stringIncludes(sql, 'FROM account_events')) {
            const mutatedRows = arrayMap(res.rows, (r, idx) => (idx === 0 ? {
              ...r,
              event_payload: stringReplace(
                String(r.event_payload),
                /links=[^|]+/u,
                'links=merchant:mer-99',
              ),
            } : r));
            return {rows: mutatedRows};
          }
          return res;
        },
      });
      assert.deepEqual(mutatedSqlVer.observedTableRows, mutatedSqlVer.expectedTableRows);
      assert.equal(mutatedSqlVer.status, OLTP_DATASET_VERIFICATION_STATUS.MISMATCH);
      assert.notEqual(
        mutatedSqlVer.observedLogicalChecksum,
        mutatedSqlVer.expectedLogicalChecksum,
      );

      // Mutate Valkey preloaded list entry while preserving exact list length
      const targetKey = valkeyEventKey('account', 'acc-1');
      const existingList = await valkeyClient.lrange(targetKey, 0, -1);
      const parsedFirst = JSON.parse(existingList[0]);
      parsedFirst.riskPoints += 99;
      await valkeyClient.del(targetKey);
      await valkeyClient.rpush(
        targetKey,
        JSON.stringify(parsedFirst),
        ...arraySlice(existingList, 1),
      );
      const mutatedValkeyVer = await adapter.verifyDataset();
      assert.equal(mutatedValkeyVer.status, OLTP_DATASET_VERIFICATION_STATUS.MISMATCH);
      assert.notEqual(
        mutatedValkeyVer.observedValkeyLogicalChecksum,
        mutatedValkeyVer.expectedValkeyLogicalChecksum,
      );
      await pgClient.end();
    } finally {
      await adapter.close();
      await valkeyClient.quit();
      await valkeyServer.close();
    }
  });
});
