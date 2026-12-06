import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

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
  stringStartsWith,
} from '../real-product-captured-intrinsics.js';
import {executeScenarioBRun} from '../scenario-b-run.js';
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
