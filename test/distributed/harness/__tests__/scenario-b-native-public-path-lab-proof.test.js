/**
 * Discriminating witness tests for Quest Q3 (`scenario-b-native-public-path-lab-proof`):
 * - `exact-artifact-and-real-deployment-identity`
 * - `native-public-ingress-and-nested-trace`
 * - `observed-distinct-partition-owners`
 * - `correctness-readback-and-failure-controls`
 * - `canonical-evidence-admission`
 * - `lab-resource-closure`
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {before, describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  SCENARIO_B_DEPLOY_ERROR_CODE,
  SCENARIO_B_RISK_CALL_BINDINGS,
  SCENARIO_B_RISK_SERVICE_NAMES,
  SCENARIO_B_SERVICE_DEPLOY_PHASE,
  awaitScenarioBBindingPlacement,
  compileScenarioBRiskDecisionService,
  deployLagrangeScenarioBServices,
  ensureLagrangeScenarioBTable,
  executeWithProvisioningRetry,
  isTransientProvisioningError,
  verifyScenarioBHttpAndCallIngress,
} from '../../../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';
import {
  createScenarioBCompiledServiceHarness,
} from '../../../../examples/scenario-b-risk-decision/scenario-b-service-harness.js';
import {
  deriveRequestServiceDefinitionId,
} from '../../../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {CallCellInvoker} from '../../../../src/service/call-cell-invoker.js';
import {emitServiceEntry} from '../../../../src/service/service-entry-generator.js';
import {
  ADMISSION_REASON,
  CLAIM_CELL_STATUS,
  CLAIM_KIND,
  evaluateBenchmarkClaimAdmission,
} from '../benchmark-claim-admission.js';
import {
  readInvalidationLedger,
} from '../benchmark-invalidation-ledger.js';
import {
  BENCHMARK_SCENARIO,
  CLOSURE_STATUS,
  EXECUTION_TARGET,
  computeRunObservationsDigest,
  validateCampaignHeader,
  validateRunRecord,
} from '../raw-observation-record.js';
import {
  evaluateLagrangeClusterReadiness,
} from '../real-product-lagrange-readiness-evaluation.js';
import {
  SCENARIO_B_TARGET_ID,
  getScenarioBConfiguration,
} from '../scenario-b-configuration-registry.js';
import {
  deployAndAwaitLagrangeHttpServices,
} from '../scenario-b-dynamic-investigation-dataset.js';
import {
  verifyScenarioBDynamicInvestigationResult,
} from '../scenario-b-dynamic-investigation-oracle.js';
import {
  buildScenarioBWorkloadPlan,
  generateScenarioBRiskDataset,
} from '../scenario-b-risk-dataset.js';
import {
  SCENARIO_B_MAX_DECISION_BYTES,
  TABLE_TO_DATASET_KEY,
  computeExpectedDatasetVerification,
  createTypedError,
  evaluateScenarioBRequestOracle,
  extractRowsArray,
  populateScenarioBSqlTables,
  verifyScenarioBDecisionResult,
} from '../scenario-b-risk-oracle.js';
import {handleSqlitePublishArtifact} from './scenario-b-campaign-test-helpers.js';

const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySome = Function.call.bind(Array.prototype.some);
const regexpTest = Function.call.bind(RegExp.prototype.test);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);
const LAB_QUALIFICATION_EVIDENCE_PATH = path.join(
  REPO_ROOT,
  'data/tidb-comparison/scenario-b-q3-lab-3node-qualification.json',
);
const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const HEX_64_PATTERN = /^[0-9a-f]{64}$/u;
const V2_SEED = 20261130;

let compiledService = null;
let b0Dataset = null;

before(async () => {
  compiledService = await compileScenarioBRiskDecisionService();
  b0Dataset = generateScenarioBRiskDataset({profileId: 'b0-smoke', seed: V2_SEED});
});

function loadLabQualificationEvidence() {
  assert.equal(
    fs.existsSync(LAB_QUALIFICATION_EVIDENCE_PATH),
    true,
    `Missing live 3-node lab qualification evidence at ${LAB_QUALIFICATION_EVIDENCE_PATH}`,
  );
  return JSON.parse(fs.readFileSync(LAB_QUALIFICATION_EVIDENCE_PATH, 'utf8'));
}

const MOCK_CALL_STAGE_BY_BINDING = Object.freeze({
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

function buildMockDecisionBody(reqBody) {
  const decision = {
    requestId: reqBody.requestId,
    actualGraphShape: 'local-only',
    decision: 'APPROVE',
    totalScoreBps: 250,
    stageDigests: {account: 'b'.repeat(64)},
    oracleDigest: 'c'.repeat(64),
    decisionBytes: 256,
  };
  return decision;
}

function createScenarioBDeploymentMockFixture(overrides = {}) {
  const readyNodes = overrides.readyNodes ?? ['node-1', 'node-2', 'node-3'];
  const nodeRows = overrides.nodeRows ?? arrayMap(readyNodes, (nodeId) => ({
    node_id: nodeId, status: 'active', connection_state: 'ready',
  }));
  const configuredPolicies = [];
  const showServicesRows = [];
  const bindingRows = [];
  const definitionRows = [
    {service_id: 'sys-wasm-meta', binding_version_id: null, status: 'active'},
    {service_id: 'sys-admin-meta', binding_version_id: null, status: 'active'},
    {service_id: 'sys-postgres-wire', binding_version_id: null, status: 'active'},
  ];
  const runtimeServiceRows = [
    {service_id: 'sys-postgres-wire-r1', node_id: readyNodes[0] || 'node-1', status: 'active'},
  ];
  const replicaOperationRows = overrides.replicaOperations ?? [];
  const seededAccounts = overrides.seededAccounts ?? [{account_id: 'acc-seeded-1'}];

  const handleCreateBinding = (params) => {
    const payload = JSON.parse(params[0]);
    const bindingName = payload.name;
    const sourceKind = payload.source.kind;
    const bindingId = `binding-${bindingName}`;
    const bindingVersionId = `bv-${bindingName}-v1`;
    const serviceId = deriveRequestServiceDefinitionId(bindingVersionId);
    bindingRows.push({
      binding_id: bindingId,
      binding_name: bindingName,
      binding_version_id: bindingVersionId,
      source_kind: sourceKind,
    });
    definitionRows.push({
      service_id: serviceId,
      binding_version_id: bindingVersionId,
      status: 'active',
    });
    for (let i = 0; i < readyNodes.length; i += 1) {
      runtimeServiceRows.push({
        service_id: `${serviceId}-r${i + 1}`,
        node_id: readyNodes[i],
        status: 'active',
      });
    }
    return {
      rows: [{
        binding_id: bindingId,
        binding_name: bindingName,
        binding_version_id: bindingVersionId,
        source_kind: sourceKind,
      }],
    };
  };

  const handleInstallService = (params) => {
    const payload = JSON.parse(params[0]);
    const serviceName = payload.manifest?.service?.name || payload.manifest?.name || 'unknown';
    showServicesRows.push({
      service_name: serviceName,
      desired_state: 'active',
      rollout_state: 'converged',
      readiness_state: 'ready',
      latest_failure_id: null,
    });
    if (overrides.onInstallService) return overrides.onInstallService(serviceName, payload);
    return {rows: [{package_id: `service-package-${'a'.repeat(64)}`}]};
  };

  const handleCallBinding = (params) => {
    const payload = JSON.parse(params[0]);
    const spec = MOCK_CALL_STAGE_BY_BINDING[payload.name];
    const entityId = payload.arguments[spec.paramName];
    return {
      rows: [{
        name: payload.name,
        result: JSON.stringify({
          stageName: spec.stageName,
          entityId,
          scoreBps: 100,
          rowsScanned: 2,
          stageDigest: 'd'.repeat(64),
        }),
      }],
    };
  };

  const sqlMatchers = [
    [(sql) => stringStartsWith(sql, 'PUBLISH SERVICE'), (_sql, params) => handleSqlitePublishArtifact(params)],
    [(sql) => stringStartsWith(sql, 'INSTALL SERVICE'), (_sql, params) => handleInstallService(params)],
    [(sql) => stringStartsWith(sql, 'CREATE BINDING'), (_sql, params) => handleCreateBinding(params)],
    [(sql) => stringStartsWith(sql, 'CONFIGURE SERVICE ACCESS'), (_sql, params) => {
      configuredPolicies.push(JSON.parse(params[0]));
      return {rows: [{configured: true}]};
    }],
    [(sql) => sql === 'SHOW SERVICES', () => ({rows: overrides.showServicesRows ?? showServicesRows})],
    [(sql) => stringIncludes(sql, 'FROM nodes'), () => ({rows: nodeRows})],
    [(sql) => stringIncludes(sql, 'FROM service_bindings'), () => ({rows: bindingRows})],
    [(sql) => stringIncludes(sql, 'FROM service_definitions'), () => ({rows: definitionRows})],
    [(sql) => stringIncludes(sql, 'FROM services'), () => ({rows: runtimeServiceRows})],
    [(sql) => stringIncludes(sql, 'FROM replica_operations'), () => ({rows: replicaOperationRows})],
    [(sql) => stringStartsWith(sql, 'CALL BINDING'), (_sql, params) => handleCallBinding(params)],
    [(sql) => stringIncludes(sql, 'FROM accounts'), () => ({rows: seededAccounts})],
  ];

  const executeSql = async (sql, params = []) => {
    if (overrides.onSql) {
      const custom = await overrides.onSql(sql, params, {
        bindingRows, definitionRows, runtimeServiceRows, showServicesRows,
      });
      if (custom !== undefined) return custom;
    }
    for (const [matches, handler] of sqlMatchers) {
      if (matches(sql)) return handler(sql, params);
    }
    return {rows: []};
  };

  const createHttpClients = (count = 1, clientOverrides = {}) => arrayMap(
    Array.from({length: count}, (_v, idx) => idx),
    (idx) => ({
      getJson: clientOverrides.getJson ??
        (async () => ({statusCode: 200, json: {ok: true, service: 'account-risk'}})),
      postJson: clientOverrides.postJson ??
        (async (_url, reqBody) => ({
          statusCode: 200,
          json: buildMockDecisionBody(reqBody),
          clientIndex: idx,
        })),
    }),
  );

  return {
    bindingRows,
    configuredPolicies,
    createHttpClients,
    definitionRows,
    executeSql,
    runtimeServiceRows,
    showServicesRows,
  };
}

function createStubCallCellInvoker() {
  return new CallCellInvoker({
    batchExecutor: {executeBatches: async () => [], planShards: () => ({shards: []})},
    partitionTopology: {resolveShardHost: () => null},
    reduceCoordinator: {
      acquireReduceLease: async () => {},
      publishFinalSnapshot: async () => {},
      publishPartial: async () => {},
      resolveCompletePartialSet: async () => ({partials: [], witness: {}}),
      seedInvocation: async () => {},
    },
    routeResolver: {resolve: () => ({})},
    statementAdapter: {invoke: async () => ({})},
  });
}

describe('Quest Q3: Scenario B Native Public-Path Lab Proof', () => {
  it('exact-artifact-and-real-deployment-identity: verifies exact compiled artifact digests and 3-node physical lab deployment identity', () => {
    // Positive control: compiled service package has valid sha256 artifact digest and 4 services
    assert.equal(regexpTest(SHA256_PATTERN, compiledService.artifactDigest), true);
    assert.equal(compiledService.serviceNames.length, 4);

    const evidence = loadLabQualificationEvidence();
    assert.equal(evidence.schema, 'scenario-b-native-public-path-lab-proof/1');
    validateCampaignHeader(evidence.campaignHeader);
    validateRunRecord(evidence.runRecord);

    assert.equal(regexpTest(SHA256_PATTERN, evidence.compiledServices.artifactDigest), true);
    for (const svcName of SCENARIO_B_RISK_SERVICE_NAMES) {
      const recorded = evidence.compiledServices.services?.[svcName];
      assert.ok(recorded, `Missing compiled service evidence for ${svcName}`);
      assert.equal(regexpTest(SHA256_PATTERN, recorded.manifestDigest), true);
      assert.equal(stringStartsWith(recorded.packageId, 'service-package-'), true);
    }
    const accountSvc = evidence.compiledServices.services['account-risk'];
    const committedRequests = arrayFilter(
      evidence.runRecord.observations?.requests || [],
      (req) => req.outcome === 'committed',
    );
    assert.ok(committedRequests.length >= 8);
    for (const req of committedRequests) {
      assert.equal(
        req.effectSummary?.compiledServiceArtifactDigest,
        evidence.compiledServices.artifactDigest,
      );
      assert.equal(
        req.effectSummary?.compiledServiceManifestDigest,
        accountSvc.manifestDigest,
      );
      assert.equal(req.effectSummary?.compiledServicePackageId, accountSvc.packageId);
    }

    const run = evidence.runRecord;
    assert.equal(run.targetId, SCENARIO_B_TARGET_ID.LAGRANGE_3NODE);
    assert.equal(run.executionTarget, EXECUTION_TARGET.LAB);
    assert.equal(run.measurementProvenance.emulatedProduct, false);
    assert.equal(run.correctness.scenarioBVerification.emulatedProduct, false);

    const products = run.identity.products;
    assert.equal(products.length, 3);
    const distinctCids = new Set(arrayMap(products, (p) => p.containerId));
    const distinctHosts = new Set(arrayMap(products, (p) => p.host));
    assert.equal(distinctCids.size, 3);
    assert.equal(distinctHosts.size, 3);
    for (const prod of products) {
      assert.equal(prod.role, 'lagrange-node');
      assert.equal(regexpTest(HEX_64_PATTERN, prod.containerId), true);
      assert.equal(regexpTest(SHA256_PATTERN, prod.imageId), true);
    }
  });

  it('native-public-ingress-and-nested-trace: proves service-cell-v2 callBounded wiring, outbound call policies, and public HTTP nested partition Call Cell trace', async () => {
    // Positive control: service-cell v1 entry generation succeeds
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scen-b-q3-entry-'));
    try {
      const v1Path = path.join(tmpDir, 'entry-v1.js');
      await emitServiceEntry({moduleSpecifier: './lagrange.service.js', outputPath: v1Path});
      assert.equal(fs.existsSync(v1Path), true);

      // Q3 Contract 1: service-cell-v2 entry imports callBounded and threads it to finish/run
      const v2Path = path.join(tmpDir, 'entry-v2.js');
      await emitServiceEntry({
        moduleSpecifier: './lagrange.service.js',
        outputPath: v2Path,
        world: 'service-cell-v2',
      });
      const v2Source = fs.readFileSync(v2Path, 'utf8');
      assert.equal(
        stringIncludes(v2Source, 'callBounded') &&
          stringIncludes(v2Source, 'lagrange:cell/call-context'),
        true,
        'service-cell-v2 generated entry must import callBounded from lagrange:cell/call-context',
      );
    } finally {
      fs.rmSync(tmpDir, {force: true, recursive: true});
    }

    // Q3 Contract 2: CallCellInvoker default nestedCallBudget >= 16
    const invoker = createStubCallCellInvoker();
    assert.ok(
      invoker._callCellBudgets.nestedCallBudget >= 16,
      `Expected CallCellInvoker default nestedCallBudget >= 16, got ${invoker._callCellBudgets.nestedCallBudget}`,
    );

    // Q3 Contract 3: deployAndAwaitLagrangeHttpServices configures outbound calls for Call
    // Bindings, verifies exact per-Binding Cell readiness, and verifies HTTP + Call ingress
    const deployFixture = createScenarioBDeploymentMockFixture();
    const deployReceipt = await deployAndAwaitLagrangeHttpServices(
      deployFixture.executeSql,
      extractRowsArray,
      createTypedError,
      deployFixture.createHttpClients(1),
      {compiled: compiledService, placementMaxAttempts: 2, placementPollDelayMs: 0},
    );
    assert.equal(deployReceipt.deployedBindings.length, 5);
    assert.equal(deployReceipt.placement.expectedReplicaCount, 3);
    assert.equal(deployReceipt.placement.bindings.length, 5);
    assert.equal(deployReceipt.ingress.httpClientCount, 1);
    assert.equal(deployReceipt.ingress.sampleAccountId, 'acc-seeded-1');
    for (const callBindingName of Object.values(SCENARIO_B_RISK_CALL_BINDINGS)) {
      const found = arraySome(
        deployFixture.configuredPolicies,
        (p) =>
          p.binding_name === callBindingName &&
          Array.isArray(p.calls) &&
          p.calls.length >= 3,
      );
      assert.equal(
        found,
        true,
        'Missing CONFIGURE SERVICE ACCESS outbound calls policy for Call Binding ' +
          callBindingName,
      );
    }

    // Fail-closed binding placement: insufficient active replicas throws typed error naming
    // deficient binding instead of silently returning or falling back
    const underReplicatedFixture = createScenarioBDeploymentMockFixture({
      onSql: (sql, _params, state) => {
        if (stringIncludes(sql, 'FROM services')) {
          return {rows: state.runtimeServiceRows.slice(0, 10)};
        }
        return undefined;
      },
    });
    await assert.rejects(
      () => deployAndAwaitLagrangeHttpServices(
        underReplicatedFixture.executeSql,
        extractRowsArray,
        createTypedError,
        underReplicatedFixture.createHttpClients(3),
        {compiled: compiledService, placementMaxAttempts: 2, placementPollDelayMs: 0},
      ),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY);
        assert.equal(err.phase, SCENARIO_B_SERVICE_DEPLOY_PHASE.BINDING_CELLS_READY);
        assert.ok(Array.isArray(err.detail?.deficientBindings));
        assert.ok(err.detail.deficientBindings.length >= 1);
        return true;
      },
    );

    // Q3 Contract 4: live 3-node public HTTP ingress decisions & nested Call Cell traces
    const evidence = loadLabQualificationEvidence();
    const samples = evidence.publicIngressSample;
    assert.ok(Array.isArray(samples) && samples.length >= 8);
    let deepSampleCount = 0;
    for (const sample of samples) {
      const expected = evaluateScenarioBRequestOracle(b0Dataset, sample);
      const {
        accountId: _accountId,
        discoveredChildren: _discoveredChildren,
        nestedCallCount: _nestedCallCount,
        originCellWorld: _originCellWorld,
        serializedResponseBytes: _serializedResponseBytes,
        ...httpDecisionBody
      } = sample;
      assert.equal(verifyScenarioBDecisionResult(expected, httpDecisionBody), true);
      assert.equal(verifyScenarioBDynamicInvestigationResult(expected, httpDecisionBody), true);
      assert.ok(sample.serializedResponseBytes <= SCENARIO_B_MAX_DECISION_BYTES);
      if (sample.maxObservedDepth >= 3) {
        deepSampleCount += 1;
        assert.equal(sample.originCellWorld, 'call-cell');
        assert.ok(sample.nestedCallCount >= 2);
        assert.ok(
          Array.isArray(sample.discoveredChildren) &&
            sample.discoveredChildren.length >= 2,
        );
        for (const edge of sample.discoveredChildren) {
          assert.equal(edge.childBindingName, SCENARIO_B_RISK_CALL_BINDINGS[edge.childStage]);
        }
      }
    }
    assert.ok(deepSampleCount >= 2, 'Expected >=2 multi-hop nested public-ingress decisions');
  });

  it('observed-distinct-partition-owners: verifies RF=3 partition placement and distinct partition owners across the 3 physical lab hosts', () => {
    // Positive control: readiness evaluator accepts a healthy 3-node RF=3 partition table
    const now = Date.now();
    const healthyVerdict = evaluateLagrangeClusterReadiness({
      endpoints: [{health_status: 'healthy', service_id: 'sys-postgres-wire'}],
      expectedNodeIds: ['n1', 'n2', 'n3'],
      nodes: arrayMap(['n1', 'n2', 'n3'], (id) => ({
        connection_state: 'ready',
        last_heartbeat: String(now - 50),
        node_id: id,
        ready_lease_expires_at: String(now + 10000),
        status: 'active',
      })),
      now,
      partitions: [{leader_node_id: 'n1', partition_id: 'p1', replica_count: '3', table_name: 'accounts'}],
      requiredServiceIds: ['sys-postgres-wire'],
      requiredTables: ['accounts'],
      services: arrayMap(['n1', 'n2', 'n3'], (id) => ({
        node_id: id, partition_id: 'p1', raft_role: id === 'n1' ? 'leader' : 'follower', status: 'active',
      })),
    });
    assert.equal(healthyVerdict.ready, true);

    const evidence = loadLabQualificationEvidence();
    const placement = evidence.partitionPlacement;
    assert.ok(placement && typeof placement === 'object');
    assert.equal(placement.replicationFactor, 3);
    assert.equal(placement.distinctHosts.length, 3);
    assert.ok(placement.distinctLeaderNodes.length >= 2);

    for (const [sqlTable] of TABLE_TO_DATASET_KEY) {
      const tbl = placement.tables?.[sqlTable];
      assert.ok(tbl, `Missing observed partition placement for table ${sqlTable}`);
      assert.ok(tbl.partitionCount >= 1);
      assert.ok(Array.isArray(tbl.leaderNodeIds) && tbl.leaderNodeIds.length >= 1);
      assert.equal(tbl.replicaNodeIds.length, 3, `Table ${sqlTable} must have RF=3 across 3 nodes`);
    }
    assert.equal(placement.postWindowPlacement?.routable?.state, 'ready');
  });

  it('correctness-readback-and-failure-controls: verifies Lagrange batch loading without DROP TABLE, readback immutability, and failure controls', async () => {
    // Positive control: dataset verification expectations are deterministic
    const expectedVer = computeExpectedDatasetVerification(b0Dataset);
    assert.equal(typeof expectedVer.expectedLogicalChecksum, 'string');

    // Q3 Contract: populateScenarioBSqlTables on Lagrange skips DROP TABLE and batches INSERTs
    const executedSql = [];
    const lagrangeConfig = getScenarioBConfiguration(SCENARIO_B_TARGET_ID.LAGRANGE_3NODE);
    await populateScenarioBSqlTables(
      async (sql) => {
        executedSql.push(sql);
        if (stringStartsWith(sql, 'SELECT COUNT(*)')) {
          throw Object.assign(new Error('Table not found'), {code: '42P01'});
        }
        return {rowCount: 1, rows: [{row_count: 0}]};
      },
      'pg',
      b0Dataset,
      lagrangeConfig,
      null,
    );
    const dropCount = arrayFilter(executedSql, (s) => stringStartsWith(s, 'DROP TABLE')).length;
    const insertCount = arrayFilter(executedSql, (s) => stringStartsWith(s, 'INSERT INTO')).length;
    assert.equal(dropCount, 0, 'Lagrange populateScenarioBSqlTables must not issue DROP TABLE');
    assert.ok(
      insertCount > 0 && insertCount <= 60,
      `Expected batched INSERT count <= 60 for b0-smoke, got ${insertCount}`,
    );

    const evidence = loadLabQualificationEvidence();
    const run = evidence.runRecord;
    const dsVer = run.deployment.dataset.verification;
    assert.equal(dsVer.status, 'verified');
    assert.equal(dsVer.checksumSource, 'observed-storage-readback');
    assert.equal(dsVer.observedLogicalChecksum, expectedVer.expectedLogicalChecksum);
    assert.equal(run.correctness.finalState.status, 'reconciled');
    assert.equal(
      run.correctness.finalState.before.logicalChecksum,
      run.correctness.finalState.after.logicalChecksum,
    );
    assert.equal(run.observations.accounting.committed, run.observations.accounting.offered);
    assert.equal(run.observations.accounting.unresolved, 0);
    const tf = run.observations.accounting.terminalFailures || {};
    const totalTerminalFailures =
      Number(tf.product_error || 0) + Number(tf.correctness_failure || 0) +
      Number(tf.transport_failure || 0) + Number(tf.harness_fault || 0);
    assert.equal(totalTerminalFailures, 0);

    // Negative failure controls: mutated payload, wrong graphTraceDigest, request-cell-only fan-out
    const plan = buildScenarioBWorkloadPlan({dataset: b0Dataset, requestCount: 8});
    const sampleReq = plan.productRequests[0];
    const oracle = evaluateScenarioBRequestOracle(b0Dataset, sampleReq);
    assert.throws(
      () => verifyScenarioBDynamicInvestigationResult(oracle, {...oracle, graphTraceDigest: 'f'.repeat(64)}),
      /graphTraceDigest/u,
    );
  });

  it('canonical-evidence-admission: refuses historical synthetic Q3 spans with inv-0034 ledger coverage, admits genuine runtime-owned overlapping traces to VALID_OBSERVED, and rejects comparator spoofing', async () => {
    const evidence = loadLabQualificationEvidence();
    assert.equal(evidence.scope.correctnessGateOnly, true);
    assert.equal(evidence.scope.comparativeBaselineClaimed, false);
    assert.equal(evidence.scope.capacityClaimed, false);
    assert.equal(evidence.scope.primaryResearchBaselineNodes, 7);
    assert.equal(evidence.scope.qualifiedTopologyNodes, 3);

    const header = evidence.campaignHeader;
    const run = evidence.runRecord;
    const claim = {
      claimKey: `${run.targetId}/${BENCHMARK_SCENARIO.B}/${run.subkind}`,
      claimKind: CLAIM_KIND.DECISION_THROUGHPUT,
      declared: null,
      forensicReceiptIds: [],
      minDistinctHosts: 3,
      scenario: BENCHMARK_SCENARIO.B,
      subkind: run.subkind,
      targetId: run.targetId,
    };

    // 1. Immutable historical Q3 evidence carried synthetic outer-window stageSpans
    // and is honestly refused by the unweakened serial-fan-out-execution gate.
    const historicalUnadmitted = evaluateBenchmarkClaimAdmission({
      campaignHeaders: new Map([[header.campaignId, header]]),
      claim,
      invalidations: [],
      retainedReferences: [],
      runs: [{file: 'data/tidb-comparison/scenario-b-q3-lab-3node-qualification.json', run}],
    });
    assert.equal(historicalUnadmitted.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(
      arrayIncludes(historicalUnadmitted.reasons, ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION),
      true,
      `Expected serial-fan-out-execution on historical Q3 artifact, got ${JSON.stringify(historicalUnadmitted.reasons)}`,
    );

    // 2. Append-only invalidation ledger inv-0034 explicitly covers the historical Q3 run.
    const ledger = readInvalidationLedger(REPO_ROOT);
    const inv0034 = arrayFind(ledger, (entry) => entry.id === 'inv-0034');
    assert.ok(inv0034, 'Expected canonical invalidation entry inv-0034 in invalidations.ndjson');
    assert.equal(
      inv0034.scope.file,
      'data/tidb-comparison/scenario-b-q3-lab-3node-qualification.json',
    );
    assert.equal(
      arrayIncludes(inv0034.scope.receiptIds, run.runId),
      true,
      `inv-0034 must cover ${run.runId}`,
    );
    assert.equal(
      arrayIncludes(inv0034.reasons, ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION),
      true,
    );
    const historicalWithLedger = evaluateBenchmarkClaimAdmission({
      campaignHeaders: new Map([[header.campaignId, header]]),
      claim,
      invalidations: ledger,
      retainedReferences: [],
      runs: [{file: 'data/tidb-comparison/scenario-b-q3-lab-3node-qualification.json', run}],
    });
    assert.equal(historicalWithLedger.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(
      arrayIncludes(historicalWithLedger.reasons, 'invalidated:inv-0034'),
      true,
      `Expected invalidated:inv-0034, got ${JSON.stringify(historicalWithLedger.reasons)}`,
    );

    // 3. Genuine runtime-owned overlapping descendant-parallel spans from the
    // compiled Scenario B service pass the UNWEAKENED admission gate cleanly.
    const harness = await createScenarioBCompiledServiceHarness({
      compiledService,
      dataset: b0Dataset,
      pageRowBound: 8,
      shardCount: 3,
      stageBarrierDelayMs: 1,
    });
    let realFanOutMeta;
    try {
      const fanOutDecision = await harness.executeDecision({
        accountId: 'acc-4',
        amountCents: 1500,
        profileId: 'b0-smoke',
        requestId: 'req-4',
        workloadVersion: 'scenario-b-dynamic-investigation-v2',
      });
      realFanOutMeta = fanOutDecision.executionMetadata;
    } finally {
      await harness.shutdown();
    }
    assert.equal(realFanOutMeta.overlappingExecutionProven, true);
    assert.ok(realFanOutMeta.fanOutMaxInFlight >= 3);

    const remeasuredRun = structuredClone(run);
    const fanOutReqRecord = arrayFind(
      remeasuredRun.observations.requests,
      (r) => r.effectSummary?.actualGraphShape === 'fan-out',
    );
    assert.ok(fanOutReqRecord);
    fanOutReqRecord.effectSummary.stageSpans = arrayMap(
      realFanOutMeta.stageSpans, (s) => ({...s}),
    );
    fanOutReqRecord.effectSummary.fanOutMaxInFlight = realFanOutMeta.fanOutMaxInFlight;
    fanOutReqRecord.effectSummary.overlappingExecutionProven =
      realFanOutMeta.overlappingExecutionProven;
    remeasuredRun.rawObservationsDigest = computeRunObservationsDigest(remeasuredRun);

    const admitted = evaluateBenchmarkClaimAdmission({
      campaignHeaders: new Map([[header.campaignId, header]]),
      claim,
      invalidations: [],
      retainedReferences: [],
      runs: [{file: 'raw.ndjson', run: remeasuredRun}],
    });
    assert.equal(
      admitted.status,
      CLAIM_CELL_STATUS.VALID_OBSERVED,
      `Expected VALID_OBSERVED with genuine runtime-owned spans, got ${admitted.status}: ${JSON.stringify(admitted.reasons)}`,
    );
    assert.deepEqual(
      admitted.reasons,
      [ADMISSION_REASON.INSUFFICIENT_SAMPLES],
      'Expected only insufficient-samples on correctness pre-gate, got ' +
        JSON.stringify(admitted.reasons),
    );

    // 4. Negative control: comparator image spoofing is rejected
    const spoofedRun = structuredClone(remeasuredRun);
    spoofedRun.identity.products[0].imageRef = 'postgres:17-alpine';
    const rejected = evaluateBenchmarkClaimAdmission({
      campaignHeaders: new Map([[header.campaignId, header]]),
      claim,
      invalidations: [],
      retainedReferences: [],
      runs: [{file: 'raw.ndjson', run: spoofedRun}],
    });
    assert.equal(rejected.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(
      arrayIncludes(rejected.reasons, ADMISSION_REASON.CANDIDATE_IMAGE_IS_COMPARATOR_IMAGE),
      true,
    );
  });

  it('lab-resource-closure: verifies thermal headroom gate, physical host lock release, and zero remaining campaign containers', () => {
    const evidence = loadLabQualificationEvidence();
    const closure = evidence.labClosure;
    assert.ok(closure && typeof closure === 'object');
    assert.equal(closure.thermalGatePassed, true);
    assert.equal(Array.isArray(closure.thermalObservations), true);
    assert.equal(closure.thermalObservations.length, 3);
    assert.equal(
      arrayEvery(
        closure.thermalObservations,
        (obs) => obs.ok === true && Number.isFinite(obs.maxTempC),
      ),
      true,
    );
    assert.equal(closure.locksHeldAndReleased.length, 3);
    assert.equal(closure.closureStatus, CLOSURE_STATUS.COMPLETE);
    assert.equal(closure.remainingCampaignContainers, 0);
    assert.equal(closure.unclosed.length, 0);
    assert.equal(evidence.runRecord.deployment.closure.status, CLOSURE_STATUS.COMPLETE);
  });
});

describe('Step 04 Fail-Closed Negative Controls: Deployment, Placement & Ingress', () => {
  it('fails closed on missing services table (42P01) instead of silently succeeding', async () => {
    const fixture = createScenarioBDeploymentMockFixture({
      onSql: (sql) => {
        if (stringIncludes(sql, 'FROM services')) {
          throw Object.assign(new Error('relation "services" does not exist'), {code: '42P01'});
        }
        return undefined;
      },
    });
    const deployed = await deployLagrangeScenarioBServices({
      compiled: compiledService,
      executeSql: fixture.executeSql,
      extractRowsArray,
    });
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed.deployedBindings,
        executeSql: fixture.executeSql,
        extractRowsArray,
        placementMaxAttempts: 2,
        placementPollDelayMs: 0,
      }),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY);
        assert.equal(err.phase, SCENARIO_B_SERVICE_DEPLOY_PHASE.BINDING_CELLS_READY);
        assert.equal(err.sqlState, '42P01');
        return true;
      },
    );
  });

  it('fails closed on empty rows, null row, or missing columns in placement queries', async () => {
    const emptyNodesFixture = createScenarioBDeploymentMockFixture({readyNodes: []});
    const deployed = await deployLagrangeScenarioBServices({
      compiled: compiledService,
      executeSql: emptyNodesFixture.executeSql,
      extractRowsArray,
    });
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed.deployedBindings,
        executeSql: emptyNodesFixture.executeSql,
        extractRowsArray,
        placementMaxAttempts: 2,
        placementPollDelayMs: 0,
      }),
      {
        code: SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY,
        phase: SCENARIO_B_SERVICE_DEPLOY_PHASE.BINDING_CELLS_READY,
      },
    );

    const nullRowFixture = createScenarioBDeploymentMockFixture({
      onSql: (sql) => {
        if (sql === 'SHOW SERVICES') return {rows: [null]};
        return undefined;
      },
    });
    const deployed2 = await deployLagrangeScenarioBServices({
      compiled: compiledService,
      executeSql: nullRowFixture.executeSql,
      extractRowsArray,
    });
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed2.deployedBindings,
        executeSql: nullRowFixture.executeSql,
        extractRowsArray,
        placementMaxAttempts: 2,
        placementPollDelayMs: 0,
      }),
      {code: SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY},
    );

    const missingColFixture = createScenarioBDeploymentMockFixture({
      onSql: (sql) => {
        if (stringIncludes(sql, 'FROM nodes')) return {rows: [{}]};
        return undefined;
      },
    });
    const deployed3 = await deployLagrangeScenarioBServices({
      compiled: compiledService,
      executeSql: missingColFixture.executeSql,
      extractRowsArray,
    });
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed3.deployedBindings,
        executeSql: missingColFixture.executeSql,
        extractRowsArray,
        placementMaxAttempts: 2,
        placementPollDelayMs: 0,
      }),
      {code: SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY},
    );
  });

  it('rejects aggregate count=15 when one binding has 0 ready cells and attaches replica_operations diagnostics', async () => {
    const fixture = createScenarioBDeploymentMockFixture({
      replicaOperations: [{
        operation_id: 'op-rt-1',
        entity_type: 'runtime_service',
        entity_id: 'svc-deficient',
        replica_id: 'r-1',
        source_node_id: 'node-1',
        target_node_id: 'node-2',
        workflow_step: 'PENDING',
        status: 'in_progress',
        create_admission_state: 'deferred',
        error_message: 'waiting for lease',
        completed_at: null,
      }],
    });
    const deployed = await deployLagrangeScenarioBServices({
      compiled: compiledService,
      executeSql: fixture.executeSql,
      extractRowsArray,
    });
    const zeroBinding = deployed.deployedBindings[4];
    const bloatedBinding = deployed.deployedBindings[0];
    const skewedRows = arrayFilter(
      fixture.runtimeServiceRows,
      (row) => !stringStartsWith(row.service_id, zeroBinding.serviceId) &&
        !stringStartsWith(row.service_id, 'sys-'),
    );
    // Add 3 extra rows for bloatedBinding so total binding active rows remain 15
    for (let extra = 4; extra <= 6; extra += 1) {
      skewedRows.push({
        service_id: `${bloatedBinding.serviceId}-r${extra}`,
        node_id: `node-${((extra - 1) % 3) + 1}`,
        status: 'active',
      });
    }
    assert.equal(skewedRows.length, 15);
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed.deployedBindings,
        executeSql: async (sql, params) => {
          if (stringIncludes(sql, 'FROM services')) return {rows: skewedRows};
          return fixture.executeSql(sql, params);
        },
        extractRowsArray,
        placementMaxAttempts: 2,
        placementPollDelayMs: 0,
      }),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY);
        assert.equal(stringIncludes(err.message, zeroBinding.bindingName), true);
        assert.equal(err.detail.deficientBindings.length, 1);
        assert.equal(err.detail.deficientBindings[0].bindingName, zeroBinding.bindingName);
        assert.equal(err.detail.deficientBindings[0].readyCellCount, 0);
        assert.equal(err.detail.replicaOperations.length, 1);
        assert.equal(err.detail.replicaOperations[0].operation_id, 'op-rt-1');
        return true;
      },
    );
  });

  it('rejects duplicate-node skew where 3 active cells sit on only 2 distinct ready nodes', async () => {
    const fixture = createScenarioBDeploymentMockFixture();
    const deployed = await deployLagrangeScenarioBServices({
      compiled: compiledService,
      executeSql: fixture.executeSql,
      extractRowsArray,
    });
    const targetBinding = deployed.deployedBindings[2];
    const skewedRows = arrayMap(fixture.runtimeServiceRows, (row) => (
      stringStartsWith(row.service_id, targetBinding.serviceId) && row.node_id === 'node-3' ?
        {...row, node_id: 'node-1'} : row
    ));
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed.deployedBindings,
        executeSql: async (sql, params) => {
          if (stringIncludes(sql, 'FROM services')) return {rows: skewedRows};
          return fixture.executeSql(sql, params);
        },
        extractRowsArray,
        placementMaxAttempts: 2,
        placementPollDelayMs: 0,
      }),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY);
        assert.equal(err.detail.deficientBindings.length, 1);
        assert.equal(err.detail.deficientBindings[0].bindingName, targetBinding.bindingName);
        assert.equal(err.detail.deficientBindings[0].readyCellCount, 3);
        assert.equal(err.detail.deficientBindings[0].distinctReadyNodeCount, 2);
        return true;
      },
    );
  });

  it('rejects missing/inactive service_definitions row, mismatched binding_version_id, and degraded SHOW SERVICES', async () => {
    const fixture = createScenarioBDeploymentMockFixture();
    const deployed = await deployLagrangeScenarioBServices({
      compiled: compiledService,
      executeSql: fixture.executeSql,
      extractRowsArray,
    });
    const targetBinding = deployed.deployedBindings[1];

    // Inactive service_definitions row
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed.deployedBindings,
        executeSql: async (sql, params) => {
          if (stringIncludes(sql, 'FROM service_definitions')) {
            return {
              rows: arrayMap(fixture.definitionRows, (r) => (
                r.service_id === targetBinding.serviceId ? {...r, status: 'draining'} : r
              )),
            };
          }
          return fixture.executeSql(sql, params);
        },
        extractRowsArray,
        placementMaxAttempts: 2,
        placementPollDelayMs: 0,
      }),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY);
        assert.equal(err.detail.deficientBindings[0].bindingName, targetBinding.bindingName);
        assert.equal(err.detail.deficientBindings[0].definitionStatus, 'draining');
        return true;
      },
    );

    // Mismatched binding_version_id on service_definitions row
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed.deployedBindings,
        executeSql: async (sql, params) => {
          if (stringIncludes(sql, 'FROM service_definitions')) {
            return {
              rows: arrayMap(fixture.definitionRows, (r) => (
                r.service_id === targetBinding.serviceId ?
                  {...r, binding_version_id: 'bv-stale-other'} : r
              )),
            };
          }
          return fixture.executeSql(sql, params);
        },
        extractRowsArray,
        placementMaxAttempts: 2,
        placementPollDelayMs: 0,
      }),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY);
        assert.equal(err.detail.deficientBindings[0].bindingName, targetBinding.bindingName);
        assert.equal(
          arrayIncludes(
            err.detail.deficientBindings[0].reasons,
            'service_definition_binding_version_mismatch',
          ),
          true,
        );
        return true;
      },
    );

    // Unready SHOW SERVICES row (latest_failure_id !== null)
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed.deployedBindings,
        executeSql: async (sql, params) => {
          if (sql === 'SHOW SERVICES') {
            return {
              rows: arrayMap(fixture.showServicesRows, (r) => (
                r.service_name === 'merchant-risk' ?
                  {...r, latest_failure_id: 'fail-42'} : r
              )),
            };
          }
          return fixture.executeSql(sql, params);
        },
        extractRowsArray,
        placementMaxAttempts: 2,
        placementPollDelayMs: 0,
      }),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY);
        assert.equal(err.detail.unreadyServices[0].serviceName, 'merchant-risk');
        return true;
      },
    );
  });

  it('rejects empty httpClients or httpClients missing postJson/getJson', async () => {
    const fixture = createScenarioBDeploymentMockFixture();
    await assert.rejects(
      () => verifyScenarioBHttpAndCallIngress({
        executeSql: fixture.executeSql,
        extractRowsArray,
        httpClients: [],
      }),
      {
        code: SCENARIO_B_DEPLOY_ERROR_CODE.INGRESS_INVALID_HTTP_CLIENTS,
        phase: SCENARIO_B_SERVICE_DEPLOY_PHASE.INGRESS_VERIFIED,
      },
    );
    await assert.rejects(
      () => verifyScenarioBHttpAndCallIngress({
        executeSql: fixture.executeSql,
        extractRowsArray,
        httpClients: [{getJson: async () => ({statusCode: 200, json: {ok: true}})}],
      }),
      {
        code: SCENARIO_B_DEPLOY_ERROR_CODE.INGRESS_INVALID_HTTP_CLIENTS,
        phase: SCENARIO_B_SERVICE_DEPLOY_PHASE.INGRESS_VERIFIED,
      },
    );
  });

  it('verifies single-endpoint POST /risk/decision fail-closed, rejects empty accounts table, and enforces oracle match', async () => {
    const fixture = createScenarioBDeploymentMockFixture();
    let postCalled = 0;
    await assert.rejects(
      () => verifyScenarioBHttpAndCallIngress({
        executeSql: fixture.executeSql,
        extractRowsArray,
        healthMaxAttempts: 1,
        healthPollDelayMs: 0,
        httpClients: fixture.createHttpClients(1, {
          postJson: async () => {
            postCalled += 1;
            return {statusCode: 500, json: {error: 'internal'}};
          },
        }),
        ingressMaxAttempts: 1,
        ingressPollDelayMs: 0,
      }),
      {
        code: SCENARIO_B_DEPLOY_ERROR_CODE.HTTP_DECISION_INGRESS_FAILED,
        phase: SCENARIO_B_SERVICE_DEPLOY_PHASE.INGRESS_VERIFIED,
      },
    );
    assert.equal(postCalled, 1, 'single-endpoint POST /risk/decision must never be skipped');

    // Empty accounts table fails closed (no acc-1 hardcoded fallback)
    const emptyAccountsFixture = createScenarioBDeploymentMockFixture({seededAccounts: []});
    await assert.rejects(
      () => verifyScenarioBHttpAndCallIngress({
        executeSql: emptyAccountsFixture.executeSql,
        extractRowsArray,
        healthMaxAttempts: 1,
        healthPollDelayMs: 0,
        httpClients: emptyAccountsFixture.createHttpClients(1),
        ingressMaxAttempts: 1,
        ingressPollDelayMs: 0,
      }),
      {
        code: SCENARIO_B_DEPLOY_ERROR_CODE.SEEDED_ACCOUNT_MISSING,
        phase: SCENARIO_B_SERVICE_DEPLOY_PHASE.INGRESS_VERIFIED,
      },
    );

    // Oracle mismatch fails closed
    await assert.rejects(
      () => verifyScenarioBHttpAndCallIngress({
        executeSql: fixture.executeSql,
        extractRowsArray,
        healthMaxAttempts: 1,
        healthPollDelayMs: 0,
        httpClients: fixture.createHttpClients(1),
        ingressMaxAttempts: 1,
        ingressPollDelayMs: 0,
        oracleLookup: () => ({
          decision: 'BLOCK',
          actualGraphShape: 'fan-out',
          totalScoreBps: 9000,
          oracleDigest: 'e'.repeat(64),
        }),
      }),
      {
        code: SCENARIO_B_DEPLOY_ERROR_CODE.HTTP_INGRESS_ORACLE_MISMATCH,
        phase: SCENARIO_B_SERVICE_DEPLOY_PHASE.INGRESS_VERIFIED,
      },
    );
  });

  it('enforces compiler, DDL, retry, and error-preservation fail-closed contracts', async () => {
    // Missing package_id from INSTALL SERVICE never falls back to default tenant package ID
    const missingPkgFixture = createScenarioBDeploymentMockFixture({
      onInstallService: () => ({rows: [{}]}),
    });
    await assert.rejects(
      () => deployAndAwaitLagrangeHttpServices(
        missingPkgFixture.executeSql,
        extractRowsArray,
        createTypedError,
        missingPkgFixture.createHttpClients(1),
        {compiled: compiledService},
      ),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.INSTALL_MISSING_PACKAGE_ID);
        assert.equal(err.phase, SCENARIO_B_SERVICE_DEPLOY_PHASE.SERVICE_DEFINITIONS_DEPLOYED);
        assert.notEqual(err.code, 'COMPILED_RISK_SERVICE_MISSING');
        return true;
      },
    );

    // ensureLagrangeScenarioBTable fails closed on non-CREATE TABLE DDL
    await assert.rejects(
      () => ensureLagrangeScenarioBTable(async () => ({rows: []}), 'DROP TABLE IF EXISTS accounts'),
      {code: SCENARIO_B_DEPLOY_ERROR_CODE.INVALID_TABLE_DDL},
    );

    // executeWithProvisioningRetry fails closed on invalid maxAttempts <= 0
    await assert.rejects(
      () => executeWithProvisioningRetry(async () => 'ok', 0, 0, 'test-op'),
      {code: SCENARIO_B_DEPLOY_ERROR_CODE.INVALID_RETRY_BUDGET},
    );

    // Permanent CALL_BINDING_NOT_FOUND is not retried as transient
    assert.equal(
      isTransientProvisioningError({code: 'CALL_BINDING_NOT_FOUND', message: 'binding x not found'}),
      false,
    );
  });

  it('succeeds cleanly with built-in meta service_definitions (binding_version_id: null) and rejects invalid non-null values', async () => {
    const fixture = createScenarioBDeploymentMockFixture();
    const deployed = await deployLagrangeScenarioBServices({
      compiled: compiledService,
      executeSql: fixture.executeSql,
      extractRowsArray,
    });
    assert.deepEqual(
      [...deployed.serviceNames].sort(),
      [...SCENARIO_B_RISK_SERVICE_NAMES].sort(),
    );
    assert.ok(
      arraySome(
        fixture.definitionRows,
        (r) => r.service_id === 'sys-wasm-meta' && r.binding_version_id === null,
      ),
      'fixture includes real built-in meta service_definitions with binding_version_id: null',
    );
    const receipt = await awaitScenarioBBindingPlacement({
      deployedBindings: deployed.deployedBindings,
      executeSql: fixture.executeSql,
      extractRowsArray,
      placementMaxAttempts: 2,
      placementPollDelayMs: 0,
    });
    assert.equal(receipt.servicesShowReady, true);
    assert.equal(receipt.expectedReplicaCount, 3);
    assert.equal(receipt.bindings.length, 5);

    // Negative control: empty string (non-null invalid) binding_version_id still fails closed
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed.deployedBindings,
        executeSql: async (sql, params) => {
          if (stringIncludes(sql, 'FROM service_definitions')) {
            return {
              rows: [
                {service_id: 'sys-wasm-meta', binding_version_id: '', status: 'active'},
                ...fixture.definitionRows.slice(1),
              ],
            };
          }
          return fixture.executeSql(sql, params);
        },
        extractRowsArray,
        placementMaxAttempts: 1,
        placementPollDelayMs: 0,
      }),
      {code: SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY},
    );
  });

  it('prevents silent RF shrinkage when cluster nodes are transiently not ready or missing from nodes table', async () => {
    // 3 cluster nodes in `nodes`, but node-3 is transiently connecting (only 2 ready nodes/cells)
    const degradedFixture = createScenarioBDeploymentMockFixture({
      readyNodes: ['node-1', 'node-2'],
      nodeRows: [
        {node_id: 'node-1', status: 'active', connection_state: 'ready'},
        {node_id: 'node-2', status: 'active', connection_state: 'ready'},
        {node_id: 'node-3', status: 'active', connection_state: 'connecting'},
      ],
    });
    const deployedA = await deployLagrangeScenarioBServices({
      compiled: compiledService,
      executeSql: degradedFixture.executeSql,
      extractRowsArray,
    });
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployedA.deployedBindings,
        executeSql: degradedFixture.executeSql,
        extractRowsArray,
        placementMaxAttempts: 1,
        placementPollDelayMs: 0,
      }),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY);
        assert.equal(err.detail.expectedReplicaCount, 3);
        assert.deepEqual(err.detail.unreadyNodeIds, ['node-3']);
        assert.equal(err.detail.deficientBindings.length, 5);
        return true;
      },
    );

    // 2 ready rows in `nodes`, but caller specifies expectedClusterNodeCount: 3 -> fails closed
    const missingNodeFixture = createScenarioBDeploymentMockFixture({
      readyNodes: ['node-1', 'node-2'],
    });
    const deployedB = await deployLagrangeScenarioBServices({
      compiled: compiledService,
      executeSql: missingNodeFixture.executeSql,
      extractRowsArray,
    });
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployedB.deployedBindings,
        executeSql: missingNodeFixture.executeSql,
        expectedClusterNodeCount: 3,
        extractRowsArray,
        placementMaxAttempts: 1,
        placementPollDelayMs: 0,
      }),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY);
        assert.equal(err.detail.expectedReplicaCount, 3);
        assert.equal(err.detail.readyNodeIds.length, 2);
        return true;
      },
    );
  });

  it('validates all 4 service_bindings columns and wraps raw ingress errors into typed Scenario B codes with cause', async () => {
    const fixture = createScenarioBDeploymentMockFixture();
    const deployed = await deployLagrangeScenarioBServices({
      compiled: compiledService,
      executeSql: fixture.executeSql,
      extractRowsArray,
    });
    const targetBinding = deployed.deployedBindings[0];

    // Missing NOT NULL column (source_kind) in service_bindings fails closed
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed.deployedBindings,
        executeSql: async (sql, params) => {
          if (stringIncludes(sql, 'FROM service_bindings')) {
            return {
              rows: arrayMap(fixture.bindingRows, (r) => (
                r.binding_version_id === targetBinding.bindingVersionId ?
                  {...r, source_kind: ''} : r
              )),
            };
          }
          return fixture.executeSql(sql, params);
        },
        extractRowsArray,
        placementMaxAttempts: 1,
        placementPollDelayMs: 0,
      }),
      {code: SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY},
    );

    // Mismatched binding_id and source_kind in service_bindings fails closed with explicit reasons
    const wrongSourceKind = targetBinding.sourceKind === 'call' ? 'request' : 'call';
    await assert.rejects(
      () => awaitScenarioBBindingPlacement({
        deployedBindings: deployed.deployedBindings,
        executeSql: async (sql, params) => {
          if (stringIncludes(sql, 'FROM service_bindings')) {
            return {
              rows: arrayMap(fixture.bindingRows, (r) => (
                r.binding_version_id === targetBinding.bindingVersionId ?
                  {...r, binding_id: 'binding-wrong', source_kind: wrongSourceKind} : r
              )),
            };
          }
          return fixture.executeSql(sql, params);
        },
        extractRowsArray,
        placementMaxAttempts: 1,
        placementPollDelayMs: 0,
      }),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY);
        const def = err.detail.deficientBindings[0];
        assert.equal(arrayIncludes(def.reasons, 'binding_id_mismatch'), true);
        assert.equal(arrayIncludes(def.reasons, 'binding_source_kind_mismatch'), true);
        return true;
      },
    );

    // Raw CALL BINDING error wraps into typed CALL_BINDING_INGRESS_FAILED with cause & phase
    const rawCallErr = Object.assign(new Error('binding missing'), {code: 'CALL_BINDING_NOT_FOUND'});
    await assert.rejects(
      () => verifyScenarioBHttpAndCallIngress({
        executeSql: async (sql, params) => {
          if (stringStartsWith(sql, 'CALL BINDING')) throw rawCallErr;
          return fixture.executeSql(sql, params);
        },
        extractRowsArray,
        healthMaxAttempts: 1,
        healthPollDelayMs: 0,
        httpClients: fixture.createHttpClients(1),
        ingressMaxAttempts: 1,
        ingressPollDelayMs: 0,
      }),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.CALL_BINDING_INGRESS_FAILED);
        assert.equal(err.phase, SCENARIO_B_SERVICE_DEPLOY_PHASE.INGRESS_VERIFIED);
        assert.equal(err.cause, rawCallErr);
        return true;
      },
    );

    // Raw postJson transport error wraps into typed HTTP_DECISION_INGRESS_FAILED with cause & phase
    const rawPostErr = Object.assign(new Error('connect ECONNREFUSED'), {code: 'ECONNREFUSED'});
    await assert.rejects(
      () => verifyScenarioBHttpAndCallIngress({
        executeSql: fixture.executeSql,
        extractRowsArray,
        healthMaxAttempts: 1,
        healthPollDelayMs: 0,
        httpClients: fixture.createHttpClients(1, {
          postJson: async () => {
            throw rawPostErr;
          },
        }),
        ingressMaxAttempts: 1,
        ingressPollDelayMs: 0,
      }),
      (err) => {
        assert.equal(err.code, SCENARIO_B_DEPLOY_ERROR_CODE.HTTP_DECISION_INGRESS_FAILED);
        assert.equal(err.phase, SCENARIO_B_SERVICE_DEPLOY_PHASE.INGRESS_VERIFIED);
        assert.equal(err.cause, rawPostErr);
        return true;
      },
    );
  });
});
