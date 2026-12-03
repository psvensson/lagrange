import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tap from '../../../../src/test-helpers/tap.js';
import {
  createCallCellTelemetryAnswerBuilder,
} from '../../../../src/admin/admin-call-cell-telemetry-answer.js';
import {
  CALL_CELL_COORDINATION_OP,
  CALL_CELL_COORDINATION_PHASE,
  createCallCellTelemetryStore,
} from '../../../../src/diagnostics/call-cell-telemetry.js';
import {
  recordRaftSyncedCommit,
} from '../../../../src/diagnostics/raft-durability-census.js';
import {
  ADMISSION_REASON,
} from '../benchmark-claim-admission.js';
import {
  OLTP_DATASET_VERIFICATION_STATUS,
  OLTP_RECONCILIATION_STATUS,
} from '../benchmark-oltp-state-reconciliation.js';
import {BENCHMARK_DISPATCH_STATUS} from '../benchmark-workload-dispatch.js';
import {
  COMPARATIVE_PROFILES_BY_ID,
  COMPARATIVE_SCENARIO_B_LAB_PARTITIONED_V3_PROFILE,
  COMPARATIVE_SCENARIO_B_PRIMARY_V3_PROFILE,
  COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
  buildCampaignSpendPreflight,
  buildComparativeCampaignManifest,
} from '../comparative-benchmark-campaign-manifest.js';
import {createWorkloadRunExecutor} from '../comparative-benchmark-workload-call-site.js';
import {runComparativeCampaign} from '../comparative-benchmark-campaign-runner.js';
import {createSemanticGateStage} from '../comparative-benchmark-semantic-gate.js';
import {
  computeRunObservationsDigest,
  validateCampaignHeader,
  validateRunRecord,
} from '../raw-observation-record.js';
import {
  arrayEvery,
  arrayFind,
  arrayIncludes,
  arrayMap,
  arrayPush,
  arraySome,
  stringIncludes,
} from '../real-product-captured-intrinsics.js';
import {COMPARATIVE_TARGET} from '../real-product-cluster-deployers.js';
import {executeBenchmarkWorkload} from '../real-product-workload-drivers.js';
import {
  SCENARIO_B_LAYOUT_SETTLE_STATUS,
  SCENARIO_B_TELEMETRY_NODE_STATE,
  SCENARIO_B_TELEMETRY_STATUS,
  awaitSettledScenarioBPartitionLayout,
  captureScenarioBPostWindowTelemetry,
  captureScenarioBPreWindowTelemetry,
} from '../scenario-b-call-cell-telemetry.js';
import {
  SCENARIO_B_ADMISSION_REASON,
  checkScenarioB,
} from '../scenario-b-claim-admission.js';
import {SCENARIO_B_TARGET_ID} from '../scenario-b-configuration-registry.js';
import {
  SCENARIO_B_V2_GRAPH_SHAPE_LADDER,
} from '../scenario-b-dynamic-investigation-dataset.js';
import {
  createStreamingScenarioBV3Dataset,
} from '../scenario-b-risk-dataset.js';
import {TABLE_TO_DATASET_KEY} from '../scenario-b-risk-oracle.js';
import {
  SCENARIO_B_SETUP_ERROR_CODE,
  SCENARIO_B_SETUP_PHASE,
  SCENARIO_B_SETUP_PHASE_ORDER,
  SCENARIO_B_SETUP_PHASE_STATUS,
  describeScenarioBWorkloadIdentity,
} from '../scenario-b-run.js';
import {
  buildLagrangeHttpServiceResponse,
  createScenarioBTargetAdapter,
  hasGenuineOverlappingFanOutStageSpans,
} from '../scenario-b-workload-adapters.js';
import {
  SCENARIO_B_DEPLOY_ERROR_CODE,
} from '../../../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';
import {
  runScenarioBDriverForTarget,
  handleSqlitePublishArtifact,
} from './scenario-b-campaign-test-helpers.js';
import {createFakeOltpProduct} from './real-product-workload-driver-fake-product.js';

const arrayIndexOf = Function.call.bind(Array.prototype.indexOf);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildPlacementPayload(nodes) {
  const partitionsById = {};
  for (let i = 0; i < TABLE_TO_DATASET_KEY.length; i += 1) {
    const [sqlTable] = TABLE_TO_DATASET_KEY[i];
    for (let part = 1; part <= 2; part += 1) {
      const partitionId = `${sqlTable}-p${part}`;
      const leaderNodeId = nodes[(i + part - 1) % nodes.length];
      partitionsById[partitionId] = {
        partitionId,
        tableName: sqlTable,
        leaderNodeId,
        replicas: arrayMap(nodes, (nodeId) => ({nodeId, status: 'active'})),
      };
    }
  }
  return {nodeId: nodes[0], partitionsById};
}

function recordWindowTelemetrySample(store, nodeIndex) {
  store.recordInvocation({
    bindingName: 'merchant-risk',
    succeeded: true,
    totalMs: 12 + nodeIndex,
    shardDispatchMs: 5 + nodeIndex,
    reduceMs: 2,
    selectedPartitionCount: 2,
    peakConcurrentShardRuns: 2,
    bytesEmittedAsPartials: 256,
    readyCellHits: 1,
    activationLeasesPublished: 1,
  });
  store.recordCoordinationMetric({
    op: CALL_CELL_COORDINATION_OP.WRITE,
    phase: CALL_CELL_COORDINATION_PHASE.SEED,
    durationMs: 1.5,
  });
  store.recordCoordinationMetric({
    op: CALL_CELL_COORDINATION_OP.READ,
    phase: CALL_CELL_COORDINATION_PHASE.RESOLVE_PARTIALS,
    durationMs: 0.8,
  });
  recordRaftSyncedCommit(1.2, true);
}

function buildNodeTelemetryRuntime(nodeSpecs) {
  const stores = new Map();
  const builders = new Map();
  for (const spec of nodeSpecs) {
    stores.set(spec.address, createCallCellTelemetryStore());
    builders.set(spec.address, createCallCellTelemetryAnswerBuilder({
      nodeId: spec.nodeId,
      bootIncarnation: spec.bootIncarnation ?? 1,
    }));
  }
  const placement = buildPlacementPayload(arrayMap(nodeSpecs, (s) => s.nodeId));
  let callCellsFetchCount = 0;
  let recordedWindowSamples = false;

  const fetchTelemetryHttpJson = async ({address, url}) => {
    if (stringIncludes(url, '/api/admin/diagnostics/partitions?view=placement')) {
      return {status: 200, json: placement};
    }
    if (stringIncludes(url, '/api/admin/diagnostics/call-cells')) {
      callCellsFetchCount += 1;
      if (callCellsFetchCount > nodeSpecs.length && !recordedWindowSamples) {
        recordedWindowSamples = true;
        for (let idx = 0; idx < nodeSpecs.length; idx += 1) {
          recordWindowTelemetrySample(stores.get(nodeSpecs[idx].address), idx);
        }
      }
      const store = stores.get(address);
      const build = builders.get(address);
      const {answer} = build({sqlQueryEngine: {callCellTelemetry: store}});
      return {status: 200, json: answer};
    }
    return {status: 404, json: null};
  };

  return {fetchTelemetryHttpJson, stores};
}

tap.test('B-R2 live v2 PL/pgSQL single-RTT & TiDB batched SQL match oracle on 8 shapes', async (t) => {
  const evidenceDir = makeTempDir('scenario-b-v3-comparators-');
  try {
    const pgProduct = createFakeOltpProduct();
    const pgRecord = await executeBenchmarkWorkload({
      targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
      system: 'postgresql',
      scenario: 'scenarioB',
      subkind: 'aggregate-mix',
      connection: {endpoint: {host: '127.0.0.1', port: 5432}},
      drivers: {createPgClient: pgProduct.createPgClient},
      plan: {
        offeredRatePerSec: 100,
        repetition: 1,
        orderIndex: 0,
        sweepPlanSha256: null,
        workload: {
          profileId: 'b0-smoke',
          seed: 20261130,
          workers: 1,
          warmupOperationsPerWorker: 0,
          measurementOperationsPerWorker: 8,
          targetGraphShape: 'aggregate-mix',
        },
      },
      evidenceDir,
    });

    t.equal(pgRecord.dispatch.status, BENCHMARK_DISPATCH_STATUS.EXECUTED);
    t.equal(pgRecord.observations.accounting.committed, 8);
    const pgShapes = new Set(
      arrayMap(pgRecord.observations.requests, (r) => r.effectSummary.actualGraphShape),
    );
    t.equal(pgShapes.size, SCENARIO_B_V2_GRAPH_SHAPE_LADDER.length, 'PL/pgSQL v2 covers 8 shapes');
    t.ok(
      arrayEvery(
        pgRecord.observations.requests,
        (r) => r.effectSummary.executedProductStatementsCount === 1,
      ),
      'v2 PL/pgSQL executes every decision in exactly 1 SQL RTT',
    );
    t.ok(
      arraySome(
        pgProduct.state.statements,
        (s) => stringIncludes(s, 'scenario_b_v2_evaluate_risk_decision'),
      ),
      'v2 stored procedure invoked on fake PostgreSQL wire',
    );
    t.notOk(
      arraySome(pgProduct.state.statements, (s) => /WHERE account_id = \$1/u.test(s)),
      'v2 PL/pgSQL does not fall back to multi-RTT JS table scans',
    );

    const tidbProduct = createFakeOltpProduct();
    const tidbRecord = await executeBenchmarkWorkload({
      targetId: SCENARIO_B_TARGET_ID.TIDB_TIKV,
      system: 'tidb-tikv',
      scenario: 'scenarioB',
      subkind: 'aggregate-mix',
      connection: {endpoint: {host: '127.0.0.1', port: 4000}, databaseName: 'lagrange'},
      drivers: {createMysqlConnection: tidbProduct.createMysqlConnection},
      plan: {
        offeredRatePerSec: 100,
        repetition: 1,
        orderIndex: 1,
        sweepPlanSha256: null,
        workload: {
          profileId: 'b0-smoke',
          seed: 20261130,
          workers: 1,
          warmupOperationsPerWorker: 0,
          measurementOperationsPerWorker: 8,
          targetGraphShape: 'aggregate-mix',
        },
      },
      evidenceDir,
    });

    t.equal(tidbRecord.observations.accounting.committed, 8);
    const tidbShapes = new Set(
      arrayMap(tidbRecord.observations.requests, (r) => r.effectSummary.actualGraphShape),
    );
    t.equal(tidbShapes.size, SCENARIO_B_V2_GRAPH_SHAPE_LADDER.length, 'TiDB batched v2 covers all 8 shapes');
    t.ok(
      arraySome(tidbProduct.state.statements, (s) => /\bIN\s*\(/iu.test(s)),
      'TiDB v2 executes batched IN (...) level queries',
    );
    const fanOutReq = arrayFind(
      tidbRecord.observations.requests,
      (r) => r.effectSummary.actualGraphShape === 'fan-out',
    );
    t.ok(fanOutReq, 'fan-out request executed on TiDB');
    t.equal(
      hasGenuineOverlappingFanOutStageSpans(fanOutReq.effectSummary.stageSpans),
      true,
      'batched TiDB fan-out stage spans prove concurrent slot execution',
    );
  } finally {
    fs.rmSync(evidenceDir, {recursive: true, force: true});
  }
});

tap.test('B-R2 streaming v3 adapter: load, keyset readback, tamper detection, and fail-closed guards', async (t) => {
  const labIdentity = describeScenarioBWorkloadIdentity({
    profileId: 'b0-lab-partitioned-v3',
    seed: 20261130,
    workers: 2,
    warmupOperationsPerWorker: 4,
    measurementOperationsPerWorker: 16,
    targetGraphShape: 'aggregate-mix',
  }, 'aggregate-mix');
  t.equal(labIdentity.dataset.materialized, false, 'b0-lab-partitioned-v3 is streaming non-materialized');
  t.equal(labIdentity.dataset.tables, undefined, 'streaming dataset does not materialize in-memory tables');
  t.equal(labIdentity.measurementOperations.length, 32);

  const primaryIdentity = describeScenarioBWorkloadIdentity({
    profileId: 'b1-primary-v3',
    seed: 20261130,
    workers: 4,
    warmupOperationsPerWorker: 4,
    measurementOperationsPerWorker: 32,
    targetGraphShape: 'aggregate-mix',
  }, 'aggregate-mix');
  t.equal(primaryIdentity.dataset.materialized, false, 'b1-primary-v3 is streaming non-materialized');
  t.equal(primaryIdentity.dataset.tableStats.totalLogicalBytes > 1024 * 1024 * 1024, true);

  const smallStreamingDataset = createStreamingScenarioBV3Dataset({
    profileId: 'b0-lab-partitioned-v3',
    entityCount: 16,
    seed: 20261130,
  });

  const unpreppedProduct = createFakeOltpProduct();
  const unpreppedAdapter = await createScenarioBTargetAdapter({
    targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
    dataset: smallStreamingDataset,
    createPgClient: unpreppedProduct.createPgClient,
    endpoint: {host: '127.0.0.1', port: 5432},
  });
  await t.rejects(
    () => unpreppedAdapter.verifyDataset(),
    {code: 'SCENARIO_B_STREAMING_LOAD_NOT_PREPARED'},
    'verifyDataset fails closed before streaming load',
  );
  await unpreppedAdapter.close();

  const valkeyProduct = createFakeOltpProduct();
  const valkeyAdapter = await createScenarioBTargetAdapter({
    targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH,
    dataset: smallStreamingDataset,
    createPgClient: valkeyProduct.createPgClient,
    createValkeyClient: () => ({
      ping: async () => 'PONG',
      flushdb: async () => 'OK',
      end: async () => {},
    }),
    endpoint: {host: '127.0.0.1', port: 5432},
    valkeyEndpoint: {host: '127.0.0.1', port: 6379},
  });
  await t.rejects(
    () => valkeyAdapter.prepareDataset(),
    {code: 'SCENARIO_B_STREAMING_VALKEY_UNSUPPORTED'},
    'streaming v3 refuses Valkey preload fail-closed',
  );
  await valkeyAdapter.close();

  const product = createFakeOltpProduct();
  const adapter = await createScenarioBTargetAdapter({
    targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
    dataset: smallStreamingDataset,
    createPgClient: product.createPgClient,
    endpoint: {host: '127.0.0.1', port: 5432},
  });
  try {
    await adapter.prepareDataset();
    const verification = await adapter.verifyDataset();
    t.equal(verification.status, OLTP_DATASET_VERIFICATION_STATUS.VERIFIED);
    t.equal(verification.method, 'scenario-b-streaming-keyset-incremental-sha256');
    const beforeSnap = await adapter.observeDatasetSnapshot();
    const expected = adapter.getExpectedDatasetVerification();
    t.equal(beforeSnap.logicalChecksum, expected.expectedLogicalChecksum);
    t.equal(beforeSnap.corruptedRowCount, 0);

    // Negative control: tamper with a single row payload mid-window
    const tamperedRow = product.state.tables.get('account_events')[0];
    tamperedRow.event_payload = `${tamperedRow.event_payload}X`;
    const afterSnap = await adapter.observeDatasetSnapshot();
    t.equal(afterSnap.corruptedRowCount, 1, 'tampered payload caught by per-row checksum');
    t.not(afterSnap.logicalChecksum, expected.expectedLogicalChecksum, 'tampered digest diverges');
  } finally {
    await adapter.close();
  }
});

tap.test('B-R3 window-aligned Call Cell + A6 Raft durability + placement telemetry & negative controls', async (t) => {
  const evidenceDir = makeTempDir('scenario-b-v3-telemetry-');
  const nodeSpecs = [
    {nodeId: 'node-1', address: '192.168.86.34', bootIncarnation: 1},
    {nodeId: 'node-2', address: '192.168.86.41', bootIncarnation: 1},
    {nodeId: 'node-3', address: '192.168.86.32', bootIncarnation: 1},
  ];
  try {
    const product = createFakeOltpProduct();
    const {fetchTelemetryHttpJson} = buildNodeTelemetryRuntime(nodeSpecs);
    const record = await executeBenchmarkWorkload({
      targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
      system: 'postgresql',
      scenario: 'scenarioB',
      subkind: 'aggregate-mix',
      connection: {endpoint: {host: '127.0.0.1', port: 5432}},
      drivers: {createPgClient: product.createPgClient},
      telemetryNodes: arrayMap(nodeSpecs, ({nodeId, address}) => ({nodeId, address})),
      runtime: {fetchTelemetryHttpJson},
      plan: {
        offeredRatePerSec: 100,
        repetition: 1,
        orderIndex: 0,
        sweepPlanSha256: null,
        workload: {
          profileId: 'b0-smoke',
          seed: 20261130,
          workers: 1,
          warmupOperationsPerWorker: 0,
          measurementOperationsPerWorker: 4,
          targetGraphShape: 'aggregate-mix',
        },
      },
      evidenceDir,
    });

    t.equal(record.correctness.finalState.status, OLTP_RECONCILIATION_STATUS.RECONCILED);
    t.ok(record.windowAlignedTelemetry, 'windowAlignedTelemetry attached on Scenario B run');
    const cc = record.windowAlignedTelemetry.callCellTelemetry;
    t.equal(cc.status, SCENARIO_B_TELEMETRY_STATUS.MEASURED);
    t.equal(cc.complete, true);
    t.equal(cc.comparableNodeCount, 3);
    t.equal(cc.clusterDelta.invocations.totalInvocations, 3);
    t.equal(cc.clusterDelta.invocations.succeeded, 3);
    t.equal(cc.clusterDelta.invocations.readyCellHits, 3);
    t.equal(cc.clusterDelta.invocations.activationLeasesPublished, 3);
    t.equal(cc.clusterDelta.coordination.writes.seedWrites, 3);
    t.equal(cc.clusterDelta.coordination.reads.resolvePartialsReads, 3);
    t.equal(cc.clusterDelta.raftDurability.status, SCENARIO_B_TELEMETRY_STATUS.MEASURED);
    t.ok(cc.clusterDelta.raftDurability.clusterTotals.sync.commitCount >= 3);
    const pp = record.windowAlignedTelemetry.partitionPlacement;
    t.equal(pp.status, SCENARIO_B_TELEMETRY_STATUS.MEASURED);
    t.equal(pp.minPartitionsPerTable, 2);
    t.equal(pp.totalScenarioBPartitions, 16);
    t.same(pp.observedPartitionPlacement.distinctNodesEngaged, ['node-1', 'node-2', 'node-3']);
    t.equal(record.correctness.scenarioBVerification.callCellTelemetryStatus, 'measured');
    t.equal(record.correctness.scenarioBVerification.callCellTelemetryComplete, true);
    t.equal(record.correctness.scenarioBVerification.callCellTelemetryComparableNodes, 3);
    t.equal(record.correctness.scenarioBVerification.callCellTelemetryTotalNodes, 3);
    t.equal(
      record.correctness.scenarioBVerification.observedPartitionPlacement
        .distinctPartitionsTouched.length,
      16,
    );

    // Negative control 1b: one-sided bootIncarnation fails closed
    const storeB = createCallCellTelemetryStore();
    const snapWithBoot = createCallCellTelemetryAnswerBuilder({
      nodeId: 'node-1', bootIncarnation: 1,
    })({sqlQueryEngine: {callCellTelemetry: storeB}}).answer;
    const {bootIncarnation: _dropped, ...snapWithoutBoot} = snapWithBoot;
    let oneSidePhase = 'pre';
    const oneSideFetch = async ({url}) => {
      if (stringIncludes(url, '/partitions?view=placement')) return {status: 404, json: null};
      return {status: 200, json: oneSidePhase === 'pre' ? snapWithBoot : snapWithoutBoot};
    };
    const preOneSide = await captureScenarioBPreWindowTelemetry(
      [{nodeId: 'node-1', address: '10.0.0.9'}],
      {fetchTelemetryHttpJson: oneSideFetch},
    );
    oneSidePhase = 'post';
    const postOneSide = await captureScenarioBPostWindowTelemetry(
      preOneSide,
      {fetchTelemetryHttpJson: oneSideFetch},
    );
    t.equal(postOneSide.callCellTelemetry.status, SCENARIO_B_TELEMETRY_STATUS.UNAVAILABLE);
    t.equal(postOneSide.callCellTelemetry.unavailableNodes[0].reason, 'BOOT_INCARNATION_MISMATCH');

    // Negative control 1: bootIncarnation restart mid-window fails closed on restarted node
    const storeA = createCallCellTelemetryStore();
    const preBuilder = createCallCellTelemetryAnswerBuilder({nodeId: 'node-1', bootIncarnation: 1});
    const postBuilder = createCallCellTelemetryAnswerBuilder({nodeId: 'node-1', bootIncarnation: 2});
    let phase = 'pre';
    const restartFetch = async ({url}) => {
      if (stringIncludes(url, '/partitions?view=placement')) return {status: 503, json: null};
      const builder = phase === 'pre' ? preBuilder : postBuilder;
      return {status: 200, json: builder({sqlQueryEngine: {callCellTelemetry: storeA}}).answer};
    };
    const preRestart = await captureScenarioBPreWindowTelemetry(
      [{nodeId: 'node-1', address: '10.0.0.1'}],
      {fetchTelemetryHttpJson: restartFetch},
    );
    phase = 'post';
    const postRestart = await captureScenarioBPostWindowTelemetry(
      preRestart,
      {fetchTelemetryHttpJson: restartFetch},
    );
    t.equal(postRestart.callCellTelemetry.status, SCENARIO_B_TELEMETRY_STATUS.UNAVAILABLE);
    t.equal(postRestart.callCellTelemetry.clusterDelta, null);
    t.equal(postRestart.callCellTelemetry.unavailableNodes[0].reason, 'BOOT_INCARNATION_MISMATCH');
    t.equal(postRestart.partitionPlacement.status, SCENARIO_B_TELEMETRY_STATUS.UNAVAILABLE);

    // Negative control 2: mixed unavailable / refused / timeout / unreachable nodes
    const brokenFetch = async ({address, url}) => {
      if (stringIncludes(url, '/partitions?view=placement')) return {status: 404, json: null};
      if (address === '10.0.0.1') return {status: 404, json: null};
      if (address === '10.0.0.2') return {status: 503, json: {reason: 'overloaded'}};
      return {status: null, timedOut: true, error: 'aborted'};
    };
    const preBroken = await captureScenarioBPreWindowTelemetry(
      ['10.0.0.1', '10.0.0.2', '10.0.0.3'],
      {fetchTelemetryHttpJson: brokenFetch},
    );
    const postBroken = await captureScenarioBPostWindowTelemetry(
      preBroken,
      {fetchTelemetryHttpJson: brokenFetch},
    );
    t.equal(postBroken.callCellTelemetry.status, SCENARIO_B_TELEMETRY_STATUS.UNAVAILABLE);
    const brokenNodes = postBroken.callCellTelemetry.perNode;
    t.equal(brokenNodes[0].postState, SCENARIO_B_TELEMETRY_NODE_STATE.UNAVAILABLE);
    t.equal(brokenNodes[1].postState, SCENARIO_B_TELEMETRY_NODE_STATE.HTTP_REFUSED);
    t.equal(brokenNodes[2].postState, SCENARIO_B_TELEMETRY_NODE_STATE.TIMED_OUT);
  } finally {
    fs.rmSync(evidenceDir, {recursive: true, force: true});
  }
});

tap.test('B-R2 / B-R4 manifest v3 profiles, call-site forwarding, and 7-node spend preflight', async (t) => {
  t.equal(
    COMPARATIVE_PROFILES_BY_ID['scenario-b-lab-partitioned-v3'],
    COMPARATIVE_SCENARIO_B_LAB_PARTITIONED_V3_PROFILE,
  );
  t.equal(
    COMPARATIVE_PROFILES_BY_ID['scenario-b-primary-v3'],
    COMPARATIVE_SCENARIO_B_PRIMARY_V3_PROFILE,
  );

  const labManifest = buildComparativeCampaignManifest({
    campaignId: 'qual-lab-v3-check',
    profile: COMPARATIVE_SCENARIO_B_LAB_PARTITIONED_V3_PROFILE,
    targets: [COMPARATIVE_TARGET.LAGRANGE],
  });
  t.equal(labManifest.runs.length, 1);
  t.equal(labManifest.plan.workload.profileId, 'b0-lab-partitioned-v3');
  t.equal(labManifest.plan.profileClass, 'capacity');

  const capturedRequests = [];
  const executor = createWorkloadRunExecutor({
    clientHost: '192.168.86.210',
    describeLoadGenerator: async () => ({hostname: 'controller'}),
    runWorkload: async (req) => {
      arrayPush(capturedRequests, req);
      return {
        recordKind: 'benchmark-workload-run',
        dispatch: {status: BENCHMARK_DISPATCH_STATUS.EXECUTED},
        plan: {
          datasetDigest: labManifest.plan.datasetDigest,
          profileClass: labManifest.plan.profileClass,
        },
        deployment: {
          endpoint: {host: '192.168.86.34', port: 5432},
          dataset: {verification: {status: OLTP_DATASET_VERIFICATION_STATUS.VERIFIED}},
        },
        identity: {harness: {gitCommit: '0'.repeat(40)}},
        loadGenerator: {nodeVersion: 'v22.0.0', nativeClients: {}, checkout: {}, hostname: 'controller'},
        observations: {runStatus: 'completed', requests: []},
        correctness: {},
        cleanup: {closed: true},
      };
    },
  });

  await executor({
    run: labManifest.runs[0],
    manifest: labManifest,
    deployment: {
      endpoint: {host: '192.168.86.34', port: 5432},
      access: {connection: {user: 'postgres', password: 'pw', database: 'lagrange'}},
      roles: [
        {role: 'lagrange-node', nodeId: 'node-1', host: '192.168.86.34', address: '192.168.86.34'},
        {role: 'lagrange-node', nodeId: 'node-2', host: '192.168.86.41', address: '192.168.86.41'},
        {role: 'lagrange-node', nodeId: 'node-3', host: '192.168.86.32', address: '192.168.86.32'},
      ],
    },
  });
  t.equal(capturedRequests.length, 1);
  t.equal(capturedRequests[0].plan.workload.profileId, 'b0-lab-partitioned-v3');
  t.equal(capturedRequests[0].telemetryNodes.length, 3);
  t.same(capturedRequests[0].telemetryNodeAddresses, [
    '192.168.86.34', '192.168.86.41', '192.168.86.32',
  ]);

  // Smoke profile still omits plan.workload (ownsWorkload: true)
  const smokeManifest = buildComparativeCampaignManifest({
    campaignId: 'smoke-v1-check',
    profile: COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
    targets: [COMPARATIVE_TARGET.LAGRANGE],
  });
  await executor({
    run: smokeManifest.runs[0],
    manifest: smokeManifest,
    deployment: {
      endpoint: {host: '192.168.86.34', port: 5432},
      access: {connection: {user: 'postgres', password: 'pw', database: 'lagrange'}},
      roles: [
        {role: 'lagrange-node', nodeId: 'node-1', host: '192.168.86.34', address: '192.168.86.34'},
      ],
    },
  });
  t.equal(capturedRequests[1].plan.workload, undefined, 'smoke profile omits plan.workload');

  // Primary 7-node v3 manifest derives GCP spend preflight directly from manifest
  const primaryManifest = buildComparativeCampaignManifest({
    campaignId: 'primary-v3-spend-check',
    profile: COMPARATIVE_SCENARIO_B_PRIMARY_V3_PROFILE,
    targets: [SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3, SCENARIO_B_TARGET_ID.TIDB_TIKV],
    repetitions: 2,
  });
  t.equal(primaryManifest.plan.workload.profileId, 'b1-primary-v3');
  const preflight = buildCampaignSpendPreflight({
    manifest: primaryManifest,
    executionTarget: 'gcp',
    project: 'lagrange-bench-dryrun',
    zone: 'europe-north1-a',
  });
  t.equal(preflight.manifestDigest, primaryManifest.manifestDigest);
  t.ok(preflight.vmHourAccounting.totalClusterVmHours > 0, 'manifest-derived VM-hours > 0');
  t.ok(
    preflight.costEstimate.conservativeUpperBoundTotalUsd > 0,
    'manifest-derived USD > 0',
  );
});

function buildCampaignRunnerFixtureDeps(workloadOut) {
  const appended = [];
  const fakeProduct = {
    role: 'lagrange-node',
    product: 'lagrange',
    host: '192.168.86.34',
    containerId: 'c-lag-1',
    image: 'lagrange:cand',
    imageRef: 'lagrange:cand',
    imageId: 'sha256:' + 'a'.repeat(64),
    repoDigest: 'lagrange@sha256:' + 'c'.repeat(64),
    contentIdentity: 'sha256:' + 'b'.repeat(64),
    entrypoint: ['/nodejs/bin/node'],
    cmd: ['src/index.js'],
    imageStore: 'containerd',
    provenance: 'local:lagrange:cand',
    reportedVersion: '0.4.2',
    startedAt: '2026-12-02T11:59:50.000Z',
  };
  const physicalHost = {
    hostId: 'adam-laptop',
    ip: '192.168.86.34', hostname: 'adam-laptop', bootId: 'boot-1', cpus: 8, memGb: 16,
  };
  const deployment = {
    targetId: 'lagrange',
    topology: '3-node',
    runClass: 'smoke',
    hosts: [physicalHost],
    endpoint: {host: '192.168.86.34', port: 5432, containerId: 'c-lag-1', protocol: 'postgresql'},
    roles: [{role: 'lagrange-node', host: '192.168.86.34', containerId: 'c-lag-1'}],
    storage: [{containerId: 'c-lag-1', mount: '/data', kind: 'host-volume'}],
    readiness: {state: 'ready', observedAt: '2026-12-02T12:00:00.000Z'},
    placement: null,
    identity: {products: [fakeProduct]},
    events: [{kind: 'containers-started', at: '2026-12-02T11:59:50.000Z'}],
  };
  const deps = {
    recordOwner: {computeRunObservationsDigest, validateCampaignHeader, validateRunRecord},
    now: () => Date.parse('2026-12-02T12:00:10.000Z'),
    deadlineAt: Date.parse('2026-12-02T13:00:00.000Z'),
    deployRun: async () => deployment,
    executeWorkloadRun: async () => workloadOut,
    inspectProducts: async () => [fakeProduct],
    teardownRun: async () => ({status: 'closed', removed: [], unclosed: [], complete: true}),
    appendRecords: (records) => arrayPush(appended, ...records),
  };
  const header = {
    executionTarget: 'lab',
    physicalHosts: [physicalHost],
    harness: {
      gitCommit: '0'.repeat(40), checkoutDirty: false,
      driverSourceSha256: '1'.repeat(64), adapterIds: ['lagrange-scenario-b'],
    },
  };
  return {appended, deps, header};
}

tap.test('Wave 3 review regressions: campaign telemetry persistence, v3 setupFailure validation, and v3 admission', async (t) => {
  const evidenceDir = makeTempDir('scenario-b-v3-regressions-');
  try {
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'wave3-regress-1',
      profile: COMPARATIVE_SCENARIO_B_LAB_PARTITIONED_V3_PROFILE,
      targets: [COMPARATIVE_TARGET.LAGRANGE],
    });
    const nodeSpecs = [{nodeId: 'node-1', address: '192.168.86.34', bootIncarnation: 1}];
    const {fetchTelemetryHttpJson} = buildNodeTelemetryRuntime(nodeSpecs);
    const pre = await captureScenarioBPreWindowTelemetry(nodeSpecs, {fetchTelemetryHttpJson});
    const wat = await captureScenarioBPostWindowTelemetry(pre, {fetchTelemetryHttpJson});

    const labIdentity = describeScenarioBWorkloadIdentity(manifest.plan.workload, 'aggregate-mix');

    // Regression 1: runComparativeCampaign persists & digests observations.windowAlignedTelemetry
    const baseWorkload = {
      plan: {
        ...manifest.plan,
        operationSliceDigest: labIdentity.operationSliceDigest,
        plannedOperationCounts: labIdentity.plannedOperationCounts,
        warmup: labIdentity.warmup,
        offeredRatePerSec: 10,
        repetition: 1,
        orderIndex: 0,
      },
      endpoint: {host: '192.168.86.34', port: 5432},
      harness: {
        gitCommit: '0'.repeat(40), checkoutDirty: false,
        driverSourceSha256: '1'.repeat(64), adapterIds: ['lagrange-scenario-b'],
      },
      dataset: {
        resetMethod: 'not-performed',
        verification: {
          status: OLTP_DATASET_VERIFICATION_STATUS.FAILED,
          method: 'streaming-incremental-sha256-v3',
          streaming: true,
          expectedLogicalChecksum: null,
          failure: {failureClass: 'product_readiness', sqlState: null, code: 'e', message: 'm'},
        },
      },
      loadGenerator: {
        host: '192.168.86.210', nodeVersion: 'v22.0.0', driverVersions: {},
      },
      observations: {
        runStatus: 'completed',
        requests: [],
        accounting: {
          offered: 0, issued: 0, unissued: 0, attempts: 0, committed: 0,
          conflicts: 0, conflictExhausted: 0,
          terminalFailures: {
            product_error: 0, correctness_failure: 0, transport_failure: 0, harness_fault: 0,
          },
          unresolved: 0, ambiguousCommits: 0,
        },
        window: {
          scheduledMs: 1000, drainMs: 0, drainOverrunMs: 0, accountingWindowMs: 1000,
          startedAt: '2026-12-02T12:00:00.000Z', endedAt: '2026-12-02T12:00:01.000Z',
        },
        executedOperationsDigest: '2'.repeat(64),
      },
      windowAlignedTelemetry: wat,
      placement: null,
      correctness: {semanticGate: null, finalState: null},
      cleanup: {closed: true},
    };
    const {appended, deps, header} = buildCampaignRunnerFixtureDeps(baseWorkload);
    await runComparativeCampaign({manifest, header, deps});
    const runRec = arrayFind(appended, (r) => r.recordType === 'run');
    t.ok(runRec, 'persisted run record exists');
    t.equal(runRec.execution.state, 'completed', 'streaming pre-load failure passes validateRunRecord');
    t.equal(
      runRec.observations.windowAlignedTelemetry?.schemaVersion,
      'scenario-b-window-aligned-telemetry/v1',
      'runComparativeCampaign persists observations.windowAlignedTelemetry',
    );
    const mutated = {
      ...runRec,
      observations: {
        ...runRec.observations,
        windowAlignedTelemetry: {
          ...runRec.observations.windowAlignedTelemetry,
          postCapturedAt: '2026-12-02T12:59:59.000Z',
        },
      },
    };
    t.not(
      computeRunObservationsDigest(mutated),
      runRec.rawObservationsDigest,
      'observations.windowAlignedTelemetry is covered by rawObservationsDigest',
    );

    // Regression 2: streaming v3 setupFailure record from executeBenchmarkWorkload validates
    const setupFailRecord = await executeBenchmarkWorkload({
      targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
      system: 'postgresql',
      scenario: 'scenarioB',
      subkind: 'aggregate-mix',
      setupFailure: {
        failureClass: 'ambiguous_commit',
        sqlState: '08007',
        code: '08007',
        message: 'outcome unknown',
        detail: '{"entry_id":"qexec-1","partition_id":"account_events-p1"}',
      },
      plan: {
        offeredRatePerSec: 10,
        repetition: 1,
        orderIndex: 0,
        sweepPlanSha256: null,
        workload: manifest.plan.workload,
      },
      evidenceDir,
    });
    t.equal(setupFailRecord.deployment.dataset.verification.streaming, true);
    t.equal(setupFailRecord.deployment.dataset.verification.expectedLogicalChecksum, null);
    t.equal(
      setupFailRecord.observations.setup.detail,
      '{"entry_id":"qexec-1","partition_id":"account_events-p1"}',
    );

    // Regression 3: checkScenarioB handles streaming v3 dataset without TypeError
    const expectedStreamVer = labIdentity.dataset.computeStreamingVerification();
    const v3RunForAdmission = {
      targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
      scenario: 'scenarioB',
      subkind: 'aggregate-mix',
      plan: {
        ...manifest.plan,
        workloadProfileId: 'scenario-b-risk-decision-v1',
        profileClass: 'capacity',
        offeredRatePerSec: 10,
        repetition: 1,
        orderIndex: 0,
      },
      deployment: {
        roles: [{role: 'postgres-primary', host: 'h1', containerId: 'c1'}],
        dataset: {
          resetMethod: 'created-and-loaded',
          verification: {
            status: OLTP_DATASET_VERIFICATION_STATUS.VERIFIED,
            checksumSource: 'observed-storage-readback',
            expectedLogicalChecksum: expectedStreamVer.datasetDigest,
            observedLogicalChecksum: expectedStreamVer.datasetDigest,
            expectedTableRows: expectedStreamVer.tableRowCounts,
            observedTableRows: expectedStreamVer.tableRowCounts,
          },
        },
      },
      identity: {products: [{role: 'postgres-primary', product: 'postgresql', containerId: 'c1'}]},
      observations: {
        runStatus: 'completed',
        requests: [],
        warmup: null,
        accounting: {offered: 0, issued: 0, committed: 0},
      },
      correctness: {
        finalState: {
          status: OLTP_RECONCILIATION_STATUS.RECONCILED,
          before: {
            checksumSource: 'observed-storage-readback',
            logicalChecksum: expectedStreamVer.datasetDigest,
            tableRows: expectedStreamVer.tableRowCounts,
            corruptedRowCount: 0,
          },
          after: {
            checksumSource: 'observed-storage-readback',
            logicalChecksum: expectedStreamVer.datasetDigest,
            tableRows: expectedStreamVer.tableRowCounts,
            corruptedRowCount: 0,
          },
        },
        scenarioBVerification: {preloadVerified: true},
      },
    };
    const reasons = checkScenarioB(v3RunForAdmission, {}, ADMISSION_REASON);
    t.notOk(
      arrayIncludes(reasons, SCENARIO_B_ADMISSION_REASON.PRELOAD_DATA_MISSING),
      'streaming v3 admission verifies preload against independently recomputed streaming SHA-256',
    );
    t.notOk(
      arrayIncludes(reasons, ADMISSION_REASON.FINAL_STATE_UNRECONCILED),
      'streaming v3 admission verifies before/after immutability against recomputed SHA-256',
    );
    const tamperedAdmission = {
      ...v3RunForAdmission,
      correctness: {
        ...v3RunForAdmission.correctness,
        finalState: {
          ...v3RunForAdmission.correctness.finalState,
          after: {
            ...v3RunForAdmission.correctness.finalState.after,
            logicalChecksum: 'f'.repeat(64),
          },
        },
      },
    };
    t.ok(
      arrayIncludes(
        checkScenarioB(tamperedAdmission, {}, ADMISSION_REASON),
        ADMISSION_REASON.FINAL_STATE_UNRECONCILED,
      ),
      'streaming v3 admission rejects tampered post-window checksum',
    );
  } finally {
    fs.rmSync(evidenceDir, {recursive: true, force: true});
  }
});

tap.test('Pre-measurement partition layout settling waits for target partitions and zero transitions, and fails closed on timeout', async (t) => {
  const labDataset = createStreamingScenarioBV3Dataset({
    profileId: 'b0-lab-partitioned-v3',
    seed: 20261130,
  });
  const policies = labDataset.partitionPolicies;
  const nodes = ['node-1', 'node-2', 'node-3'];
  const buildTargetPlacement = (overrides = {}) => {
    const partitionsById = {};
    let idx = 0;
    for (const [sqlTable] of TABLE_TO_DATASET_KEY) {
      const target = overrides.counts?.[sqlTable] ?? policies[sqlTable].targetPartitions;
      for (let part = 1; part <= target; part += 1) {
        const partitionId = `${sqlTable}-p${part}`;
        partitionsById[partitionId] = {
          partitionId,
          tableName: sqlTable,
          state: overrides.stateByPartition?.[partitionId] ?? 'NORMAL',
          leaderNodeId: nodes[idx % nodes.length],
          replicas: arrayMap(nodes, (nodeId) => ({nodeId, status: 'active'})),
        };
        idx += 1;
      }
    }
    return {nodeId: 'node-1', partitionsById};
  };

  let poll = 0;
  let fakeNow = 1000;
  const settled = await awaitSettledScenarioBPartitionLayout(
    [{nodeId: 'node-1', address: '10.0.0.1'}],
    {
      partitionPolicies: policies,
      observeTableTransitions: async () => (
        poll === 2 ? [{tableName: 'account_events', partitionTransitionState: 'split_backfilling'}] : []
      ),
      runtime: {
        telemetryNow: () => fakeNow,
        sleepMs: async (ms) => {
          fakeNow += ms;
        },
        partitionSettlePollMs: 50,
        partitionSettleTimeoutMs: 5000,
        partitionSettleStableSamples: 2,
        fetchTelemetryHttpJson: async () => {
          poll += 1;
          if (poll === 1) {
            return {
              status: 200,
              json: buildTargetPlacement({
                counts: {account_events: 2},
                stateByPartition: {'account_events-p1': 'SPLITTING'},
              }),
            };
          }
          return {status: 200, json: buildTargetPlacement()};
        },
      },
    },
  );
  t.equal(settled.status, SCENARIO_B_LAYOUT_SETTLE_STATUS.SETTLED);
  t.equal(settled.expectedReplicaCount, 3, 'settled layout reports expectedReplicaCount === 3');
  t.equal(settled.polls, 4, 'poll 1 transitioning, poll 2 active table transition, polls 3-4 stable settled');
  t.equal(settled.stableSamplesObserved, 2);
  t.equal(settled.placement.activeTransitionsPresent, false);
  t.equal(settled.placement.totalScenarioBPartitions, 16);
  t.equal(settled.placement.minEventPartitionsPerTable, 2);
  t.equal(settled.placement.partitionCountByTable.accounts, 1);
  t.equal(settled.placement.partitionCountByTable.account_events, 4);

  let timeoutNow = 1000;
  const unsettled = await awaitSettledScenarioBPartitionLayout(
    [{nodeId: 'node-1', address: '10.0.0.1'}],
    {
      partitionPolicies: policies,
      observeTableTransitions: async () => [],
      runtime: {
        telemetryNow: () => timeoutNow,
        sleepMs: async (ms) => {
          timeoutNow += Math.max(1, ms);
        },
        partitionSettlePollMs: 50,
        partitionSettleTimeoutMs: 120,
        partitionSettleStableSamples: 2,
        fetchTelemetryHttpJson: async () => ({
          status: 200,
          json: buildTargetPlacement({counts: {account_events: 1}}),
        }),
      },
    },
  );
  t.equal(unsettled.status, SCENARIO_B_LAYOUT_SETTLE_STATUS.UNSETTLED);
  t.equal(unsettled.reason, 'target_partition_count_not_reached');
  t.equal(unsettled.deficits.length, 1);
  t.equal(unsettled.deficits[0].tableName, 'account_events');
});

tap.test('Scenario B runs never execute Scenario A TPC-C semantic gate stage', async (t) => {
  let journeyCalls = 0;
  let sshCalls = 0;
  const deployment = {
    targetId: 'lagrange',
    endpoint: {host: '10.0.0.1', port: 5433, containerId: 'c1'},
    roles: [{role: 'lagrange-node', host: '10.0.0.1', containerId: 'c1'}],
    identity: {products: [{role: 'lagrange-node', host: '10.0.0.1', containerId: 'c1'}]},
  };
  const stage = createSemanticGateStage({
    journey: async () => {
      journeyCalls += 1;
      throw new Error('Scenario A TPC-C journey must never run for scenarioB');
    },
    sshRun: async () => {
      sshCalls += 1;
      return '';
    },
    opts: {},
    evidenceDirOf: (run) => `/tmp/ev/${run.runId}`,
    now: () => 0,
    redeploy: async () => deployment,
  });
  const result = await stage({
    run: {runId: 'r-sb-1', system: 'lagrange', scenario: 'scenarioB'},
    manifest: {campaignId: 'camp-sb'},
    deployment,
  });
  t.equal(journeyCalls, 0);
  t.equal(sshCalls, 0);
  t.equal(result.gate, null);
  t.equal(result.deployment, deployment);
  t.same(result.events, []);
});

tap.test('observePartitionTransitions surfaces transition metadata diagnostics compactly', async (t) => {
  const dataset = createStreamingScenarioBV3Dataset({
    profileId: 'b0-lab-partitioned-v3',
    entityCount: 16,
    seed: 20261130,
  });
  const adapter = await createScenarioBTargetAdapter({
    targetId: SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3,
    dataset,
    createPgClient: () => ({
      async connect() {},
      async end() {},
      async query() {
        return {
          rows: [
            {
              table_name: 'account_events',
              partition_count: 1,
              partition_transition_state: 'blocked',
              partition_transition_metadata: JSON.stringify({
                workflowId: 'split-ae-v2',
                retry: {attemptCount: 10},
                failure: {classification: 'split_execution_failure', message: 'child blocked'},
                admission: {blockingReasons: ['target_node_already_occupied']},
              }),
            },
            {
              table_name: 'merchant_events',
              partition_count: 1,
              partition_transition_state: null,
              partition_transition_metadata: null,
            },
          ],
        };
      },
    }),
    serviceInvoker: async () => ({status: 200, json: {}}),
    endpoint: {host: '127.0.0.1', port: 5433},
  });
  const observed = await adapter.observePartitionTransitions();
  t.same(observed, [{
    tableName: 'account_events',
    partitionCount: 1,
    partitionTransitionState: 'blocked',
    workflowId: 'split-ae-v2',
    attemptCount: 10,
    failureClassification: 'split_execution_failure',
    failureMessage: 'child blocked',
    admissionBlockingReasons: ['target_node_already_occupied'],
  }]);
  await adapter.close();
});

tap.test('observeLeaderlessPartitionDiagnostics summarizes replica_operations and services', async (t) => {
  const dataset = createStreamingScenarioBV3Dataset({
    profileId: 'b0-lab-partitioned-v3',
    entityCount: 16,
    seed: 20261130,
  });
  const adapter = await createScenarioBTargetAdapter({
    targetId: SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3,
    dataset,
    createPgClient: () => ({
      async connect() {},
      async end() {},
      async query(sql) {
        if (/FROM replica_operations/u.test(sql)) {
          return {
            rows: [{
              operation_id: 'op-1',
              partition_id: 'tbl-m_p_left',
              type: 'ADD',
              source_node_id: 'n1',
              target_node_id: 'n2',
              workflow_step: 'SENDING',
              status: 'in_progress',
              create_admission_state: null,
              error_message: null,
              completed_at: null,
              steps_history: JSON.stringify([{step: 'PENDING'}, {step: 'SENDING'}]),
            }],
          };
        }
        return {
          rows: [{
            service_id: 'r-1',
            partition_id: 'tbl-m_p_left',
            node_id: 'n1',
            status: 'syncing',
            raft_role: 'follower',
          }],
        };
      },
    }),
    serviceInvoker: async () => ({status: 200, json: {}}),
    endpoint: {host: '127.0.0.1', port: 5433},
  });
  const diag = await adapter.observeLeaderlessPartitionDiagnostics(['tbl-m_p_left']);
  t.same(diag, {
    replicaOperations: [{
      operationId: 'op-1',
      partitionId: 'tbl-m_p_left',
      type: 'ADD',
      sourceNodeId: 'n1',
      targetNodeId: 'n2',
      workflowStep: 'SENDING',
      status: 'in_progress',
      createAdmissionState: null,
      errorMessage: null,
      completedAt: null,
      bootstrapDeferred: false,
      stepCount: 2,
    }],
    services: [{
      serviceId: 'r-1',
      partitionId: 'tbl-m_p_left',
      nodeId: 'n1',
      status: 'syncing',
      raftRole: 'follower',
    }],
  });
  await adapter.close();
});

tap.test('Scenario B TiDB adapter bootstraps CREATE DATABASE IF NOT EXISTS before database-scoped admin connection', async (t) => {
  const connLog = [];
  const createSqls = [];
  const tidbProduct = createFakeOltpProduct();
  const dataset = createStreamingScenarioBV3Dataset({
    profileId: 'b0-lab-partitioned-v3',
    entityCount: 4,
    seed: 20261130,
  });
  const adapter = await createScenarioBTargetAdapter({
    targetId: SCENARIO_B_TARGET_ID.TIDB_TIKV,
    dataset,
    endpoint: {host: '127.0.0.1', port: 4000},
    databaseName: 'lagrange_tidb_oltp',
    createMysqlConnection: async (opts) => {
      arrayPush(connLog, {database: opts?.database ?? null});
      const inner = await tidbProduct.createMysqlConnection(opts);
      const origQuery = inner.query;
      const origExecute = inner.execute;
      return {
        ...inner,
        query: async (sql, params) => {
          if (/CREATE DATABASE/iu.test(String(sql))) arrayPush(createSqls, String(sql));
          return origQuery(sql, params);
        },
        execute: async (sql, params) => {
          if (/^\s*(?:CREATE\s+DATABASE|DROP\s+TABLE|CREATE\s+TABLE|CREATE\s+INDEX)\b/iu.test(String(sql))) {
            const err = new Error('It is not supported to prepare DDL statements');
            err.errno = 8116;
            throw err;
          }
          return origExecute(sql, params);
        },
      };
    },
  });
  try {
    await adapter.prepareDataset();
    t.equal(connLog[0].database, null, 'bootstrap connection omits database so fresh TiDB accepts it');
    t.equal(connLog[1].database, 'lagrange_tidb_oltp', 'admin connection targets created database');
    t.ok(
      arraySome(createSqls, (sql) => stringIncludes(sql, 'CREATE DATABASE IF NOT EXISTS `lagrange_tidb_oltp`')),
      `expected CREATE DATABASE IF NOT EXISTS, saw: ${JSON.stringify(createSqls)}`,
    );
  } finally {
    await adapter.close();
  }
});

function buildV3PartitionPlacementFixture(policies, nodes, replicaOverrideByPartition = {}) {
  const partitionsById = {};
  let idx = 0;
  for (const [sqlTable] of TABLE_TO_DATASET_KEY) {
    for (let part = 1; part <= policies[sqlTable].targetPartitions; part += 1) {
      const partitionId = `${sqlTable}-p${part}`;
      partitionsById[partitionId] = {
        partitionId, tableName: sqlTable, state: 'NORMAL',
        leaderNodeId: nodes[idx % nodes.length],
        replicas: replicaOverrideByPartition[partitionId] ??
          arrayMap(nodes, (nodeId) => ({nodeId, status: 'active'})),
      };
      idx += 1;
    }
  }
  return {nodeId: nodes[0], partitionsById};
}

tap.test('Step 04 negative controls: under-replicated partitions and missing observeTableTransitions fail closed', async (t) => {
  const policies = createStreamingScenarioBV3Dataset({
    profileId: 'b0-lab-partitioned-v3', seed: 20261130,
  }).partitionPolicies;
  const nodes = ['node-1', 'node-2', 'node-3'];

  // Negative control 9a: missing observeTableTransitions fails closed immediately
  const missingObs = await awaitSettledScenarioBPartitionLayout(
    [{nodeId: 'node-1', address: '10.0.0.1'}],
    {
      partitionPolicies: policies, observeTableTransitions: null,
      runtime: {
        partitionSettlePollMs: 10, partitionSettleTimeoutMs: 500,
        fetchTelemetryHttpJson: async () => ({
          status: 200, json: buildV3PartitionPlacementFixture(policies, nodes),
        }),
      },
    },
  );
  t.equal(missingObs.status, SCENARIO_B_LAYOUT_SETTLE_STATUS.UNSETTLED);
  t.equal(missingObs.reason, 'table_transition_query_failed:observe_table_transitions_missing');
  t.equal(missingObs.polls, 0);

  const runUnderReplicatedCase = async (replicaOverride) => {
    let clock = 1000;
    return awaitSettledScenarioBPartitionLayout(
      arrayMap(nodes, (nodeId, i) => ({nodeId, address: `10.0.0.${i + 1}`})),
      {
        partitionPolicies: policies,
        observeTableTransitions: async () => [],
        expectedReplicationFactor: 3,
        runtime: {
          telemetryNow: () => clock,
          sleepMs: async (ms) => {
            clock += Math.max(1, ms);
          },
          partitionSettlePollMs: 50, partitionSettleTimeoutMs: 120,
          partitionSettleStableSamples: 2,
          fetchTelemetryHttpJson: async () => ({
            status: 200, json: buildV3PartitionPlacementFixture(policies, nodes, replicaOverride),
          }),
        },
      },
    );
  };

  const backfilling = await runUnderReplicatedCase({
    'account_events-p1': [
      {nodeId: 'node-1', status: 'active'}, {nodeId: 'node-2', status: 'active'},
      {nodeId: 'node-3', status: 'backfilling'},
    ],
  });
  t.equal(backfilling.status, SCENARIO_B_LAYOUT_SETTLE_STATUS.UNSETTLED);
  t.equal(backfilling.reason, 'under_replicated_partitions');
  t.equal(backfilling.deficits[0].partitionId, 'account_events-p1');
  t.equal(backfilling.deficits[0].observedActiveDistinctNodes, 2);
  t.equal(backfilling.deficits[0].nonActiveReplicaCount, 1);

  const dupNodeSkew = await runUnderReplicatedCase({
    'merchant_events-p2': [
      {nodeId: 'node-1', status: 'active'}, {nodeId: 'node-1', status: 'active'},
      {nodeId: 'node-2', status: 'active'},
    ],
  });
  t.equal(dupNodeSkew.status, SCENARIO_B_LAYOUT_SETTLE_STATUS.UNSETTLED);
  t.equal(dupNodeSkew.reason, 'under_replicated_partitions');
  t.equal(dupNodeSkew.deficits[0].partitionId, 'merchant_events-p2');
  t.equal(dupNodeSkew.deficits[0].observedActiveDistinctNodes, 2);
});

tap.test('Step 04 negative controls: missing telemetryNodes on partitioned Lagrange fails closed & corrupt trace header preserved', async (t) => {
  const traceResp = buildLagrangeHttpServiceResponse(
    {
      requestId: 'req-trace-1', actualGraphShape: 'local-only', decision: 'APPROVE',
      totalScoreBps: 100, stageDigests: {account: 'a'.repeat(64)},
      oracleDigest: 'b'.repeat(64), decisionBytes: 200,
      execution: {servicesInvoked: ['account-risk'], stageSpans: []},
    },
    1000,
    1010,
    {
      artifactDigest: 'sha256:' + '1'.repeat(64),
      manifestDigest: 'sha256:' + '2'.repeat(64),
      packageId: 'service-package-' + '3'.repeat(64),
    },
    {requestId: 'req-trace-1'},
    {'x-lagrange-runtime-execution-trace': 'z1:!!!not-valid-zlib-base64!!!'},
  );
  t.equal(
    traceResp.executionMetadata.runtimeExecutionTraceError?.code,
    'RUNTIME_TRACE_HEADER_CORRUPT',
    'corrupt z1 runtime trace header surfaces explicit RUNTIME_TRACE_HEADER_CORRUPT diagnostic',
  );

  // Negative control 8: missing telemetryNodes on partitioned Lagrange fails closed in phase 2
  const evidenceDir = makeTempDir('scenario-b-step04-no-tel-');
  const sqlEvents = [];
  try {
    const noOpLagrangePgClient = () => ({
      connect: async () => {}, end: async () => {},
      async query(sql) {
        const s = String(sql);
        if (stringIncludes(s, 'INSTALL SERVICE')) arrayPush(sqlEvents, 'INSTALL_SERVICE');
        if (/^SELECT COUNT\(\*\)/iu.test(s)) {
          throw Object.assign(new Error('table missing'), {code: '42P01'});
        }
        return {rows: [], rowCount: 0};
      },
    });
    const baseOpts = {
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      system: 'lagrange', scenario: 'scenarioB', subkind: 'aggregate-mix',
      connection: {
        endpoint: {host: '127.0.0.1', port: 5433},
        httpEndpoint: {host: '127.0.0.1', port: 18080},
      },
      drivers: {
        createPgClient: noOpLagrangePgClient,
        createHttpServiceClient: () => ({
          getJson: async () => ({statusCode: 200, json: {ok: true}}),
          postJson: async () => ({statusCode: 200, json: {}}),
          end: async () => {},
        }),
      },
      plan: {
        offeredRatePerSec: 10, repetition: 1, orderIndex: 0, sweepPlanSha256: null,
        workload: {
          profileId: 'b0-lab-partitioned-v3', seed: 20261130, workers: 1,
          warmupOperationsPerWorker: 0, measurementOperationsPerWorker: 2,
          targetGraphShape: 'aggregate-mix',
        },
      },
      evidenceDir,
    };
    const res = await executeBenchmarkWorkload({...baseOpts, telemetryNodes: []});
    const phasesByName = res.observations.setupPhases.byName;
    const dsPhase = phasesByName.dataset_loaded_and_verified;
    const layoutKey = SCENARIO_B_SETUP_PHASE.PARTITION_LAYOUT_SETTLED;
    t.equal(res.observations.runStatus, 'setup-failed');
    t.equal(
      res.observations.setup.code,
      SCENARIO_B_SETUP_ERROR_CODE.PARTITION_LAYOUT_TELEMETRY_UNAVAILABLE,
    );
    t.equal(res.observations.setup.phase, layoutKey);
    t.equal(res.observations.setupPhases.failingPhase, layoutKey);
    t.equal(dsPhase.status, SCENARIO_B_SETUP_PHASE_STATUS.PARTIAL);
    t.ok(typeof dsPhase.startedAt === 'string' && dsPhase.elapsedMs >= 0);
    t.equal(dsPhase.detail.datasetLoad.status, SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED);
    const notReached = SCENARIO_B_SETUP_PHASE_STATUS.NOT_REACHED;
    t.equal(phasesByName.service_definitions_deployed.status, notReached);
    t.equal(sqlEvents.length, 0, 'INSTALL SERVICE was never issued before layout settlement');

    const labPol = createStreamingScenarioBV3Dataset({
      profileId: 'b0-lab-partitioned-v3', seed: 20261130,
    }).partitionPolicies;
    const nodes3 = ['node-1', 'node-2', 'node-3'];
    const placementJson = buildV3PartitionPlacementFixture(labPol, nodes3);
    const settledRes = await executeBenchmarkWorkload({
      ...baseOpts,
      telemetryNodes: arrayMap(nodes3, (nodeId, i) => ({nodeId, address: `10.0.0.${i + 1}`})),
      runtime: {
        partitionSettlePollMs: 1, partitionSettleTimeoutMs: 500, partitionSettleStableSamples: 1,
        fetchTelemetryHttpJson: async () => ({status: 200, json: placementJson}),
      },
    });
    const layoutPhase = settledRes.observations.setupPhases.byName.partition_layout_settled;
    t.equal(layoutPhase.status, SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED);
    t.equal(layoutPhase.detail.expectedReplicaCount, 3);
  } finally {
    fs.rmSync(evidenceDir, {recursive: true, force: true});
  }
});

tap.test('Step 04 phase order & 7 attributable setupPhases: services deploy strictly after dataset verification on completed and SETUP_FAILED runs', {timeout: 180_000}, async (t) => {
  const completedRes = await runScenarioBDriverForTarget({
    targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
    subkind: 'fan-out', useHttpIngress: true, queryDelayMs: 1,
  });
  const completedPhases = completedRes.output.observations.setupPhases;
  t.equal(completedRes.output.observations.runStatus, 'completed');
  t.equal(completedPhases.failingPhase, null);
  t.same(completedPhases.order, SCENARIO_B_SETUP_PHASE_ORDER);
  t.equal(completedPhases.phases.length, 7);
  const byName = completedPhases.byName;
  t.equal(byName.dataset_loaded_and_verified.status, SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED);
  t.equal(byName.service_definitions_deployed.status, SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED);
  t.equal(byName.binding_cells_ready.status, SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED);
  t.equal(byName.ingress_verified.status, SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED);
  t.equal(byName.warmup_completed.status, SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED);
  t.equal(byName.measurement_started.status, SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED);
  t.ok(
    Date.parse(byName.dataset_loaded_and_verified.endedAt) <=
      Date.parse(byName.service_definitions_deployed.startedAt),
    'services deploy strictly after dataset verified',
  );
  t.ok(
    Date.parse(byName.service_definitions_deployed.endedAt) <=
      Date.parse(byName.binding_cells_ready.startedAt),
    'binding readiness runs after service deployment',
  );
  t.ok(
    Date.parse(byName.binding_cells_ready.endedAt) <=
      Date.parse(byName.ingress_verified.startedAt),
    'ingress verification runs after binding readiness',
  );
  t.equal(byName.binding_cells_ready.detail.bindings.length, 5);
  t.equal(byName.ingress_verified.detail.oracleVerified, true);
  t.same(
    [...byName.service_definitions_deployed.detail.serviceNames].sort(),
    ['account-risk', 'device-risk', 'merchant-risk', 'related-account-risk'],
    'service_definitions_deployed.detail.serviceNames lists all 4 Scenario B services',
  );

  // Negative control 10: SETUP_FAILED at binding_cells_ready preserves exact phase & typed code
  const evidenceDir = makeTempDir('scenario-b-step04-phase-fail-');
  const orderLog = [];
  try {
    const product = createFakeOltpProduct();
    const wrappedPgClient = (opts) => {
      const inner = product.createPgClient(opts);
      return {
        ...inner,
        async query(sql, params) {
          const s = String(sql);
          if (stringIncludes(s, 'INSERT INTO accounts')) arrayPush(orderLog, 'dataset_load');
          if (stringIncludes(s, 'ORDER BY account_id')) arrayPush(orderLog, 'dataset_verify');
          if (stringIncludes(s, 'PUBLISH SERVICE')) return handleSqlitePublishArtifact(params);
          if (stringIncludes(s, 'INSTALL SERVICE')) {
            arrayPush(orderLog, 'service_deploy');
            return {rows: [{package_id: `service-package-${'a'.repeat(64)}`}]};
          }
          if (stringIncludes(s, 'CREATE BINDING')) {
            const p = JSON.parse(params[0]);
            return {
              rows: [{
                binding_id: `b-${p.name}`, binding_name: p.name,
                binding_version_id: `bv-${p.name}`, source_kind: p.source.kind,
              }],
            };
          }
          if (stringIncludes(s, 'CONFIGURE SERVICE ACCESS')) return {rows: [{ok: true}]};
          if (s === 'SHOW SERVICES') {
            arrayPush(orderLog, 'binding_placement');
            throw Object.assign(new Error('relation "services" does not exist'), {code: '42P01'});
          }
          return inner.query(sql, params);
        },
      };
    };
    const failedRun = await executeBenchmarkWorkload({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      system: 'lagrange', scenario: 'scenarioB', subkind: 'aggregate-mix',
      connection: {
        endpoint: {host: '127.0.0.1', port: 5433},
        httpEndpoint: {host: '127.0.0.1', port: 18080},
      },
      drivers: {
        createPgClient: wrappedPgClient,
        createHttpServiceClient: () => ({
          getJson: async () => ({statusCode: 200, json: {ok: true}}),
          postJson: async () => ({statusCode: 200, json: {}}),
          end: async () => {},
        }),
      },
      runtime: {placementMaxAttempts: 1, placementPollDelayMs: 0},
      plan: {
        offeredRatePerSec: 100, repetition: 1, orderIndex: 0, sweepPlanSha256: null,
        workload: {
          profileId: 'b0-smoke', seed: 20261130, workers: 1,
          warmupOperationsPerWorker: 0, measurementOperationsPerWorker: 2,
          targetGraphShape: 'aggregate-mix',
        },
      },
      evidenceDir,
    });
    const failedPhases = failedRun.observations.setupPhases;
    const expectedCode = SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY;
    t.equal(failedRun.observations.runStatus, 'setup-failed');
    t.equal(failedRun.observations.setup.code, expectedCode);
    t.equal(failedRun.observations.setup.phase, SCENARIO_B_SETUP_PHASE.BINDING_CELLS_READY);
    t.equal(failedPhases.failingPhase, SCENARIO_B_SETUP_PHASE.BINDING_CELLS_READY);
    const doneStatus = SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED;
    t.equal(failedPhases.byName.dataset_loaded_and_verified.status, doneStatus);
    t.equal(failedPhases.byName.service_definitions_deployed.status, doneStatus);
    t.equal(failedPhases.byName.binding_cells_ready.status, SCENARIO_B_SETUP_PHASE_STATUS.FAILED);
    t.equal(failedPhases.byName.ingress_verified.status, SCENARIO_B_SETUP_PHASE_STATUS.NOT_REACHED);
    const firstVerifyIdx = arrayIndexOf(orderLog, 'dataset_verify');
    const firstDeployIdx = arrayIndexOf(orderLog, 'service_deploy');
    const firstPlacementIdx = arrayIndexOf(orderLog, 'binding_placement');
    t.ok(firstVerifyIdx >= 0 && firstDeployIdx > firstVerifyIdx, 'deploy after dataset_verify');
    t.ok(firstPlacementIdx > firstDeployIdx, 'placement runs after service_deploy');
  } finally {
    fs.rmSync(evidenceDir, {recursive: true, force: true});
  }
});
