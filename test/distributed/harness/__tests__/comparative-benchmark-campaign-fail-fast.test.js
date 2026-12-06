// Campaign-level fail-fast dependency handling:
// 1. Single-target multi-run campaign: Run 1 fails readiness_exhausted -> deployRun
//    and teardownRun run once; Runs 2..N record explicit execution.state = 'not-executed'
//    referencing Run 1, exitCode === 1, and campaign header + all run records are appended.
// 2. Multi-target campaign (lagrange + pg-single-primary): lagrange Run 1 fails
//    readiness_exhausted -> lagrange Runs 2..N are not-executed while ALL pg-single-primary
//    runs still execute and complete.
// 3. Observer infrastructure failure or watchdog interrupt does NOT suppress subsequent
//    runs as a common formation failure.
// 4. Post-formation workload failure (or post-window observation readiness_exhausted)
//    does NOT suppress subsequent fresh-deployment runs for that target.
// 5. summarizeResearchSession, admitClaim, and verifyCrossArmCohortComparability preserve
//    explicit not-executed disposition and never treat not-executed as completed or admitted.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  ADMISSION_REASON,
  CLAIM_CELL_STATUS,
  CLAIM_KIND,
  admitClaim,
} from '../benchmark-claim-admission.js';
import {validateBenchmarkAccounting} from '../benchmark-operation-outcome.js';
import {
  COMMON_FORMATION_FAILURE_SKIP_CODE,
  RUN_STATE,
  runComparativeCampaign,
} from '../comparative-benchmark-campaign-runner.js';
import {
  DEPENDENCY_FORMATION_FAILED_EVENT,
  FORMATION_FAIL_FAST_STATE_SCHEMA,
  commonFormationDependencyKeyOf,
} from '../comparative-benchmark-campaign-fail-fast.js';
import {
  COMPARATIVE_CAPACITY_PROFILE,
  COMPARATIVE_RESEARCH_PROFILE,
  COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
  buildComparativeCampaignManifest,
  researchProfileWithSession,
} from '../comparative-benchmark-campaign-manifest.js';
import {
  buildFixtureHeader,
  buildFixtureRun,
  sealFixtureRun,
} from '../comparative-benchmark-fixtures.js';
import {
  summarizeResearchSession,
  verifyCrossArmCohortComparability,
} from '../raw-observation-metrics.js';
import {
  computeRunObservationsDigest,
  validateCampaignHeader,
  validateRunRecord,
} from '../raw-observation-record.js';
import {
  arrayEvery,
  arrayFilter,
  arrayIncludes,
  arrayMap,
  stringPadStart,
} from '../real-product-captured-intrinsics.js';
import {
  DEPLOYMENT_FAILURE,
  deploymentFailure,
} from '../real-product-deployment-contract.js';

const HEADER = Object.freeze({
  executionTarget: 'lab',
  physicalHosts: [],
  harness: {
    gitCommit: 'f'.repeat(40),
    checkoutDirty: false,
    driverSourceSha256: 'e'.repeat(64),
    adapterIds: ['scenario-a-lagrange', 'scenario-a-postgresql'],
  },
});

const CONTENT_BY_TARGET = Object.freeze({
  'lagrange': `sha256:${'1'.repeat(64)}`,
  'pg-single-primary': `sha256:${'2'.repeat(64)}`,
});

function buildProduct(targetId, containerId = 'c1') {
  return {
    role: 'node',
    host: '10.0.0.1',
    containerId,
    imageRef: `${targetId}:1`,
    imageId: `sha256:${'a'.repeat(64)}`,
    repoDigest: `${targetId}@sha256:1`,
    entrypoint: ['x'],
    cmd: [],
    startedAt: '2026-12-06T10:00:00Z',
    reportedVersion: '1.0.0',
    contentIdentity: CONTENT_BY_TARGET[targetId] ?? `sha256:${'9'.repeat(64)}`,
    imageStore: 'containerd',
    provenance: `registry:${targetId}@sha256:1`,
  };
}

function buildDeployment(run) {
  return {
    targetId: run.targetId,
    runClass: 'publishable',
    roles: [{role: 'node', host: '10.0.0.1', containerId: 'c1'}],
    endpoint: {host: '10.0.0.1', port: 5432, containerId: 'c1'},
    access: {connection: {user: 'postgres', database: 'postgres'}},
    storage: [],
    hosts: [],
    readiness: {state: 'ready', observedAt: '2026-12-06T10:00:00Z'},
    placement: null,
    identity: {products: [buildProduct(run.targetId)]},
  };
}

function buildExhaustedError(run, {described = true, extra = {}} = {}) {
  const err = deploymentFailure(
    DEPLOYMENT_FAILURE.READINESS_EXHAUSTED,
    `target ${run.targetId} readiness exhausted on ${run.runId}`,
    {last: 'awaiting-quorum'},
  );
  if (described) {
    err.deployment = {
      ...buildDeployment(run),
      endpoint: null,
      readiness: {
        state: 'exhausted',
        observedAt: '2026-12-06T10:00:00Z',
        evidence: {last: 'awaiting-quorum'},
      },
    };
  }
  return Object.assign(err, extra);
}

function createRecordOwner() {
  return {
    validateCampaignHeader: (header) => header,
    validateRunRecord: (record) => record,
    computeRunObservationsDigest: (record) =>
      `sha256:${'d'.repeat(62)}${stringPadStart(String(record.plan.orderIndex), 2, '0')}`,
  };
}

function createTestHarness(overrides = {}) {
  const logLines = [];
  const calls = {deploy: [], workload: [], inspect: [], teardown: []};
  let clock = Date.parse('2026-12-06T12:00:00.000Z');
  const deps = {
    now: () => {
      clock += 1000;
      return clock;
    },
    deadlineAt: null,
    recordOwner: createRecordOwner(),
    deployRun: async (run) => {
      calls.deploy.push({runId: run.runId, targetId: run.targetId});
      return buildDeployment(run);
    },
    executeWorkloadRun: async (input) => {
      calls.workload.push({
        runId: input.run.runId,
        targetId: input.run.targetId,
        hasSetupFailure: Boolean(input.setupFailure),
      });
      if (input.setupFailure) {
        return {
          observations: {
            runStatus: 'setup-failed',
            setup: input.setupFailure,
            requests: [{outcome: 'unissued'}],
            accounting: {offered: 1, issued: 0, unissued: 1},
          },
          correctness: {semanticGate: null, finalState: null},
          plan: {operationSliceDigest: 'sha256:slice', plannedOperationCounts: {payment: 1}},
          endpoint: null,
          harness: HEADER.harness,
          dataset: {resetMethod: 'created-and-loaded', verification: {status: 'failed'}},
          placement: null,
          loadGenerator: {host: '10.0.0.9', nodeVersion: 'v22', driverVersions: {}},
          events: [],
          failure: null,
          productFailure: {runStatus: 'setup-failed', setup: input.setupFailure},
        };
      }
      return {
        observations: {
          runStatus: 'completed',
          requests: [],
          accounting: {offered: 1, issued: 1, committed: 1, unissued: 0},
        },
        correctness: {semanticGate: {status: 'passed'}, finalState: {status: 'reconciled'}},
        plan: {operationSliceDigest: 'sha256:slice', plannedOperationCounts: {payment: 1}},
        dataset: {resetMethod: 'created-and-loaded', verification: {status: 'verified'}},
        placement: null,
        loadGenerator: {host: '10.0.0.9', nodeVersion: 'v22', driverVersions: {}},
        harness: HEADER.harness,
        events: [],
        failure: null,
        productFailure: null,
      };
    },
    inspectProducts: async (deployment) => {
      calls.inspect.push(deployment.targetId);
      return structuredClone(deployment.identity.products);
    },
    teardownRun: async (run) => {
      calls.teardown.push({runId: run.runId, targetId: run.targetId});
      return {complete: true, removed: [], unclosed: []};
    },
    appendRecords: async (batch) => {
      logLines.push(...batch);
    },
    ...overrides,
  };
  return {deps, calls, logLines};
}

function assertNotExecutedRecord(record, {expectedRunId, expectedTargetId, expectedCampaignId}) {
  assert.equal(record.execution.state, RUN_STATE.NOT_EXECUTED);
  assert.equal(record.execution.startedAt, record.execution.endedAt);
  assert.equal(record.observations, null);
  assert.equal(record.deployment, null);
  assert.equal(record.correctness, null);
  assert.equal(record.cleanup, undefined);
  assert.equal(record.execution.failure.code, COMMON_FORMATION_FAILURE_SKIP_CODE);
  assert.equal(record.execution.failure.reason, DEPLOYMENT_FAILURE.READINESS_EXHAUSTED);
  assert.equal(record.execution.failure.dependencyRunId, expectedRunId);
  assert.equal(record.execution.failure.dependencyTargetId, expectedTargetId);
  assert.match(record.execution.failure.dependencyKey, /^sha256:[0-9a-f]{64}$/u);
  if (expectedCampaignId !== undefined) {
    assert.equal(record.execution.failure.dependencyCampaignId, expectedCampaignId);
  }
  assert.equal(record.execution.failure.diagnostic.triggeredByRunId, expectedRunId);
  assert.equal(
    record.execution.failure.diagnostic.triggeredByFailureCode,
    DEPLOYMENT_FAILURE.READINESS_EXHAUSTED,
  );
  assert.equal(record.execution.failure.diagnostic.targetId, expectedTargetId);
  assert.equal(
    record.execution.failure.diagnostic.dependencyKey,
    record.execution.failure.dependencyKey,
  );
  assert.ok(record.execution.failure.diagnostic.dependencyIdentity);
  if (expectedCampaignId !== undefined) {
    assert.equal(record.execution.failure.diagnostic.triggeredByCampaignId, expectedCampaignId);
  }
  assert.equal(record.harnessEvents.length, 1);
  assert.equal(record.harnessEvents[0].kind, DEPENDENCY_FORMATION_FAILED_EVENT);
  assert.equal(record.harnessEvents[0].triggeredByRunId, expectedRunId);
  assert.equal(record.harnessEvents[0].failureCode, DEPLOYMENT_FAILURE.READINESS_EXHAUSTED);
  assert.equal(record.harnessEvents[0].dependencyKey, record.execution.failure.dependencyKey);
  assert.equal(record.harnessEvents[0].observedAt, record.execution.startedAt);
}

describe('campaign-level fail-fast dependency handling', () => {
  it('1. single-target multi-run campaign fails fast after Run 1 readiness_exhausted and ' +
    'records Runs 2..N with explicit not-executed disposition', async () => {
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'camp-ff-single-6',
      profile: COMPARATIVE_CAPACITY_PROFILE,
      targets: ['lagrange'],
      repetitions: 4,
    });
    assert.equal(manifest.runs.length, 8);
    const firstRunId = manifest.runs[0].runId;

    const {deps, calls, logLines} = createTestHarness({
      deployRun: async (run) => {
        calls.deploy.push({runId: run.runId, targetId: run.targetId});
        throw buildExhaustedError(run, {described: true});
      },
    });
    const summary = await runComparativeCampaign({manifest, header: HEADER, deps});

    assert.equal(summary.exitCode, 1);
    assert.equal(calls.deploy.length, 1, 'deployRun must be called only once');
    assert.equal(calls.teardown.length, 1, 'teardownRun must be called only once');
    assert.equal(calls.inspect.length, 1, 'inspectProducts must be called only once');
    assert.equal(calls.workload.length, 1, 'unmeasured setupFailure workload runs once for Run 1');
    assert.equal(calls.workload[0].hasSetupFailure, true);

    assert.equal(logLines.length, manifest.runs.length + 1, 'header + all 8 runs appended');
    assert.equal(logLines[0].recordType, 'campaign-header');
    const runRecords = logLines.slice(1);
    assert.equal(runRecords.length, 8);
    assert.equal(runRecords[0].execution.state, RUN_STATE.PRODUCT_FAILURE);
    assert.equal(runRecords[0].execution.failure.code, DEPLOYMENT_FAILURE.READINESS_EXHAUSTED);

    for (const rec of runRecords.slice(1)) {
      assertNotExecutedRecord(rec, {expectedRunId: firstRunId, expectedTargetId: 'lagrange'});
    }
    assert.equal(summary.attempted.length, 8);
    assert.equal(summary.attempted[0].state, RUN_STATE.PRODUCT_FAILURE);
    assert.equal(summary.attempted[0].failureCode, DEPLOYMENT_FAILURE.READINESS_EXHAUSTED);
    for (const entry of summary.attempted.slice(1)) {
      assert.equal(entry.state, RUN_STATE.NOT_EXECUTED);
      assert.equal(entry.failureCode, COMMON_FORMATION_FAILURE_SKIP_CODE);
      assert.notEqual(entry.state, RUN_STATE.COMPLETED);
    }

    // Also verify undescribed readiness_exhausted (state === 'failed') triggers fail-fast
    // cleanly in a multi-trial research session:
    const researchProfile = researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {
      trials: 4,
      strategies: ['baseline', 'baseline', 'baseline', 'baseline'],
    });
    const researchManifest = buildComparativeCampaignManifest({
      campaignId: 'camp-ff-undescribed-4',
      profile: researchProfile,
      targets: ['lagrange'],
    });
    const undescribed = createTestHarness({
      applyTrialStrategy: async ({strategy}) => ({
        applied: true,
        strategyId: strategy.strategyId,
        parameters: strategy.parameters ?? {},
        transitionKind: strategy.transitionKind,
        activatedAt: '2026-12-06T12:00:00.000Z',
      }),
      deployRun: async (run) => {
        undescribed.calls.deploy.push({runId: run.runId, targetId: run.targetId});
        throw buildExhaustedError(run, {described: false});
      },
    });
    const undescribedSummary = await runComparativeCampaign({
      manifest: researchManifest, header: HEADER, deps: undescribed.deps,
    });
    assert.equal(undescribedSummary.exitCode, 1);
    assert.equal(undescribed.calls.deploy.length, 1);
    assert.equal(undescribed.calls.workload.length, 0);
    assert.equal(undescribed.calls.inspect.length, 0);
    assert.equal(undescribed.calls.teardown.length, 1);
    assert.equal(undescribed.logLines.length, 5);
    assert.equal(undescribed.logLines[1].execution.state, RUN_STATE.FAILED);
    for (const rec of undescribed.logLines.slice(2)) {
      assertNotExecutedRecord(rec, {
        expectedRunId: researchManifest.runs[0].runId,
        expectedTargetId: 'lagrange',
      });
    }
  });

  it('2. multi-target campaign suppresses only the failed target while independent targets ' +
    'continue executing and completing normally', async () => {
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'camp-ff-multi-8',
      profile: COMPARATIVE_CAPACITY_PROFILE,
      targets: ['lagrange', 'pg-single-primary'],
    });
    const lagrangeRuns = arrayFilter(manifest.runs, (r) => r.targetId === 'lagrange');
    const pgRuns = arrayFilter(manifest.runs, (r) => r.targetId === 'pg-single-primary');
    assert.equal(lagrangeRuns.length, 4);
    assert.equal(pgRuns.length, 4);

    const {deps, calls, logLines} = createTestHarness({
      deployRun: async (run) => {
        calls.deploy.push({runId: run.runId, targetId: run.targetId});
        if (run.targetId === 'lagrange') {
          throw buildExhaustedError(run, {
            described: true,
            // deadlineExpired readiness exhaustion is a genuine product formation failure
            // even if observerInfrastructure was set alongside it:
            extra: {deadlineExpired: true, observerInfrastructure: true},
          });
        }
        return buildDeployment(run);
      },
    });

    const summary = await runComparativeCampaign({manifest, header: HEADER, deps});
    assert.equal(summary.exitCode, 1);
    assert.equal(logLines.length, manifest.runs.length + 1);

    const lagrangeDeploys = arrayFilter(calls.deploy, (c) => c.targetId === 'lagrange');
    const pgDeploys = arrayFilter(calls.deploy, (c) => c.targetId === 'pg-single-primary');
    assert.equal(lagrangeDeploys.length, 1, 'lagrange deploys once then fails fast');
    assert.equal(pgDeploys.length, pgRuns.length, 'all pg-single-primary runs still deploy');

    const lagrangeRecords = arrayFilter(summary.records, (r) => r.targetId === 'lagrange');
    const pgRecords = arrayFilter(summary.records, (r) => r.targetId === 'pg-single-primary');
    assert.equal(lagrangeRecords[0].execution.state, RUN_STATE.PRODUCT_FAILURE);
    for (const rec of lagrangeRecords.slice(1)) {
      assertNotExecutedRecord(rec, {
        expectedRunId: lagrangeRuns[0].runId,
        expectedTargetId: 'lagrange',
      });
    }
    assert.ok(arrayEvery(pgRecords, (r) => r.execution.state === RUN_STATE.COMPLETED));
    const pgWorkloads = arrayFilter(calls.workload, (c) => c.targetId === 'pg-single-primary');
    assert.equal(pgWorkloads.length, pgRuns.length);
  });

  it('3. observer infrastructure failure or watchdog interrupt does NOT suppress subsequent ' +
    'runs as a common formation failure', async () => {
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'camp-ff-infra-watchdog',
      profile: COMPARATIVE_CAPACITY_PROFILE,
      targets: ['lagrange'],
    });
    assert.equal(manifest.runs.length, 4);

    // 3a. Observer infrastructure error on Run 1 must NOT trigger common formation fail-fast:
    const infra = createTestHarness({
      deployRun: async (run) => {
        infra.calls.deploy.push({runId: run.runId, targetId: run.targetId});
        if (infra.calls.deploy.length === 1) {
          throw buildExhaustedError(run, {
            described: false,
            extra: {observerInfrastructure: true},
          });
        }
        return buildDeployment(run);
      },
    });
    const infraSummary = await runComparativeCampaign({
      manifest, header: HEADER, deps: infra.deps,
    });
    assert.equal(infra.calls.deploy.length, 4, 'subsequent runs must still deploy');
    assert.equal(infraSummary.records[0].execution.state, RUN_STATE.FAILED);
    assert.equal(infraSummary.records[0].failureClass, 'infrastructure_error');
    assert.ok(arrayEvery(
      infraSummary.records.slice(1), (r) => r.execution.state === RUN_STATE.COMPLETED,
    ));

    // 3b. Watchdog interrupt during Run 1 readiness must NOT classify Runs 2..N as not-executed:
    const startClock = Date.parse('2026-12-06T12:00:00.000Z');
    let wdClock = startClock;
    const watchdog = createTestHarness({
      now: () => wdClock,
      deadlineAt: startClock + 1000,
      deployRun: async (run) => {
        watchdog.calls.deploy.push({runId: run.runId, targetId: run.targetId});
        wdClock = startClock + 5000;
        throw buildExhaustedError(run, {
          described: true,
          extra: {aborted: true},
        });
      },
    });
    const wdSummary = await runComparativeCampaign({
      manifest, header: HEADER, deps: watchdog.deps,
    });
    assert.equal(wdSummary.records[0].execution.state, RUN_STATE.INTERRUPTED);
    for (const rec of wdSummary.records.slice(1)) {
      assert.equal(rec.execution.state, RUN_STATE.INTERRUPTED);
      assert.equal(rec.execution.failure.code, DEPLOYMENT_FAILURE.WATCHDOG_STOPPED);
      assert.notEqual(rec.execution.state, RUN_STATE.NOT_EXECUTED);
    }
  });

  it('4. post-formation workload failure and post-window readiness_exhausted do NOT suppress ' +
    'subsequent fresh-deployment runs for the same target', async () => {
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'camp-ff-post-formation',
      profile: COMPARATIVE_CAPACITY_PROFILE,
      targets: ['lagrange'],
    });
    assert.equal(manifest.runs.length, 4);

    // 4a. Run 1 deploys cleanly, then workload fails with dataset_unverified:
    const postWorkload = createTestHarness({
      executeWorkloadRun: async ({run}) => {
        postWorkload.calls.workload.push({runId: run.runId, targetId: run.targetId});
        if (postWorkload.calls.workload.length === 1) {
          return {
            observations: {runStatus: 'completed', requests: [], accounting: {offered: 1}},
            correctness: null,
            plan: null,
            dataset: {resetMethod: 'created-and-loaded'},
            loadGenerator: {host: '10.0.0.9', nodeVersion: 'v22', driverVersions: {}},
            harness: HEADER.harness,
            events: [],
            productFailure: null,
            failure: {code: 'dataset_unverified', message: 'loaded dataset checksum mismatch'},
          };
        }
        return {
          observations: {
            runStatus: 'completed',
            requests: [],
            accounting: {offered: 1, issued: 1, committed: 1, unissued: 0},
          },
          correctness: {semanticGate: {status: 'passed'}, finalState: {status: 'reconciled'}},
          plan: {operationSliceDigest: 'sha256:slice', plannedOperationCounts: {payment: 1}},
          dataset: {resetMethod: 'created-and-loaded', verification: {status: 'verified'}},
          loadGenerator: {host: '10.0.0.9', nodeVersion: 'v22', driverVersions: {}},
          harness: HEADER.harness,
          events: [],
          productFailure: null,
          failure: null,
        };
      },
    });
    const postSummary = await runComparativeCampaign({
      manifest, header: HEADER, deps: postWorkload.deps,
    });
    assert.equal(postWorkload.calls.deploy.length, 4);
    assert.equal(postSummary.records[0].execution.state, RUN_STATE.FAILED);
    assert.equal(postSummary.records[0].execution.failure.code, 'dataset_unverified');
    assert.ok(arrayEvery(
      postSummary.records.slice(1), (r) => r.execution.state === RUN_STATE.COMPLETED,
    ));

    // 4b. Run 1 deploys cleanly, then executeWorkloadRun throws readiness_exhausted post-formation:
    const postReadiness = createTestHarness({
      executeWorkloadRun: async ({run}) => {
        postReadiness.calls.workload.push({runId: run.runId, targetId: run.targetId});
        if (postReadiness.calls.workload.length === 1) {
          throw deploymentFailure(
            DEPLOYMENT_FAILURE.READINESS_EXHAUSTED,
            'post-window placement probe readiness_exhausted after formation already succeeded',
          );
        }
        return {
          observations: {
            runStatus: 'completed',
            requests: [],
            accounting: {offered: 1, issued: 1, committed: 1, unissued: 0},
          },
          correctness: {semanticGate: {status: 'passed'}, finalState: {status: 'reconciled'}},
          plan: {operationSliceDigest: 'sha256:slice', plannedOperationCounts: {payment: 1}},
          dataset: {resetMethod: 'created-and-loaded', verification: {status: 'verified'}},
          loadGenerator: {host: '10.0.0.9', nodeVersion: 'v22', driverVersions: {}},
          harness: HEADER.harness,
          events: [],
          productFailure: null,
          failure: null,
        };
      },
    });
    const postReadinessSummary = await runComparativeCampaign({
      manifest, header: HEADER, deps: postReadiness.deps,
    });
    assert.equal(postReadiness.calls.deploy.length, 4,
      'post-formation readiness_exhausted must not suppress subsequent fresh deployments');
    assert.ok(arrayEvery(
      postReadinessSummary.records.slice(1), (r) => r.execution.state === RUN_STATE.COMPLETED,
    ));
  });

  it('5. summarizeResearchSession, admitClaim, and verifyCrossArmCohortComparability preserve ' +
    'explicit not-executed disposition and never treat not-executed as completed or admitted',
  async () => {
    // 5a. summarizeResearchSession over a 4-trial warm session where Trial 1 failed formation:
    const sessionProfile = researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {
      trials: 4,
      strategies: ['baseline', 'coalesced', 'baseline', 'coalesced'],
    });
    const sessionManifest = buildComparativeCampaignManifest({
      campaignId: 'camp-ff-session-summary',
      profile: sessionProfile,
      targets: ['lagrange'],
    });
    const sessionHarness = createTestHarness({
      applyTrialStrategy: async ({strategy}) => ({
        applied: true,
        strategyId: strategy.strategyId,
        parameters: strategy.parameters ?? {},
        transitionKind: strategy.transitionKind,
        activatedAt: '2026-12-06T12:00:00.000Z',
      }),
      deployRun: async (run) => {
        sessionHarness.calls.deploy.push({runId: run.runId, targetId: run.targetId});
        throw buildExhaustedError(run, {described: true});
      },
    });
    await runComparativeCampaign({
      manifest: sessionManifest, header: HEADER, deps: sessionHarness.deps,
    });

    const sessionSummary = summarizeResearchSession(sessionHarness.logLines);
    assert.equal(sessionSummary.trialCount, 4);
    assert.equal(sessionSummary.completedTrialCount, 0);
    assert.equal(sessionSummary.notExecutedTrialCount, 3);
    assert.equal(sessionSummary.stoppedReason, DEPLOYMENT_FAILURE.READINESS_EXHAUSTED);
    assert.equal(sessionSummary.trials[0].state, RUN_STATE.PRODUCT_FAILURE);
    for (const trial of sessionSummary.trials.slice(1)) {
      assert.equal(trial.state, RUN_STATE.NOT_EXECUTED);
      assert.equal(trial.failureCode, COMMON_FORMATION_FAILURE_SKIP_CODE);
      assert.equal(trial.dependencyRunId, sessionManifest.runs[0].runId);
      assert.equal(trial.dependencyTargetId, 'lagrange');
      assert.equal(trial.accounting, null);
      assert.equal(trial.committedPerSec, null);
    }
    for (const bucket of sessionSummary.byStrategy) {
      assert.equal(bucket.completedTrialCount, 0);
      assert.ok(bucket.notExecutedTrialCount >= 1);
    }

    // 5b. admitClaim with real v2 fixture runs + not-executed dependent runs:
    const campaignId = 'fixture-ff-admit';
    const claim = {
      claimKey: 'lagrange/scenarioA/main',
      claimKind: CLAIM_KIND.THROUGHPUT,
      targetId: 'lagrange',
      scenario: 'scenarioA',
      subkind: 'main',
      minDistinctHosts: 3,
    };
    const fixtureHeader = buildFixtureHeader({
      campaignId,
      targetIds: ['lagrange', 'pg-single-primary'],
    });
    fixtureHeader.products = arrayMap(fixtureHeader.products, (pin) =>
      pin.targetId === 'lagrange' ? {
        ...pin,
        reportedVersion: null,
        reportedVersionError: 'management facts answered status 503',
      } : pin,
    );
    validateCampaignHeader(fixtureHeader);
    const campaignHeaders = new Map([[campaignId, fixtureHeader]]);

    // Build Run 1 as a valid described readiness_exhausted product-failure v2 record:
    const exhaustedRun1 = buildFixtureRun({
      campaignId, targetId: 'lagrange', subkind: 'main', offeredRatePerSec: 5, repetition: 1,
    });
    exhaustedRun1.deployment.endpoint = null;
    exhaustedRun1.deployment.readiness = {
      state: 'exhausted',
      observedAt: exhaustedRun1.deployment.readiness.observedAt,
      evidence: {
        failure: 'lagrange-node@10.0.0.2 readiness exhausted',
        diagnostic: {last: {status: 503, json: {phase: 'DEGRADED', reasons: ['awaiting-quorum']}}},
      },
    };
    for (const key of ['products', 'productsAfterWindow']) {
      exhaustedRun1.identity[key] = arrayMap(exhaustedRun1.identity[key], (p) => ({
        ...p,
        reportedVersion: null,
        reportedVersionError: 'management facts answered status 503',
      }));
    }
    const unissuedRequests = [{
      index: 0,
      opId: 'op-1',
      operationKind: 'payment',
      intendedStartMs: 0,
      issuedAtMs: null,
      executionStartedAtMs: null,
      completedAtMs: null,
      issueLagMs: null,
      queueDelayMs: null,
      latencyMs: null,
      outcome: 'unissued',
      failureClass: null,
      retries: 0,
      retryDelayMs: 0,
      effectSummary: null,
      attempts: [],
      responseEvidence: null,
    }];
    exhaustedRun1.observations = {
      runStatus: 'setup-failed',
      setup: {failureClass: 'product_error', code: 'readiness_exhausted', message: 'readyz 503'},
      requests: unissuedRequests,
      accounting: JSON.parse(JSON.stringify(validateBenchmarkAccounting(unissuedRequests))),
    };
    exhaustedRun1.correctness = {semanticGate: null, finalState: null};
    exhaustedRun1.execution = {
      state: RUN_STATE.PRODUCT_FAILURE,
      failure: {code: DEPLOYMENT_FAILURE.READINESS_EXHAUSTED, message: 'readyz 503'},
      startedAt: '2026-12-06T12:00:00.000Z',
      endedAt: '2026-12-06T12:04:00.000Z',
    };
    exhaustedRun1.rawObservationsDigest = computeRunObservationsDigest(exhaustedRun1);
    validateRunRecord(exhaustedRun1);

    const makeNotExecuted = (repetition, offeredRatePerSec, orderIndex) => {
      const rec = {
        recordType: 'run',
        schemaVersion: 'lagrange-raw-observation-v2',
        campaignId,
        runId: `${campaignId}-r00${orderIndex + 1}`,
        claimKey: `lagrange/scenarioA/main/${offeredRatePerSec}/${repetition}`,
        targetId: 'lagrange',
        scenario: 'scenarioA',
        subkind: 'main',
        executionTarget: 'lab',
        execution: {
          state: RUN_STATE.NOT_EXECUTED,
          failure: {
            code: COMMON_FORMATION_FAILURE_SKIP_CODE,
            reason: DEPLOYMENT_FAILURE.READINESS_EXHAUSTED,
            dependencyRunId: exhaustedRun1.runId,
            dependencyTargetId: 'lagrange',
            message: 'not executed after common formation failure',
            diagnostic: {
              triggeredByRunId: exhaustedRun1.runId,
              triggeredByFailureCode: DEPLOYMENT_FAILURE.READINESS_EXHAUSTED,
              targetId: 'lagrange',
            },
          },
          startedAt: '2026-12-06T12:04:01.000Z',
          endedAt: '2026-12-06T12:04:01.000Z',
        },
        identity: {
          harness: exhaustedRun1.identity.harness,
          products: null,
          productsAfterWindow: null,
          publication: null,
        },
        plan: {
          ...exhaustedRun1.plan,
          offeredRatePerSec,
          repetition,
          orderIndex,
        },
        deployment: null,
        observations: null,
        correctness: null,
        harnessEvents: [{
          kind: DEPENDENCY_FORMATION_FAILED_EVENT,
          triggeredByRunId: exhaustedRun1.runId,
          failureCode: DEPLOYMENT_FAILURE.READINESS_EXHAUSTED,
          observedAt: '2026-12-06T12:04:01.000Z',
        }],
      };
      rec.rawObservationsDigest = computeRunObservationsDigest(rec);
      return rec;
    };

    const notExec2 = makeNotExecuted(2, 5, 1);
    const notExec3 = makeNotExecuted(1, 10, 2);

    // Case 5b-i: Run 1 (described readiness_exhausted) + Runs 2..3 (not-executed) ->
    // PRODUCT_FAILURE preserving both readiness-exhausted and not-executed (never valid-observed):
    const combinedCell = admitClaim({
      claim,
      runs: [
        {file: 'raw.ndjson', run: exhaustedRun1},
        {file: 'raw.ndjson', run: notExec2},
        {file: 'raw.ndjson', run: notExec3},
      ],
      campaignHeaders,
    });
    assert.equal(combinedCell.status, CLAIM_CELL_STATUS.PRODUCT_FAILURE);
    assert.equal(arrayIncludes(combinedCell.reasons, ADMISSION_REASON.READINESS_EXHAUSTED), true);
    assert.equal(arrayIncludes(combinedCell.reasons, ADMISSION_REASON.NOT_EXECUTED), true);
    assert.deepEqual(combinedCell.evidence.notExecutedRunIds, [notExec2.runId, notExec3.runId]);
    assert.equal(combinedCell.metrics.setupFailures.length, 1);

    // Case 5b-ii: Only not-executed runs -> NOT_MEASURED with ADMISSION_REASON.NOT_EXECUTED
    // (never record-rejected:missing-field and never valid-observed):
    const onlyNotExecCell = admitClaim({
      claim,
      runs: [
        {file: 'raw.ndjson', run: notExec2},
        {file: 'raw.ndjson', run: notExec3},
      ],
      campaignHeaders,
    });
    assert.equal(onlyNotExecCell.status, CLAIM_CELL_STATUS.NOT_MEASURED);
    assert.deepEqual(onlyNotExecCell.reasons, [ADMISSION_REASON.NOT_EXECUTED]);
    assert.equal(onlyNotExecCell.metrics, null);
    assert.deepEqual(onlyNotExecCell.evidence.notExecutedRunIds, [notExec2.runId, notExec3.runId]);

    // Case 5b-iii: A valid completed run mixed with a not-executed run is NEVER valid-observed:
    const validRun = buildFixtureRun({
      campaignId, targetId: 'pg-single-primary', subkind: 'main',
      offeredRatePerSec: 5, repetition: 1,
    });
    sealFixtureRun(validRun);
    const pgNotExec = {
      ...notExec2,
      runId: `${campaignId}-pg-r002`,
      targetId: 'pg-single-primary',
      claimKey: 'pg-single-primary/scenarioA/main/5/2',
    };
    pgNotExec.rawObservationsDigest = computeRunObservationsDigest(pgNotExec);
    const mixedCell = admitClaim({
      claim: {...claim, claimKey: 'pg-single-primary/scenarioA/main',
        targetId: 'pg-single-primary', minDistinctHosts: 1},
      runs: [
        {file: 'raw.ndjson', run: validRun},
        {file: 'raw.ndjson', run: pgNotExec},
      ],
      campaignHeaders,
    });
    assert.equal(mixedCell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(arrayIncludes(mixedCell.reasons, ADMISSION_REASON.NOT_EXECUTED), true);
    assert.equal(mixedCell.metrics, null);

    // 5c. verifyCrossArmCohortComparability flags arm_run_not_executed and is not comparable:
    const comp = verifyCrossArmCohortComparability({
      campaignId,
      runs: [exhaustedRun1, notExec2, validRun],
      expectedTargets: ['lagrange', 'pg-single-primary'],
    });
    assert.equal(comp.comparable, false);
    assert.equal(arrayIncludes(comp.reasons, 'arm_run_not_executed'), true);
    assert.equal(arrayIncludes(comp.reasons, 'arm_run_not_completed'), true);
  });

  it('6. outer multi-campaign session shares fail-fast state bound to product, topology, and ' +
    'formation config; changing any bound axis executes normally and corrupt state fails closed',
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-ff-session-'));
    try {
      const statePath = path.join(tmpDir, 'session-fail-fast.json');
      const baseContext = {
        executionTarget: 'gcp',
        substrate: 'gcp-same-zone',
        dataHosts: ['10.0.0.1', '10.0.0.2', '10.0.0.3'],
        formationWaitSeconds: 240,
        storageRoot: '/tmp/lagrange-bench-data',
        lagrangeImage: 'europe-north1-docker.pkg.dev/proj/repo/lagrange@sha256:1111',
        lagrangeImageContent: `sha256:${'1'.repeat(64)}`,
        lagrangeVersion: '0.4.3',
        lagrangeRevision: 'a'.repeat(40),
        productCommit: 'a'.repeat(40),
      };

      // Campaign 1 (smoke) fails genuine fresh-deployment formation readiness.
      const manifest1 = buildComparativeCampaignManifest({
        campaignId: 'gcp-session-smoke',
        profile: COMPARATIVE_CAPACITY_PROFILE,
        targets: ['lagrange'],
        repetitions: 2,
      });
      const deployCalls1 = [];
      const harness1 = createTestHarness({
        deployRun: async (run) => {
          deployCalls1.push(run.runId);
          throw buildExhaustedError(run);
        },
      });
      const summary1 = await runComparativeCampaign({
        manifest: manifest1,
        header: {...HEADER, executionTarget: 'gcp'},
        deps: {
          ...harness1.deps,
          formationFailFastStatePath: statePath,
          formationDependencyContext: baseContext,
        },
      });
      assert.equal(summary1.exitCode, 1);
      assert.equal(deployCalls1.length, 1);
      assert.equal(fs.existsSync(statePath), true);
      const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      assert.equal(saved.schema, FORMATION_FAIL_FAST_STATE_SCHEMA);
      const savedKeys = Object.keys(saved.failuresByDependencyKey);
      assert.equal(savedKeys.length, 1);

      // Campaign 2 (different profile/campaignId, IDENTICAL product/topology/formation config)
      // skips ALL runs with 0 deploys and explicit cross-campaign not-executed records.
      const manifest2 = buildComparativeCampaignManifest({
        campaignId: 'gcp-session-sb-cap',
        profile: COMPARATIVE_CAPACITY_PROFILE,
        targets: ['lagrange'],
        repetitions: 2,
      });
      const harness2 = createTestHarness();
      const summary2 = await runComparativeCampaign({
        manifest: manifest2,
        header: {...HEADER, executionTarget: 'gcp'},
        deps: {
          ...harness2.deps,
          formationFailFastStatePath: statePath,
          formationDependencyContext: baseContext,
        },
      });
      assert.equal(summary2.exitCode, 1);
      assert.equal(harness2.calls.deploy.length, 0);
      assert.equal(harness2.calls.teardown.length, 0);
      assert.equal(harness2.calls.workload.length, 0);
      const runs2 = harness2.logLines.slice(1);
      assert.equal(runs2.length, manifest2.runs.length);
      for (const rec of runs2) {
        assertNotExecutedRecord(rec, {
          expectedCampaignId: 'gcp-session-smoke',
          expectedRunId: manifest1.runs[0].runId,
          expectedTargetId: 'lagrange',
        });
      }

      // Changing formationWaitSeconds (e.g. authorized 600s diagnostic continuation), product image,
      // or topology produces a distinct dependencyKey and executes normally.
      const variations = [
        {label: 'formation-wait-600', ctx: {...baseContext, formationWaitSeconds: 600}},
        {label: 'new-product-image', ctx: {...baseContext, lagrangeImageContent: `sha256:${'2'.repeat(64)}`}},
        {label: 'different-hosts', ctx: {...baseContext, dataHosts: ['10.0.1.1', '10.0.1.2', '10.0.1.3']}},
      ];
      for (const v of variations) {
        const key = commonFormationDependencyKeyOf(manifest2.runs[0], {
          manifest: manifest2,
          header: {...HEADER, executionTarget: 'gcp'},
          dependencyContext: v.ctx,
        });
        assert.notEqual(key, savedKeys[0], `${v.label} must produce distinct dependency key`);
      }
      const manifest3 = buildComparativeCampaignManifest({
        campaignId: 'gcp-session-diag-600s',
        profile: COMPARATIVE_CAPACITY_PROFILE,
        targets: ['lagrange'],
        repetitions: 2,
      });
      const harness3 = createTestHarness();
      const summary3 = await runComparativeCampaign({
        manifest: manifest3,
        header: {...HEADER, executionTarget: 'gcp'},
        deps: {
          ...harness3.deps,
          formationFailFastStatePath: statePath,
          formationDependencyContext: {...baseContext, formationWaitSeconds: 600},
        },
      });
      assert.equal(summary3.exitCode, 0);
      assert.equal(harness3.calls.deploy.length, manifest3.runs.length);

      // Corrupt state file fails closed loudly (never silently ignored).
      const corruptPath = path.join(tmpDir, 'corrupt-state.json');
      fs.writeFileSync(corruptPath, '{"schema":"wrong/v0"}', 'utf8');
      await assert.rejects(
        () => runComparativeCampaign({
          manifest: manifest3,
          header: {...HEADER, executionTarget: 'gcp'},
          deps: {
            ...createTestHarness().deps,
            formationFailFastStatePath: corruptPath,
            formationDependencyContext: baseContext,
          },
        }),
        /Unsupported formation fail-fast state schema/u,
      );

      // CLI --formation-fail-fast-state is reflected in --dry-run plan output.
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
      const runnerPath = path.join(repoRoot, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs');
      const dryRunOut = execFileSync(process.execPath, [
        runnerPath,
        '--execution-target', 'gcp',
        '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.4',
        '--ssh-hosts', '34.0.0.1,34.0.0.2,34.0.0.3,34.0.0.4',
        '--ssh-user', 'peter',
        '--targets', 'lagrange',
        '--profile', 'smoke',
        '--formation-fail-fast-state', statePath,
        '--dry-run',
      ], {cwd: repoRoot, encoding: 'utf8'});
      const plan = JSON.parse(dryRunOut);
      assert.equal(plan.formationFailFastStatePath, statePath);
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  it('7. lagrange-5node-rf3 and lagrange-7node-rf3 bind Lagrange product identity across ' +
    'campaigns without productPins so a new image/commit is never falsely suppressed', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-ff-multinode-'));
    const statePath = path.join(tmpDir, 'session-ff.json');
    try {
      const headerWithoutPins = {...HEADER, executionTarget: 'gcp'};
      delete headerWithoutPins.productPins;
      const baseContext = {
        executionTarget: 'gcp',
        substrate: 'vm',
        dataHosts: [
          '10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.5', '10.0.0.6', '10.0.0.7',
        ],
        formationWaitSeconds: 240,
        storageRoot: '/var/lib/lagrange-bench',
        lagrangeImage: 'lagrange:0.4.3-old',
        lagrangeImageContent: `sha256:${'a'.repeat(64)}`,
        lagrangeVersion: '0.4.3',
        lagrangeRevision: 'aaaaaaa1',
        lagrangeSrcFingerprint: `sha256:${'b'.repeat(64)}`,
        productCommit: 'a'.repeat(40),
      };
      // Verify both lagrange-5node-rf3 and lagrange-7node-rf3 change dependencyKey on every
      // product field even when header.productPins is absent.
      for (const targetId of ['lagrange-5node-rf3', 'lagrange-7node-rf3']) {
        const m = buildComparativeCampaignManifest({
          campaignId: `camp-id-${targetId}`,
          profile: COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
          targets: [targetId],
        });
        const baseKey = commonFormationDependencyKeyOf(m.runs[0], {
          manifest: m, header: headerWithoutPins, dependencyContext: baseContext,
        });
        const mutations = [
          {lagrangeImage: 'lagrange:0.4.3-new'},
          {lagrangeImageContent: `sha256:${'c'.repeat(64)}`},
          {lagrangeVersion: '0.4.4'},
          {lagrangeRevision: 'bbbbbbb2'},
          {lagrangeSrcFingerprint: `sha256:${'d'.repeat(64)}`},
          {productCommit: 'c'.repeat(40)},
        ];
        for (const patch of mutations) {
          const nextKey = commonFormationDependencyKeyOf(m.runs[0], {
            manifest: m,
            header: headerWithoutPins,
            dependencyContext: {...baseContext, ...patch},
          });
          assert.notEqual(
            nextKey, baseKey,
            `${targetId} must bind ${Object.keys(patch)[0]} into dependencyKey`,
          );
        }
      }

      // Cross-campaign check: lagrange-7node-rf3 failing on image A must NOT suppress image B.
      const manifestOld = buildComparativeCampaignManifest({
        campaignId: 'gcp-7node-old-build',
        profile: COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
        targets: ['lagrange-7node-rf3'],
      });
      const harnessOld = createTestHarness({
        deployRun: async (run) => {
          harnessOld.calls.deploy.push({runId: run.runId, targetId: run.targetId});
          throw buildExhaustedError(run);
        },
      });
      const summaryOld = await runComparativeCampaign({
        manifest: manifestOld,
        header: headerWithoutPins,
        deps: {
          ...harnessOld.deps,
          formationFailFastStatePath: statePath,
          formationDependencyContext: baseContext,
        },
      });
      assert.equal(summaryOld.exitCode, 1);
      assert.equal(harnessOld.calls.deploy.length, 1);

      const manifestNew = buildComparativeCampaignManifest({
        campaignId: 'gcp-7node-new-build',
        profile: COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
        targets: ['lagrange-7node-rf3'],
      });
      const harnessNew = createTestHarness();
      const summaryNew = await runComparativeCampaign({
        manifest: manifestNew,
        header: headerWithoutPins,
        deps: {
          ...harnessNew.deps,
          formationFailFastStatePath: statePath,
          formationDependencyContext: {
            ...baseContext,
            lagrangeImage: 'lagrange:0.4.3-new',
            lagrangeImageContent: `sha256:${'f'.repeat(64)}`,
            productCommit: 'f'.repeat(40),
          },
        },
      });
      assert.equal(summaryNew.exitCode, 0);
      assert.equal(harnessNew.calls.deploy.length, manifestNew.runs.length);
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});
