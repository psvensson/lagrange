import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';
import {deflateRawSync} from 'node:zlib';

import Database from 'better-sqlite3';

import {
  deriveRequestServiceDefinitionId,
} from '../../../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {
  BENCHMARK_OPERATION_FAMILY,
  BENCHMARK_PROFILE_CLASS,
  BENCHMARK_WORKLOAD_PROFILE,
  resolveBenchmarkDispatch,
} from '../benchmark-workload-dispatch.js';
import {
  COMPARATIVE_PROFILES_BY_ID,
  COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE,
  buildComparativeCampaignManifest,
  researchProfileWithFormationWait,
  researchProfileWithSession,
} from '../comparative-benchmark-campaign-manifest.js';
import {runComparativeCampaign} from '../comparative-benchmark-campaign-runner.js';
import {buildFixtureRun, sealFixtureRun} from '../comparative-benchmark-fixtures.js';
import {validateBenchmarkAccounting} from '../benchmark-operation-outcome.js';
import {createWorkloadRunExecutor} from '../comparative-benchmark-workload-call-site.js';
import {summarizeResearchSession} from '../raw-observation-metrics.js';
import {
  CLOSURE_STATUS,
  computeRunObservationsDigest,
  validateCampaignHeader,
  validateRunRecord,
} from '../raw-observation-record.js';
import {SUBSTRATE_KIND} from '../raw-observation-research-fields.js';
import {
  arrayEvery,
  arrayFilter,
  arrayMap,
  stringIncludes,
  stringReplace,
  stringStartsWith,
  stringTrim,
} from '../real-product-captured-intrinsics.js';
import {measureRoundTripMatrix} from '../real-product-network-impairment.js';
import {SCENARIO_B_TARGET_ID, getScenarioBConfiguration} from '../scenario-b-configuration-registry.js';
import {
  createStreamingScenarioBV3Dataset,
  generateScenarioBRiskDataset,
} from '../scenario-b-risk-dataset.js';
import {
  evaluateScenarioBRequestOracle,
  populateScenarioBSqlTables,
  populateScenarioBSqlTablesStreaming,
  readObservedDatasetSnapshot,
  verifyObservedDatasetSnapshotStreaming,
} from '../scenario-b-risk-oracle.js';
import {
  SCENARIO_B_SETUP_PHASE,
  SCENARIO_B_SETUP_PHASE_STATUS,
  executeScenarioBRun,
} from '../scenario-b-run.js';
import {createScenarioBTargetAdapter} from '../scenario-b-workload-adapters.js';
import {
  SCENARIO_B_DEPLOY_ERROR_CODE,
  SCENARIO_B_RISK_CALL_BINDINGS,
  SCENARIO_B_RISK_SERVICE_NAMES,
  insertBatchedScenarioBRows,
} from '../../../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';
import {verifyScenarioBHttpAndCallIngress} from
  '../../../../examples/scenario-b-risk-decision/scenario-b-service-ingress.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..',
);
const CLI_PATH = path.join(REPO_ROOT, 'docs', 'benchmarks', 'cloud', 'run-comparative-benchmarks.mjs');
const SCENARIO_B_RESEARCH_WORKLOAD_ID =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_B_RESEARCH].id;

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

function stageNameOfBinding(name) {
  if (/related-account-risk/u.test(name)) return 'related-account';
  if (/account-risk/u.test(name)) return 'account';
  if (/merchant-risk/u.test(name)) return 'merchant';
  return 'device';
}

function entityIdOfArgs(args) {
  return args.accountId ?? args.merchantId ?? args.deviceId ?? args.relatedAccountId;
}

describe('scenario-b-research warm-cluster worker-sweep profile', () => {
  it('registers scenario-b-research with FAMILY.SCENARIO_B_RESEARCH and fan-out defaults', () => {
    assert.equal(
      COMPARATIVE_PROFILES_BY_ID['scenario-b-research'],
      COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE,
    );
    assert.equal(COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE.scenario, 'scenarioB');
    assert.equal(COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE.kind, 'research');
    assert.equal(COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE.comparable, false);
    assert.equal(
      COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE.profileClass,
      BENCHMARK_PROFILE_CLASS.RESEARCH,
    );
    assert.equal(COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE.subkind, 'fan-out');
    assert.equal(COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE.workloadSubkind, 'research');
    assert.equal(
      COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE.workloadProfileId,
      SCENARIO_B_RESEARCH_WORKLOAD_ID,
    );
    assert.equal(COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE.workload.targetGraphShape, 'fan-out');

    const dispatch = resolveBenchmarkDispatch({
      targetId: 'lagrange',
      system: 'lagrange',
      scenario: COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE.scenario,
      subkind: COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE.workloadSubkind,
    });
    assert.equal(dispatch.family, BENCHMARK_OPERATION_FAMILY.SCENARIO_B_RESEARCH);
    assert.equal(dispatch.profile.id, SCENARIO_B_RESEARCH_WORKLOAD_ID);
    assert.equal(dispatch.profile.profileClass, BENCHMARK_PROFILE_CLASS.RESEARCH);
    assert.equal(dispatch.profile.ownsWorkload, false);
  });

  it('supports researchProfileWithFormationWait and researchProfileWithSession preserving Scenario B profile', () => {
    const waited = researchProfileWithFormationWait(COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE, 420);
    assert.equal(waited.scenario, 'scenarioB');
    assert.equal(waited.formationWaitSeconds, 420);
    assert.equal(waited.workload.targetGraphShape, 'fan-out');

    const swept = researchProfileWithSession(waited, {
      trials: 3,
      offeredRatePerSec: 40,
      workers: 8,
      measuredOperations: 64,
      warmupOperationsPerWorker: 2,
    });
    assert.equal(swept.scenario, 'scenarioB');
    assert.equal(swept.formationWaitSeconds, 420);
    assert.equal(swept.offeredRatePerSec, 40);
    assert.equal(swept.workload.workers, 8);
    assert.equal(swept.workload.measurementOperationsPerWorker, 8);
    assert.equal(swept.workload.warmupOperationsPerWorker, 2);
    assert.equal(swept.workload.targetGraphShape, 'fan-out');

    const manifest = buildComparativeCampaignManifest({
      campaignId: 'bench-scenb-research-unit',
      profile: swept,
      targets: ['lagrange'],
    });
    assert.equal(manifest.comparable, false);
    assert.equal(manifest.plan.profileClass, BENCHMARK_PROFILE_CLASS.RESEARCH);
    assert.equal(manifest.plan.workloadProfileId, SCENARIO_B_RESEARCH_WORKLOAD_ID);
    assert.equal(manifest.plan.formationWaitSeconds, 420);
    assert.equal(manifest.plan.workload.targetGraphShape, 'fan-out');
    assert.equal(manifest.plan.workload.workers, 8);
    assert.equal(manifest.plan.workload.measurementOperationsPerWorker, 8);
    assert.equal(manifest.plan.workload.warmupOperationsPerWorker, 2);
    assert.equal(manifest.runs.length, 3);
    assert.deepEqual(
      arrayMap(manifest.runs, (r) => [
        r.scenario, r.subkind, r.workloadSubkind,
        r.trialIndex, r.freshDeployment, r.deploymentGroup,
      ]),
      [
        ['scenarioB', 'fan-out', 'research', 1, true, 'bench-scenb-research-unit-lagrange-g001'],
        ['scenarioB', 'fan-out', 'research', 2, false, 'bench-scenb-research-unit-lagrange-g001'],
        ['scenarioB', 'fan-out', 'research', 3, false, 'bench-scenb-research-unit-lagrange-g001'],
      ],
    );
  });

  it('generates CLI dry-run manifests for --profile scenario-b-research across workers 1, 2, 4, 8', () => {
    for (const workers of [1, 2, 4, 8]) {
      const measuredOperations = workers * 8;
      const res = runCli([
        '--execution-target', 'gcp',
        '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
        '--profile', 'scenario-b-research',
        '--workers', String(workers),
        '--offered-rate-per-sec', '25',
        '--trials', '3',
        '--measured-operations', String(measuredOperations),
        '--warmup-operations-per-worker', '2',
        '--formation-wait-seconds', '480',
        '--campaign-id', `bench-scenb-w${workers}`,
        '--lagrange-image', 'lagrange:0.0.0',
        '--dry-run',
      ]);
      assert.equal(res.status, 0, `workers=${workers} stderr=${res.stderr}`);
      const plan = JSON.parse(res.stdout);
      assert.equal(plan.admission.status, 'not-admissible');
      assert.equal(plan.storageRoot, null);
      assert.equal(plan.formationWaitSeconds, 480);
      assert.equal(
        plan.rawObservationsPath,
        `test-output/research-sessions/bench-scenb-w${workers}/raw-observations.ndjson`,
      );
      assert.deepEqual(plan.manifest.targets, ['lagrange']);
      assert.equal(plan.manifest.comparable, false);
      assert.equal(plan.manifest.plan.profileClass, BENCHMARK_PROFILE_CLASS.RESEARCH);
      assert.equal(plan.manifest.plan.workloadProfileId, SCENARIO_B_RESEARCH_WORKLOAD_ID);
      assert.equal(plan.manifest.plan.workload.workers, workers);
      assert.equal(plan.manifest.plan.workload.measurementOperationsPerWorker, 8);
      assert.equal(plan.manifest.plan.workload.warmupOperationsPerWorker, 2);
      assert.equal(plan.manifest.plan.workload.targetGraphShape, 'fan-out');
      assert.equal(plan.manifest.runs.length, 3);
      assert.equal(plan.manifest.runs[0].freshDeployment, true);
      assert.equal(plan.manifest.runs[1].freshDeployment, false);
      assert.equal(plan.manifest.runs[2].freshDeployment, false);
      assert.ok(arrayEvery(plan.manifest.runs, (r) =>
        r.scenario === 'scenarioB' &&
        r.subkind === 'fan-out' &&
        r.workloadSubkind === 'research' &&
        r.offeredRatePerSec === 25));
    }
  });

  it('supports --substrate lab-single-host on --profile scenario-b-research dry-run and refuses invalid combos', () => {
    const missingSingleHost = runCli([
      '--execution-target', 'lab',
      '--profile', 'scenario-b-research',
      '--substrate', SUBSTRATE_KIND.SINGLE_HOST,
      '--dry-run',
      '--from-recorded-facts',
    ]);
    assert.notEqual(missingSingleHost.status, 0);
    assert.match(missingSingleHost.stderr, /--single-host <name> goes with --substrate lab-single-host/u);

    const multiTarget = runCli([
      '--execution-target', 'gcp',
      '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
      '--profile', 'scenario-b-research',
      '--targets', 'lagrange,tidb-tikv',
      '--dry-run',
    ]);
    assert.notEqual(multiTarget.status, 0);
    assert.match(multiTarget.stderr, /--profile scenario-b-research measures one product: --targets lagrange/u);

    for (const nonResearch of ['smoke', 'scenario-b-smoke', 'scenario-b-capacity']) {
      const bad = runCli([
        '--execution-target', 'gcp',
        '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
        '--profile', nonResearch,
        '--workers', '4',
        '--trials', '2',
        '--dry-run',
      ]);
      assert.notEqual(bad.status, 0);
      assert.match(bad.stderr, /only for --profile research/u);
    }

    const missingStorageA = runCli([
      '--execution-target', 'gcp',
      '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
      '--profile', 'research',
      '--dry-run',
    ]);
    assert.notEqual(missingStorageA.status, 0);
    assert.match(missingStorageA.stderr, /--profile research needs --storage-root/u);
  });

  it('runs a 2-trial warm-cluster Scenario B research session once-deployed without Scenario A semantic gate', async () => {
    const campaignId = 'bench-scenb-warm-e2e';
    const profile = researchProfileWithSession(COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE, {
      trials: 2,
      offeredRatePerSec: 20,
      workers: 2,
      measuredOperations: 4,
      warmupOperationsPerWorker: 1,
    });
    const manifest = buildComparativeCampaignManifest({
      campaignId,
      profile,
      targets: ['lagrange'],
    });
    const sample = buildFixtureRun({
      campaignId,
      targetId: 'lagrange',
      scenario: 'scenarioB',
      subkind: 'fan-out',
      profileClass: 'research',
      workloadProfileId: SCENARIO_B_RESEARCH_WORKLOAD_ID,
      offeredRatePerSec: 20,
      repetition: 1,
      latencyMs: 30,
    });

    const recordOwner = {
      computeRunObservationsDigest,
      validateCampaignHeader,
      validateRunRecord,
    };
    const appended = [];
    let deployCount = 0;
    let teardownCount = 0;
    let semanticGateCalls = 0;
    let nowMs = 1700000000000;
    const now = () => {
      nowMs += 1000;
      return nowMs;
    };

    const deployment = {
      targetId: 'lagrange',
      runClass: 'publishable',
      topology: '3-node',
      hosts: sample.deployment.hosts.slice(0, 3),
      roles: arrayMap(sample.deployment.roles, (role) => ({...role, address: role.host})),
      storage: sample.deployment.storage,
      readiness: sample.deployment.readiness,
      placement: {partitions: 9},
      endpoint: sample.deployment.endpoint,
      access: {
        connection: {
          endpoint: sample.deployment.endpoint,
          httpEndpoints: [{host: sample.deployment.endpoint.host, port: 8080}],
          credentials: {user: 'bench', password: 'bench'},
        },
      },
      identity: {products: structuredClone(sample.identity.products)},
      operations: {observeRoles: async () => [{leader: sample.deployment.endpoint.host}]},
    };

    const requestsSeen = [];
    const executeWorkloadRun = createWorkloadRunExecutor({
      clientHost: sample.deployment.hosts[sample.deployment.hosts.length - 1].ip,
      runWorkload: async (request) => {
        requestsSeen.push(request);
        const dispatch = resolveBenchmarkDispatch({
          targetId: request.targetId,
          system: request.system,
          scenario: request.scenario,
          subkind: request.subkind,
        });
        assert.equal(dispatch.family, BENCHMARK_OPERATION_FAMILY.SCENARIO_B_RESEARCH);
        assert.equal(dispatch.profile.id, SCENARIO_B_RESEARCH_WORKLOAD_ID);
        assert.equal(dispatch.profile.profileClass, BENCHMARK_PROFILE_CLASS.RESEARCH);
        assert.equal(request.plan.workload.targetGraphShape, 'fan-out');
        assert.equal(request.plan.workload.workers, 2);
        const trialFixture = buildFixtureRun({
          campaignId,
          targetId: 'lagrange',
          scenario: 'scenarioB',
          subkind: 'fan-out',
          profileClass: 'research',
          workloadProfileId: SCENARIO_B_RESEARCH_WORKLOAD_ID,
          offeredRatePerSec: request.plan.offeredRatePerSec,
          repetition: request.plan.repetition,
          latencyMs: 30,
        });
        sealFixtureRun(trialFixture);
        trialFixture.observations.accounting = JSON.parse(
          JSON.stringify(validateBenchmarkAccounting(trialFixture.observations.requests)),
        );
        return {
          adapterId: 'scenario-b-lagrange-colocated',
          dispatch: {status: 'executed'},
          identity: {harness: sample.identity.harness},
          loadGenerator: {
            nodeVersion: sample.deployment.loadGenerator.nodeVersion ?? process.version,
            nativeClients: sample.deployment.loadGenerator.driverVersions ?? {},
            checkout: sample.deployment.loadGenerator.checkout ?? {
              gitCommit: sample.identity.harness.gitCommit,
              dirty: false,
            },
            hostname: sample.deployment.loadGenerator.reportedHostname ?? 'lg-1',
          },
          cleanup: {closed: true},
          plan: {
            ...trialFixture.plan,
            workloadProfileId: dispatch.profile.id,
            profileClass: dispatch.profile.profileClass,
            datasetDigest: manifest.plan.datasetDigest,
            workloadPlanDigest: manifest.plan.workloadPlanDigest,
            measurementPlanDigest: manifest.plan.measurementPlanDigest,
            offeredRatePerSec: request.plan.offeredRatePerSec,
            repetition: request.plan.repetition,
            orderIndex: request.plan.orderIndex,
            workload: request.plan.workload,
          },
          deployment: {
            endpoint: deployment.endpoint,
            dataset: {
              ...trialFixture.deployment.dataset,
              resetMethod: 'created-and-loaded',
              verification: {
                ...trialFixture.deployment.dataset.verification,
                status: 'verified',
              },
            },
          },
          observations: trialFixture.observations,
          correctness: {
            semanticGate: null,
            finalState: trialFixture.correctness.finalState,
          },
        };
      },
      evidenceDirOf: (run) => `test-output/bench/test/${run.runId}/evidence`,
      describeLoadGenerator: () => ({
        host: sample.deployment.hosts[sample.deployment.hosts.length - 1].ip,
        hostname: 'lg-1',
        bootId: 'boot-lg',
      }),
    });

    const summary = await runComparativeCampaign({
      manifest,
      header: {
        executionTarget: 'lab',
        physicalHosts: sample.deployment.hosts,
        harness: sample.identity.harness,
      },
      deps: {
        recordOwner,
        now,
        deadlineAt: nowMs + 600000,
        deployRun: async () => {
          deployCount += 1;
          return deployment;
        },
        runSemanticGate: async () => {
          semanticGateCalls += 1;
          throw new Error('Scenario A semantic gate must never run for scenarioB');
        },
        executeWorkloadRun,
        inspectProducts: async () => structuredClone(deployment.identity.products),
        observeProductQuiescence: async () => ({status: 'quiescent', activeCount: 0}),
        teardownRun: async () => {
          teardownCount += 1;
          return {complete: true, removed: ['cid-node-1'], unclosed: []};
        },
        appendRecords: (records) => appended.push(...records),
      },
    });

    assert.equal(summary.exitCode, 0, JSON.stringify(summary));
    assert.equal(deployCount, 1, 'warm-cluster group deploys once across 2 trials');
    assert.equal(teardownCount, 1, 'warm-cluster group tears down once after final trial');
    assert.equal(semanticGateCalls, 0, 'Scenario B skips Scenario A semantic gate');
    assert.equal(requestsSeen.length, 2);
    assert.equal(requestsSeen[0].plan.repetition, 1);
    assert.equal(requestsSeen[1].plan.repetition, 2);
    const runRecords = arrayFilter(appended, (entry) => entry.recordType === 'run');
    assert.equal(runRecords.length, 2);
    assert.equal(runRecords[0].deployment.closure.status, CLOSURE_STATUS.KEPT);
    assert.equal(runRecords[1].deployment.closure.status, CLOSURE_STATUS.COMPLETE);

    const stopped = await executeScenarioBRun({
      dispatch: resolveBenchmarkDispatch({
        targetId: 'lagrange', system: 'lagrange', scenario: 'scenarioB', subkind: 'research',
      }),
      setupFailure: {
        failureClass: 'setup_error',
        code: 'deployment_failed',
        message: 'synthetic check',
      },
      plan: {
        offeredRatePerSec: 10,
        repetition: 2,
        orderIndex: 1,
        workload: manifest.plan.workload,
      },
      evidenceDir: 'test-output/bench/synthetic',
    });
    assert.equal(stopped.plan.profileClass, BENCHMARK_PROFILE_CLASS.RESEARCH);
    assert.equal(stopped.plan.workloadProfileId, SCENARIO_B_RESEARCH_WORKLOAD_ID);
    assert.equal(stopped.plan.workload.targetGraphShape, 'fan-out');
    assert.equal(stopped.plan.repetition, 2);

    // Verify warm-trial ingress probe scopes idempotency-key cleanly when trialIdempotencyPrefix is set
    const callKeys = [];
    const probeKeys = [];
    const mockSql = async (sql, params = []) => {
      if (/CALL BINDING/iu.test(sql)) {
        const req = JSON.parse(params[0]);
        callKeys.push(req.idempotency_key);
        return {
          rows: [{
            name: req.name,
            result: JSON.stringify({
              stageName: stageNameOfBinding(req.name),
              entityId: entityIdOfArgs(req.arguments || {}),
              scoreBps: 100,
              rowsScanned: 1,
              stageDigest: 'a'.repeat(64),
            }),
          }],
        };
      }
      if (/FROM accounts/iu.test(sql)) {
        return {rows: [{account_id: 'acc-001', related_account_id: 'rel-001'}]};
      }
      if (/FROM merchants/iu.test(sql)) return {rows: [{merchant_id: 'mer-001'}]};
      if (/FROM devices/iu.test(sql)) return {rows: [{device_id: 'dev-001'}]};
      return {rows: []};
    };
    const mockHttp = {
      getJson: async () => ({statusCode: 200, json: {ok: true}}),
      postJson: async (_path, body, headers) => {
        probeKeys.push(headers['idempotency-key']);
        return {
          statusCode: 200,
          json: {
            requestId: body.requestId,
            actualGraphShape: 'fan-out',
            decision: 'APPROVE',
            totalScoreBps: 500,
            decisionBytes: 256,
            stageDigests: {account: 'a'.repeat(64)},
            oracleDigest: 'b'.repeat(64),
          },
        };
      },
    };
    const ingressOpts = {
      executeSql: mockSql,
      extractRowsArray: (r) => r.rows,
      httpClients: [mockHttp],
      workloadVersion: 'v1-shallow',
      callIngressSlots: 1,
      healthMaxAttempts: 1,
      healthPollDelayMs: 1,
      ingressMaxAttempts: 1,
      ingressPollDelayMs: 1,
    };
    await verifyScenarioBHttpAndCallIngress({...ingressOpts, trialIdempotencyPrefix: ''});
    await verifyScenarioBHttpAndCallIngress({...ingressOpts, trialIdempotencyPrefix: 'trial-r2-'});
    assert.deepEqual(probeKeys, ['ingress-http-0-a1', 'trial-r2-ingress-http-0-a1']);
    assert.ok(arrayEvery(callKeys.slice(0, 4), (k) => stringStartsWith(k, 'ingress-')));
    assert.ok(arrayEvery(callKeys.slice(4, 8), (k) => stringStartsWith(k, 'trial-r2-ingress-')));
  });
});

function buildSyntheticCompiledArtifact() {
  const componentBytes = Buffer.from('synthetic-scenario-b-wasm-bytes-v1');
  const artifactDigest = `sha256:${createHash('sha256').update(componentBytes).digest('hex')}`;
  const packages = {};
  for (const serviceName of SCENARIO_B_RISK_SERVICE_NAMES) {
    const stageKey = serviceName === 'related-account-risk' ?
      'related-account' : stringReplace(serviceName, '-risk', '');
    const callBindingName = SCENARIO_B_RISK_CALL_BINDINGS[stageKey];
    const bindings = [
      {
        name: callBindingName,
        schema_version: 2,
        source: {kind: 'call'},
        target: {service_name: serviceName, export_name: 'call'},
        budgets: {},
      },
    ];
    if (serviceName === 'account-risk') {
      bindings.push({
        name: 'account-risk--request--risk-decision',
        schema_version: 2,
        source: {kind: 'request'},
        target: {service_name: serviceName, export_name: 'request'},
        budgets: {},
      });
    }
    packages[serviceName] = {
      artifactDigest,
      serviceName,
      records: {
        manifest: {
          schema_version: 2,
          name: serviceName,
          version: '1.0.0',
          artifact: {digest: artifactDigest, media_type: 'application/wasm'},
        },
        bindings,
        accessPolicies: [],
      },
    };
  }
  return {
    artifactDigest,
    componentBytes,
    packages,
    serviceNames: SCENARIO_B_RISK_SERVICE_NAMES,
  };
}

function initRetainedSqliteClusterDb(db) {
  db.exec(
    'CREATE TABLE nodes (node_id TEXT PRIMARY KEY, status TEXT, connection_state TEXT);' +
    'CREATE TABLE service_packages (package_id TEXT PRIMARY KEY, package_name TEXT, ' +
      'artifact_digest TEXT);' +
    'CREATE TABLE service_bindings (binding_id TEXT PRIMARY KEY, binding_name TEXT, ' +
      'binding_version_id TEXT, source_kind TEXT, service_name TEXT);' +
    'CREATE TABLE service_definitions (service_id TEXT PRIMARY KEY, binding_version_id TEXT, ' +
      'status TEXT);' +
    'CREATE TABLE services (service_id TEXT PRIMARY KEY, node_id TEXT, status TEXT, ' +
      'service_type TEXT);' +
    'CREATE TABLE installed_services (service_name TEXT PRIMARY KEY, package_id TEXT, ' +
      'desired_state TEXT, rollout_state TEXT, readiness_state TEXT, latest_failure_id TEXT);',
  );
  const insNode = db.prepare(
    'INSERT INTO nodes (node_id, status, connection_state) VALUES (?, ?, ?)',
  );
  for (const nodeId of ['node-1', 'node-2', 'node-3']) insNode.run(nodeId, 'active', 'ready');
}

function encodeFanOutTraceHeader(body) {
  const now = 10000;
  const trace = {
    maxConcurrentObserved: 3,
    fanOutGroups: [{maxConcurrentInFlight: 3, overlappingExecutionProven: true}],
    branchTraces: [
      {
        targetBindingName: 'account-risk--call--evaluate-account',
        entityId: body.accountId, slotIndex: 0,
        startedAtMs: now, runningAtMs: now, endedAtMs: now + 2, terminalState: 'completed',
      },
      {
        targetBindingName: 'merchant-risk--call--evaluate-merchant',
        entityId: body.merchantId, slotIndex: 0,
        startedAtMs: now + 3, runningAtMs: now + 3, endedAtMs: now + 9, terminalState: 'completed',
      },
      {
        targetBindingName: 'device-risk--call--evaluate-device',
        entityId: body.deviceId, slotIndex: 1,
        startedAtMs: now + 4, runningAtMs: now + 4, endedAtMs: now + 10, terminalState: 'completed',
      },
      {
        targetBindingName: 'related-account-risk--call--evaluate-related-account',
        entityId: body.relatedAccountId, slotIndex: 2,
        startedAtMs: now + 5, runningAtMs: now + 5, endedAtMs: now + 11, terminalState: 'completed',
      },
    ],
  };
  return `z1:${deflateRawSync(Buffer.from(JSON.stringify(trace), 'utf8')).toString('base64')}`;
}

function createRetainedClusterDouble(dataset) {
  const db = new Database(':memory:');
  initRetainedSqliteClusterDb(db);
  const sqlLog = [];
  const httpIdempotencyKeys = [];
  const callBindingKeys = [];
  const bindSql = (sql, params) => {
    const outParams = [];
    const rewritten = stringReplace(String(sql), /\$(\d+)/gu, (_m, n) => {
      outParams.push(params[Number(n) - 1]);
      return '?';
    });
    return {rewritten, outParams: outParams.length > 0 ? outParams : params};
  };
  const handlePublishSql = (params) => {
    const p = JSON.parse(params[0]);
    return {
      rows: [{
        action: p.action, artifact_digest: p.artifact_digest, payload_digest: p.payload_digest,
        chunk_number: p.chunk_number, chunk_count: p.chunk_count ?? 1,
        total_size: p.total_size ?? 0, media_type: p.media_type ?? 'application/wasm',
        state: p.action === 'seal' ? 'SEALED' : 'UPLOADING',
      }],
    };
  };
  const handleLifecycleSql = (trimmed, params) => {
    if (/^PUBLISH\s+SERVICE\b/iu.test(trimmed)) return handlePublishSql(params);
    if (/^INSTALL\s+SERVICE\b/iu.test(trimmed)) {
      const p = JSON.parse(params[0]);
      const name = p.manifest.name;
      const pkgId = `service-package-${createHash('sha256').update(name).digest('hex')}`;
      db.prepare('INSERT OR REPLACE INTO service_packages VALUES (?, ?, ?)')
        .run(pkgId, name, p.manifest.artifact.digest);
      db.prepare('INSERT OR REPLACE INTO installed_services VALUES (?, ?, ?, ?, ?, NULL)')
        .run(name, pkgId, 'active', 'converged', 'ready');
      return {rows: [{package_id: pkgId}]};
    }
    if (/^CREATE\s+BINDING\b/iu.test(trimmed)) {
      const p = JSON.parse(params[0]);
      const bId = `b-${p.name}`;
      const bvId = `bv-${p.name}`;
      const svcId = deriveRequestServiceDefinitionId(bvId);
      db.prepare('INSERT OR REPLACE INTO service_bindings VALUES (?, ?, ?, ?, ?)')
        .run(bId, p.name, bvId, p.source.kind, p.target.service_name);
      db.prepare('INSERT OR REPLACE INTO service_definitions VALUES (?, ?, ?)')
        .run(svcId, bvId, 'active');
      for (let i = 1; i <= 3; i += 1) {
        db.prepare('INSERT OR REPLACE INTO services VALUES (?, ?, ?, ?)')
          .run(`${svcId}-r${i}`, `node-${i}`, 'active', 'runtime_service');
      }
      return {
        rows: [{binding_id: bId, binding_name: p.name, binding_version_id: bvId,
          source_kind: p.source.kind}],
      };
    }
    if (/^CONFIGURE\s+SERVICE\b/iu.test(trimmed)) return {rows: [{configured: true}]};
    if (/^SHOW\s+SERVICES\b/iu.test(trimmed)) {
      return {rows: db.prepare('SELECT * FROM installed_services ORDER BY service_name').all()};
    }
    if (/^CALL\s+BINDING\b/iu.test(trimmed)) {
      const p = JSON.parse(params[0]);
      callBindingKeys.push(p.idempotency_key);
      return {
        rows: [{
          name: p.name,
          result: JSON.stringify({
            stageName: stageNameOfBinding(p.name),
            entityId: entityIdOfArgs(p.arguments || {}),
            scoreBps: 100, rowsScanned: 1, stageDigest: 'a'.repeat(64),
          }),
        }],
      };
    }
    return null;
  };
  const createPgClient = () => ({
    async connect() {},
    async end() {},
    async query(sql, params = []) {
      const trimmed = stringTrim(String(sql));
      sqlLog.push(trimmed);
      const special = handleLifecycleSql(trimmed, params);
      if (special) return special;
      if (/^TRUNCATE\s+TABLE\s+([A-Za-z0-9_]+)/iu.test(trimmed)) {
        const tbl = /^TRUNCATE\s+TABLE\s+([A-Za-z0-9_]+)/iu.exec(trimmed)[1];
        db.prepare(`DELETE FROM ${tbl}`).run();
        return {rows: []};
      }
      const {rewritten, outParams} = bindSql(trimmed, params);
      const stmt = db.prepare(rewritten);
      if (stmt.reader) return {rows: stmt.all(...outParams)};
      stmt.run(...outParams);
      return {rows: []};
    },
  });
  const createHttpServiceClient = () => {
    const requestJson = async (method, _pathText, body = null, headers = {}) => {
      if (method === 'GET') {
        return {statusCode: 200, headers: {}, json: {ok: true, service: 'account-risk'}};
      }
      httpIdempotencyKeys.push(headers['idempotency-key']);
      const expected = evaluateScenarioBRequestOracle(dataset, body);
      return {
        statusCode: 200,
        headers: {'x-lagrange-runtime-execution-trace': encodeFanOutTraceHeader(body)},
        json: {...expected},
      };
    };
    return {
      async connect() {},
      async end() {},
      destroy() {},
      requestJson,
      getJson: (pathText, headers) => requestJson('GET', pathText, null, headers),
      postJson: (pathText, body, headers) => requestJson('POST', pathText, body, headers),
    };
  };
  return {
    db, sqlLog, httpIdempotencyKeys, callBindingKeys,
    createPgClient, createHttpServiceClient,
    clearLogs() {
      sqlLog.length = 0;
      httpIdempotencyKeys.length = 0;
      callBindingKeys.length = 0;
    },
  };
}

function buildScenarioBCampaignMockRecord(opts) {
  const {request, manifest, sample, deployment, serviceManifest} = opts;
  const trialFixture = buildFixtureRun({
    campaignId: manifest.campaignId,
    targetId: 'lagrange',
    scenario: 'scenarioB',
    subkind: 'fan-out',
    profileClass: 'research',
    workloadProfileId: SCENARIO_B_RESEARCH_WORKLOAD_ID,
    offeredRatePerSec: request.plan.offeredRatePerSec,
    repetition: request.plan.repetition,
    latencyMs: 25,
  });
  sealFixtureRun(trialFixture);
  trialFixture.observations.accounting = JSON.parse(
    JSON.stringify(validateBenchmarkAccounting(trialFixture.observations.requests)),
  );
  const isRetained = request.retainedDeployment?.enabled === true;
  const resetMethod = isRetained ? 'verified-retained-dataset' : 'created-and-loaded';
  const setupPhases = {
    failingPhase: null,
    phases: [
      {
        phase: SCENARIO_B_SETUP_PHASE.DATASET_LOADED_AND_VERIFIED,
        status: SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED,
        elapsedMs: isRetained ? 12 : 420,
        detail: isRetained ? {reusedRetainedDataset: true} : {datasetLoad: {status: 'completed'}},
      },
      {
        phase: SCENARIO_B_SETUP_PHASE.SERVICE_DEFINITIONS_DEPLOYED,
        status: SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED,
        elapsedMs: isRetained ? 5 : 800,
        detail: isRetained ?
          {...serviceManifest, reusedRetainedServices: true} : serviceManifest,
      },
    ],
    byName: {
      dataset_loaded_and_verified: {
        phase: SCENARIO_B_SETUP_PHASE.DATASET_LOADED_AND_VERIFIED,
        status: SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED,
        elapsedMs: isRetained ? 12 : 420,
        detail: isRetained ? {reusedRetainedDataset: true} : {datasetLoad: {status: 'completed'}},
      },
      service_definitions_deployed: {
        phase: SCENARIO_B_SETUP_PHASE.SERVICE_DEFINITIONS_DEPLOYED,
        status: SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED,
        elapsedMs: isRetained ? 5 : 800,
        detail: isRetained ?
          {...serviceManifest, reusedRetainedServices: true} : serviceManifest,
      },
    },
  };
  return {
    adapterId: 'scenario-b-lagrange-colocated',
    dispatch: {status: 'executed'},
    identity: {harness: sample.identity.harness},
    loadGenerator: {
      nodeVersion: process.version,
      nativeClients: {},
      checkout: {gitCommit: sample.identity.harness.gitCommit, dirty: false},
      hostname: 'lg-1',
    },
    cleanup: {closed: true},
    plan: {
      ...trialFixture.plan,
      workloadProfileId: SCENARIO_B_RESEARCH_WORKLOAD_ID,
      profileClass: BENCHMARK_PROFILE_CLASS.RESEARCH,
      datasetDigest: manifest.plan.datasetDigest,
      workloadPlanDigest: manifest.plan.workloadPlanDigest,
      measurementPlanDigest: manifest.plan.measurementPlanDigest,
      offeredRatePerSec: request.plan.offeredRatePerSec,
      repetition: request.plan.repetition,
      orderIndex: request.plan.orderIndex,
      workload: request.plan.workload,
    },
    deployment: {
      endpoint: deployment.endpoint,
      dataset: {
        ...trialFixture.deployment.dataset,
        resetMethod,
        verification: {...trialFixture.deployment.dataset.verification, status: 'verified'},
      },
    },
    observations: {
      ...trialFixture.observations,
      plannedOffered: request.plan.workload.workers *
        request.plan.workload.measurementOperationsPerWorker,
      setupPhases,
    },
    correctness: {semanticGate: null, finalState: trialFixture.correctness.finalState},
  };
}

describe('multi-point scenario-b-research --sweep-points, retained reuse & parallel loader', () => {
  it('parses --sweep-points in both formats with unique claimKeys and single deploymentGroup', () => {
    const sameRateCli = runCli([
      '--execution-target', 'gcp',
      '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
      '--profile', 'scenario-b-research',
      '--sweep-points', 'w4@50x64,w8@50x160,w16@50x160',
      '--warmup-operations-per-worker', '2',
      '--campaign-id', 'bench-sweep-same-rate',
      '--lagrange-image', 'lagrange:0.0.0',
      '--dry-run',
    ]);
    assert.equal(sameRateCli.status, 0, sameRateCli.stderr);
    const planA = JSON.parse(sameRateCli.stdout);
    assert.equal(planA.sweepPoints.length, 3);
    assert.equal(planA.manifest.runs.length, 3);
    assert.deepEqual(
      arrayMap(planA.manifest.runs, (r) => [
        r.deploymentGroup, r.trialIndex, r.freshDeployment, r.offeredRatePerSec, r.repetition,
        r.workload.workers, r.workload.measurementOperationsPerWorker,
        r.workload.warmupOperationsPerWorker, r.scheduledDecisions,
      ]),
      [
        ['bench-sweep-same-rate-lagrange-g001', 1, true, 50, 1, 4, 16, 2, 64],
        ['bench-sweep-same-rate-lagrange-g001', 2, false, 50, 2, 8, 20, 2, 160],
        ['bench-sweep-same-rate-lagrange-g001', 3, false, 50, 3, 16, 10, 2, 160],
      ],
    );
    assert.equal(new Set(arrayMap(planA.manifest.runs, (r) => r.claimKey)).size, 3);

    const mixedRateCli = runCli([
      '--execution-target', 'gcp',
      '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
      '--profile', 'scenario-b-research',
      '--sweep-points', '4:20:64,8:50:160,16:50:160',
      '--campaign-id', 'bench-sweep-mixed',
      '--lagrange-image', 'lagrange:0.0.0',
      '--dry-run',
    ]);
    assert.equal(mixedRateCli.status, 0, mixedRateCli.stderr);
    const planB = JSON.parse(mixedRateCli.stdout);
    assert.deepEqual(
      arrayMap(planB.manifest.runs, (r) => r.claimKey),
      [
        'lagrange/scenarioB/fan-out/20/1',
        'lagrange/scenarioB/fan-out/50/1',
        'lagrange/scenarioB/fan-out/50/2',
      ],
    );
    assert.equal(new Set(arrayMap(planB.manifest.runs, (r) => r.runId)).size, 3);

    // Programmatic measurementOperationsPerWorker support
    const progProfile = researchProfileWithSession(COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE, {
      sweepPoints: [
        {workers: 2, offeredRatePerSec: 15, measurementOperationsPerWorker: 4},
        {workers: 4, offeredRatePerSec: 30, scheduledDecisions: 16},
      ],
    });
    const progManifest = buildComparativeCampaignManifest({
      campaignId: 'bench-sweep-prog', profile: progProfile, targets: ['lagrange'],
    });
    assert.deepEqual(
      arrayMap(progManifest.runs, (r) => [
        r.workload.workers, r.workload.measurementOperationsPerWorker, r.scheduledDecisions,
      ]),
      [[2, 4, 8], [4, 4, 16]],
    );

    // Fail-closed invalid CLI combinations
    for (const badArgs of [
      ['--profile', 'scenario-b-research', '--sweep-points', 'bad-token'],
      ['--profile', 'scenario-b-research', '--sweep-points', 'w4@50x65'],
      ['--profile', 'scenario-b-research', '--sweep-points', 'w4@50x64', '--workers', '4'],
      ['--profile', 'scenario-b-research', '--sweep-points', 'w4@50x64', '--trials', '2'],
      ['--profile', 'research', '--storage-root', '/srv/r', '--sweep-points', 'w4@50x64'],
    ]) {
      const res = runCli([
        '--execution-target', 'gcp', '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
        '--lagrange-image', 'lagrange:0.0.0', '--dry-run', ...badArgs,
      ]);
      assert.notEqual(res.status, 0, `expected failure for ${badArgs.join(' ')}`);
    }
  });

  it('captures scenarioBServiceManifest on Trial 1, passes retainedDeployment + per-point workload to Trial 2+, and summarizes research session cleanly', async () => {
    const campaignId = 'bench-scenb-multipoint-session';
    const profile = researchProfileWithSession(COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE, {
      warmupOperationsPerWorker: 1,
      sweepPoints: [
        {workers: 2, offeredRatePerSec: 20, scheduledDecisions: 4},
        {workers: 4, offeredRatePerSec: 50, scheduledDecisions: 8},
        {workers: 8, offeredRatePerSec: 50, scheduledDecisions: 16},
      ],
    });
    const manifest = buildComparativeCampaignManifest({
      campaignId, profile, targets: ['lagrange'],
    });
    const sample = buildFixtureRun({
      campaignId, targetId: 'lagrange', scenario: 'scenarioB', subkind: 'fan-out',
      profileClass: 'research', workloadProfileId: SCENARIO_B_RESEARCH_WORKLOAD_ID,
      offeredRatePerSec: 20, repetition: 1, latencyMs: 25,
    });
    const deployment = {
      targetId: 'lagrange', runClass: 'publishable', topology: '3-node',
      hosts: sample.deployment.hosts.slice(0, 3),
      roles: arrayMap(sample.deployment.roles, (r) => ({...r, address: r.host})),
      storage: sample.deployment.storage, readiness: sample.deployment.readiness,
      placement: {partitions: 9}, endpoint: sample.deployment.endpoint,
      access: {connection: {user: 'bench', password: 'bench', database: 'bench'}},
      identity: {products: structuredClone(sample.identity.products)},
      operations: {observeRoles: async () => [{leader: sample.deployment.endpoint.host}]},
    };
    const trial1Manifest = {
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      manifestDigest: `sha256:${'b'.repeat(64)}`,
      packageId: `service-package-${'c'.repeat(64)}`,
      serviceNames: [...SCENARIO_B_RISK_SERVICE_NAMES],
      services: [],
      bindings: [
        {
          bindingId: 'b-req', bindingName: 'account-risk--request--risk-decision',
          bindingVersionId: 'bv-req', serviceId: deriveRequestServiceDefinitionId('bv-req'),
          sourceKind: 'request',
        },
      ],
    };
    const requestsSeen = [];
    let deployCount = 0;
    let teardownCount = 0;
    let nowMs = 1700000000000;
    const appended = [];
    const executeWorkloadRun = createWorkloadRunExecutor({
      clientHost: sample.deployment.hosts[sample.deployment.hosts.length - 1].ip,
      runWorkload: async (request) => {
        requestsSeen.push(request);
        return buildScenarioBCampaignMockRecord({
          request, manifest, sample, deployment, serviceManifest: trial1Manifest,
        });
      },
      evidenceDirOf: (run) => `test-output/bench/test/${run.runId}/evidence`,
      describeLoadGenerator: () => ({
        host: sample.deployment.hosts[sample.deployment.hosts.length - 1].ip,
        hostname: 'lg-1', bootId: 'boot-lg',
      }),
    });

    const summary = await runComparativeCampaign({
      manifest,
      header: {
        executionTarget: 'lab', physicalHosts: sample.deployment.hosts,
        harness: sample.identity.harness,
      },
      deps: {
        recordOwner: {computeRunObservationsDigest, validateCampaignHeader, validateRunRecord},
        now: () => {
          nowMs += 1000;
          return nowMs;
        },
        deadlineAt: nowMs + 600000,
        deployRun: async () => {
          deployCount += 1;
          return deployment;
        },
        executeWorkloadRun,
        inspectProducts: async () => structuredClone(deployment.identity.products),
        observeProductQuiescence: async () => ({status: 'quiescent', activeCount: 0}),
        teardownRun: async () => {
          teardownCount += 1;
          return {complete: true, removed: ['cid-1'], unclosed: []};
        },
        appendRecords: (recs) => appended.push(...recs),
      },
    });
    assert.equal(summary.exitCode, 0, JSON.stringify(summary));
    assert.equal(deployCount, 1);
    assert.equal(teardownCount, 1);
    assert.deepEqual(arrayMap(requestsSeen, (r) => r.plan.workload.workers), [2, 4, 8]);
    assert.equal(requestsSeen[0].retainedDeployment.enabled, false);
    assert.equal(requestsSeen[0].retainedDeployment.expectedServiceManifest, null);
    assert.equal(requestsSeen[1].retainedDeployment.enabled, true);
    assert.equal(requestsSeen[1].retainedDeployment.trialIndex, 2);
    assert.equal(
      requestsSeen[1].retainedDeployment.expectedServiceManifest.artifactDigest,
      trial1Manifest.artifactDigest,
    );
    assert.equal(requestsSeen[2].retainedDeployment.enabled, true);
    assert.equal(requestsSeen[2].retainedDeployment.trialIndex, 3);
    assert.equal(
      requestsSeen[2].retainedDeployment.expectedServiceManifest.artifactDigest,
      trial1Manifest.artifactDigest,
    );

    const sessionReport = summarizeResearchSession(appended);
    assert.equal(sessionReport.trialCount, 3);
    assert.deepEqual(arrayMap(sessionReport.trials, (t) => t.workers), [2, 4, 8]);
    assert.deepEqual(arrayMap(sessionReport.trials, (t) => t.offeredRatePerSec), [20, 50, 50]);
    assert.deepEqual(arrayMap(sessionReport.trials, (t) => t.scheduledDecisions), [4, 8, 16]);
    assert.deepEqual(
      arrayMap(sessionReport.trials, (t) => t.resetMethod),
      ['created-and-loaded', 'verified-retained-dataset', 'verified-retained-dataset'],
    );
    assert.equal(
      sessionReport.trials[1].setupPhases.byName.dataset_loaded_and_verified.detail
        .reusedRetainedDataset,
      true,
    );
    assert.equal(
      sessionReport.trials[2].setupPhases.byName.service_definitions_deployed.detail
        .reusedRetainedServices,
      true,
    );
  });

  it('retained Trial 2+ skips prepareDataset/deployServices, uses unique trial idempotency prefixes, and fails closed on dataset or service drift', async () => {
    const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenb-retained-'));
    try {
      const workloadBase = {
        profileId: 'smoke', seed: 20261030, workers: 2,
        warmupOperationsPerWorker: 1, measurementOperationsPerWorker: 2,
        targetGraphShape: 'fan-out',
      };
      const dataset = generateScenarioBRiskDataset({
        profileId: workloadBase.profileId, seed: workloadBase.seed,
      });
      const cluster = createRetainedClusterDouble(dataset);
      const compiled = buildSyntheticCompiledArtifact();
      const dispatch = resolveBenchmarkDispatch({
        targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
        system: 'lagrange', scenario: 'scenarioB', subkind: 'research',
      });
      const connection = {
        endpoint: {host: '127.0.0.1', port: 5433},
        httpEndpoints: [
          {host: '127.0.0.1', port: 18081},
          {host: '127.0.0.1', port: 18082},
          {host: '127.0.0.1', port: 18083},
        ],
        credentials: {user: 'bench', password: 'bench', database: 'bench'},
      };
      const drivers = {
        createPgClient: cluster.createPgClient,
        createHttpServiceClient: cluster.createHttpServiceClient,
      };
      const runtimeFast = {
        compiled,
        placementMaxAttempts: 2, placementPollDelayMs: 1,
        healthMaxAttempts: 2, healthPollDelayMs: 1,
        ingressMaxAttempts: 2, ingressPollDelayMs: 1,
        callIngressSlots: 1,
      };

      // Trial 1: fresh deployment loads dataset and deploys services
      const trial1 = await executeScenarioBRun({
        dispatch, connection, drivers, runtime: runtimeFast, evidenceDir,
        plan: {
          runId: 'camp-r001', trialIndex: 1, offeredRatePerSec: 20, repetition: 1,
          orderIndex: 0, workload: workloadBase,
          retainedDeployment: {enabled: false, trialIndex: 1, expectedServiceManifest: null},
        },
      });
      assert.equal(
        trial1.observations.runStatus,
        'completed',
        JSON.stringify(trial1.observations.setup),
      );
      assert.equal(trial1.deployment.dataset.resetMethod, 'created-and-loaded');
      const trial1ServiceManifest =
        trial1.observations.setupPhases.byName.service_definitions_deployed.detail;
      assert.equal(trial1ServiceManifest.artifactDigest, compiled.artifactDigest);
      assert.equal(trial1ServiceManifest.bindings.length, 5);
      const trial1HttpKeys = new Set(cluster.httpIdempotencyKeys);
      const trial1CallKeys = new Set(cluster.callBindingKeys);

      // Trial 2: retained deployment (same repetition=1 at a different rate!)
      cluster.clearLogs();
      const trial2 = await executeScenarioBRun({
        dispatch, connection, drivers, evidenceDir,
        runtime: {
          ...runtimeFast,
          compiled: null,
          compileService: () => {
            throw new Error('must never compile WASM on retained trial');
          },
        },
        plan: {
          runId: 'camp-r002', trialIndex: 2, offeredRatePerSec: 50, repetition: 1,
          orderIndex: 1, workload: {...workloadBase, workers: 4},
          retainedDeployment: {
            enabled: true, trialIndex: 2, expectedServiceManifest: trial1ServiceManifest,
          },
        },
      });
      assert.equal(trial2.observations.runStatus, 'completed');
      assert.equal(trial2.deployment.dataset.resetMethod, 'verified-retained-dataset');
      assert.equal(trial2.observations.accounting.committed, 8);
      assert.equal(trial2.correctness.finalState.status, 'reconciled');
      assert.equal(
        trial2.observations.setupPhases.byName.dataset_loaded_and_verified.detail
          .reusedRetainedDataset,
        true,
      );
      assert.equal(
        trial2.observations.setupPhases.byName.service_definitions_deployed.detail
          .reusedRetainedServices,
        true,
      );
      // Zero DDL/TRUNCATE/INSERT/PUBLISH/INSTALL/CREATE BINDING/CONFIGURE ACCESS
      const forbiddenPatterns = [
        /^TRUNCATE\b/iu, /^CREATE\s+TABLE\b/iu, /^INSERT\s+INTO\b/iu,
        /^PUBLISH\s+SERVICE\b/iu, /^INSTALL\s+SERVICE\b/iu,
        /^CREATE\s+BINDING\b/iu, /^CONFIGURE\s+SERVICE\b/iu,
      ];
      for (const pattern of forbiddenPatterns) {
        assert.equal(
          arrayFilter(cluster.sqlLog, (s) => pattern.test(s)).length,
          0,
          `retained Trial 2 must not execute ${pattern}`,
        );
      }
      // Every HTTP & CALL BINDING idempotency key on Trial 2 is prefixed & disjoint from Trial 1
      assert.ok(cluster.httpIdempotencyKeys.length > 0);
      assert.ok(arrayEvery(
        cluster.httpIdempotencyKeys,
        (k) => stringStartsWith(k, 'trial-t2-camp-r002-') && !trial1HttpKeys.has(k),
      ));
      assert.ok(arrayEvery(
        cluster.callBindingKeys,
        (k) => stringStartsWith(k, 'trial-t2-camp-r002-') && !trial1CallKeys.has(k),
      ));

      // Negative Control A: dataset checksum drift fails closed with SEED_UNVERIFIED
      const origEvent = cluster.db.prepare(
        'SELECT event_id, risk_points FROM account_events ORDER BY event_id ASC LIMIT 1',
      ).get();
      cluster.db.prepare('UPDATE account_events SET risk_points = ? WHERE event_id = ?')
        .run(origEvent.risk_points + 1, origEvent.event_id);
      const driftedDataRun = await executeScenarioBRun({
        dispatch, connection, drivers, runtime: runtimeFast, evidenceDir,
        plan: {
          runId: 'camp-r003', trialIndex: 3, offeredRatePerSec: 50, repetition: 2,
          orderIndex: 2, workload: workloadBase,
          retainedDeployment: {
            enabled: true, trialIndex: 3, expectedServiceManifest: trial1ServiceManifest,
          },
        },
      });
      assert.equal(driftedDataRun.observations.runStatus, 'seed-unverified');
      assert.equal(driftedDataRun.deployment.dataset.resetMethod, 'verified-retained-dataset');
      assert.equal(
        driftedDataRun.observations.setupPhases.failingPhase,
        SCENARIO_B_SETUP_PHASE.DATASET_LOADED_AND_VERIFIED,
      );
      assert.equal(driftedDataRun.observations.accounting.issued, 0);
      cluster.db.prepare('UPDATE account_events SET risk_points = ? WHERE event_id = ?')
        .run(origEvent.risk_points, origEvent.event_id);

      // Negative Control B1: missing expectedServiceManifest fails closed
      const missingManifestRun = await executeScenarioBRun({
        dispatch, connection, drivers, runtime: runtimeFast, evidenceDir,
        plan: {
          runId: 'camp-r004', trialIndex: 4, offeredRatePerSec: 50, repetition: 3,
          orderIndex: 3, workload: workloadBase,
          retainedDeployment: {enabled: true, trialIndex: 4, expectedServiceManifest: null},
        },
      });
      assert.equal(missingManifestRun.observations.runStatus, 'setup-failed');
      assert.equal(
        missingManifestRun.observations.setup.code,
        SCENARIO_B_DEPLOY_ERROR_CODE.RETAINED_SERVICE_MANIFEST_MISSING,
      );

      // Negative Control B2: artifact_digest drift in service_packages fails closed
      cluster.db.prepare('UPDATE service_packages SET artifact_digest = ? WHERE package_name = ?')
        .run(`sha256:${'f'.repeat(64)}`, 'merchant-risk');
      const driftedArtifactRun = await executeScenarioBRun({
        dispatch, connection, drivers, runtime: runtimeFast, evidenceDir,
        plan: {
          runId: 'camp-r005', trialIndex: 5, offeredRatePerSec: 50, repetition: 4,
          orderIndex: 4, workload: workloadBase,
          retainedDeployment: {
            enabled: true, trialIndex: 5, expectedServiceManifest: trial1ServiceManifest,
          },
        },
      });
      assert.equal(driftedArtifactRun.observations.runStatus, 'setup-failed');
      assert.equal(
        driftedArtifactRun.observations.setup.code,
        SCENARIO_B_DEPLOY_ERROR_CODE.RETAINED_SERVICES_DRIFT,
      );
      assert.equal(
        driftedArtifactRun.observations.setupPhases.failingPhase,
        SCENARIO_B_SETUP_PHASE.SERVICE_DEFINITIONS_DEPLOYED,
      );
      cluster.db.prepare('UPDATE service_packages SET artifact_digest = ? WHERE package_name = ?')
        .run(compiled.artifactDigest, 'merchant-risk');

      // Negative Control B3: missing binding in service_bindings fails closed
      cluster.db.prepare('DELETE FROM service_bindings WHERE binding_name = ?')
        .run(SCENARIO_B_RISK_CALL_BINDINGS.device);
      const driftedBindingRun = await executeScenarioBRun({
        dispatch, connection, drivers, runtime: runtimeFast, evidenceDir,
        plan: {
          runId: 'camp-r006', trialIndex: 6, offeredRatePerSec: 50, repetition: 5,
          orderIndex: 5, workload: workloadBase,
          retainedDeployment: {
            enabled: true, trialIndex: 6, expectedServiceManifest: trial1ServiceManifest,
          },
        },
      });
      assert.equal(driftedBindingRun.observations.runStatus, 'setup-failed');
      assert.equal(
        driftedBindingRun.observations.setup.code,
        SCENARIO_B_DEPLOY_ERROR_CODE.RETAINED_SERVICES_DRIFT,
      );
    } finally {
      fs.rmSync(evidenceDir, {recursive: true, force: true});
    }
  });

  it('batched 256-row + bounded-parallel 8-table loader matches sequential checksums bit-for-bit, enforces caps, and preserves 08007 reconciliation', async () => {
    const config = getScenarioBConfiguration(SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY);
    const dataset = generateScenarioBRiskDataset({profileId: 'smoke', seed: 20261030});
    const makeSqliteExec = (db) => async (sql, params = []) => {
      const t = stringTrim(String(sql));
      if (/^(CREATE\s+OR\s+REPLACE\s+FUNCTION|CREATE\s+INDEX)\b/iu.test(t)) return {rows: []};
      if (/^TRUNCATE\s+TABLE\s+([A-Za-z0-9_]+)/iu.test(t)) {
        db.prepare(`DELETE FROM ${/^TRUNCATE\s+TABLE\s+([A-Za-z0-9_]+)/iu.exec(t)[1]}`).run();
        return {rows: []};
      }
      const out = [];
      const noCollate = stringReplace(t, /\s+COLLATE\s+"C"/giu, '');
      const rewritten = stringReplace(noCollate, /\$(\d+)/gu, (_m, n) => {
        out.push(params[Number(n) - 1]);
        return '?';
      });
      const stmt = db.prepare(rewritten);
      if (stmt.reader) return {rows: stmt.all(...(out.length > 0 ? out : params))};
      stmt.run(...(out.length > 0 ? out : params));
      return {rows: []};
    };

    // Materialized: sequential single client vs bounded 4-client parallel pool
    const seqExec = makeSqliteExec(new Database(':memory:'));
    await populateScenarioBSqlTables(seqExec, 'pg', dataset, config, null);
    const seqSnap = await readObservedDatasetSnapshot({executeSql: seqExec});

    const parDb = new Database(':memory:');
    const parBaseExec = makeSqliteExec(parDb);
    let inFlight = 0;
    let peakInFlight = 0;
    const makeDelayedExec = () => async (sql, params) => {
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      await new Promise((resolve) => setTimeout(resolve, 2));
      try {
        return await parBaseExec(sql, params);
      } finally {
        inFlight -= 1;
      }
    };
    const parPool = [makeDelayedExec(), makeDelayedExec(), makeDelayedExec(), makeDelayedExec()];
    await populateScenarioBSqlTables(parPool[0], 'pg', dataset, config, null, {
      executeSqlPool: parPool,
    });
    assert.ok(peakInFlight >= 2 && peakInFlight <= 4, `peakInFlight=${peakInFlight}`);
    const parSnap = await readObservedDatasetSnapshot({
      executeSql: parPool[0], executeSqlPool: parPool,
    });
    assert.equal(parSnap.logicalChecksum, seqSnap.logicalChecksum);
    assert.deepEqual(parSnap.tableRows, seqSnap.tableRows);

    // Streaming v3: sequential vs 4-client parallel + retained verifyDataset({retained: true})
    const streamDs = createStreamingScenarioBV3Dataset({
      profileId: 'b0-lab-partitioned-v3', entityCount: 16, seed: 20261130,
    });
    const streamSeqExec = makeSqliteExec(new Database(':memory:'));
    const streamSeqSummary = await populateScenarioBSqlTablesStreaming(
      streamSeqExec, streamDs.streamTables(),
      {config, dialect: 'pg', engine: 'postgresql', seed: 20261130},
    );
    const streamSeqVer = await verifyObservedDatasetSnapshotStreaming(
      streamSeqExec, streamSeqSummary, {dialect: 'pg'},
    );

    const streamParDb = new Database(':memory:');
    const streamParExec = makeSqliteExec(streamParDb);
    const streamParPool = [streamParExec, streamParExec, streamParExec, streamParExec];
    const streamParSummary = await populateScenarioBSqlTablesStreaming(
      streamParPool[0], streamDs.streamTables(),
      {config, dialect: 'pg', engine: 'postgresql', seed: 20261130, executeSqlPool: streamParPool},
    );
    const streamParVer = await verifyObservedDatasetSnapshotStreaming(
      streamParPool[0], streamParSummary, {dialect: 'pg', executeSqlPool: streamParPool},
    );
    assert.equal(streamParSummary.datasetDigest, streamSeqSummary.datasetDigest);
    assert.deepEqual(streamParSummary.tableDigests, streamSeqSummary.tableDigests);
    assert.equal(streamParVer.observedDatasetDigest, streamSeqVer.observedDatasetDigest);
    assert.equal(streamParVer.status, 'verified');

    // Adapter closes all pooled SQL clients cleanly and supports retained streaming verifyDataset
    let openedClients = 0;
    let closedClients = 0;
    const trackedAdapter = await createScenarioBTargetAdapter({
      targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
      dataset: streamDs,
      createPgClient: () => {
        openedClients += 1;
        return {
          async connect() {},
          query: streamParExec,
          async end() {
            closedClients += 1;
          },
        };
      },
      endpoint: {host: '127.0.0.1', port: 5432},
    });
    const retainedStreamVer = await trackedAdapter.verifyDataset({retained: true});
    assert.equal(retainedStreamVer.status, 'verified');
    assert.equal(retainedStreamVer.observedLogicalChecksum, streamParSummary.datasetDigest);
    await trackedAdapter.close();
    assert.equal(openedClients, 4);
    assert.equal(closedClients, 4);

    // 256-row batch size cap, 1 MiB byte cap, and 08007 + 23505 lost-answer reconciliation
    const batchRowCounts = [];
    const rows600 = Array.from({length: 600}, (_u, i) => ({id: `acc-${i}`, rel: `rel-${i}`}));
    await insertBatchedScenarioBRows(
      async (_sql, params) => {
        batchRowCounts.push(params.length / 2);
      },
      (idx) => `$${idx}`,
      'INSERT INTO accounts (account_id, related_account_id)',
      rows600,
      (r) => [r.id, r.rel],
    );
    assert.deepEqual(batchRowCounts, [256, 256, 88]);

    const bigPayload = 'x'.repeat(200 * 1024);
    const bigBatchSizes = [];
    const bigRows = Array.from({length: 12}, (_u, i) => ({id: `ev-${i}`, payload: bigPayload}));
    await insertBatchedScenarioBRows(
      async (_sql, params) => {
        const totalBytes = params.reduce((acc, v) => acc + Buffer.byteLength(String(v), 'utf8'), 0);
        assert.ok(totalBytes <= 1024 * 1024, `batch exceeded 1 MiB: ${totalBytes}`);
        bigBatchSizes.push(params.length / 2);
      },
      (idx) => `$${idx}`,
      'INSERT INTO account_events (event_id, event_payload)',
      bigRows,
      (r) => [r.id, r.payload],
    );
    assert.ok(bigBatchSizes.length >= 3 && arrayEvery(bigBatchSizes, (n) => n >= 1 && n < 12));

    // 08007 lost-answer reconciliation on 256-row batch with partial pre-commit & 23505 recovery
    const stored = new Set();
    let batchFailedOnce = false;
    let singleAmbiguousOnce = false;
    const rows256 = Array.from({length: 256}, (_u, i) => ({
      eventId: `ev-${i}`, accountId: `acc-${i % 8}`,
    }));
    await insertBatchedScenarioBRows(
      async (sql, params) => {
        if (stringIncludes(sql, 'SELECT COUNT(*)')) {
          const key = `${params[0]}:${params[1]}`;
          return {rows: [{row_count: stored.has(key) ? 1 : 0}]};
        }
        if (!batchFailedOnce && params.length > 2) {
          batchFailedOnce = true;
          for (let i = 0; i < 128; i += 1) stored.add(`${rows256[i].accountId}:${rows256[i].eventId}`);
          throw Object.assign(new Error('transaction outcome is unknown'), {code: '08007'});
        }
        const key = `${params[1]}:${params[0]}`;
        if (!singleAmbiguousOnce && params[0] === 'ev-130') {
          singleAmbiguousOnce = true;
          stored.add(key);
          throw Object.assign(new Error('transaction outcome is unknown'), {code: '08007'});
        }
        if (stored.has(key)) throw Object.assign(new Error('duplicate key'), {code: '23505'});
        stored.add(key);
        return {rows: []};
      },
      (idx) => `$${idx}`,
      'INSERT INTO account_events (event_id, account_id)',
      rows256,
      (r) => [r.eventId, r.accountId],
    );
    assert.equal(stored.size, 256);
  });

  it('parallel measureRoundTripMatrix preserves exact ordered entries and overlaps distinct sources only', async () => {
    const pingOut = '20 packets transmitted, 20 received, 0% packet loss, time 190ms\n' +
      'rtt min/avg/max/mdev = 0.200/0.350/0.500/0.050 ms\n';
    const seqMatrix = await measureRoundTripMatrix({
      dataHosts: ['10.0.0.1', '10.0.0.2', '10.0.0.3'],
      loadGenerator: '10.0.0.9', endpointHost: '10.0.0.1', opts: {}, parallel: false,
      sshRun: async () => pingOut,
    });
    const activeBySource = new Map();
    let totalActive = 0;
    let peakActive = 0;
    const parMatrix = await measureRoundTripMatrix({
      dataHosts: ['10.0.0.1', '10.0.0.2', '10.0.0.3'],
      loadGenerator: '10.0.0.9', endpointHost: '10.0.0.1', opts: {}, parallel: true,
      sshRun: async (from) => {
        assert.equal(activeBySource.get(from) || 0, 0, `same-source overlap on ${from}`);
        activeBySource.set(from, 1);
        totalActive += 1;
        if (totalActive > peakActive) peakActive = totalActive;
        await new Promise((resolve) => setTimeout(resolve, 10));
        totalActive -= 1;
        activeBySource.set(from, 0);
        return pingOut;
      },
    });
    assert.ok(peakActive >= 3, `expected >=3 parallel source chains, got ${peakActive}`);
    assert.deepEqual(parMatrix.entries, seqMatrix.entries);
  });
});
