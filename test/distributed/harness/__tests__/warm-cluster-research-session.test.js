// Warm-cluster research experimentation framework (scenario-a-warm-session-loop):
// 1. A 4-trial research session in one deployment group deploys once, runs the
//    semantic gate once, settles and executes 4 trials on the retained deployment
//    (closure status 'kept' on trials 1..3, 'complete' on trial 4), and tears down once.
// 2. Strategy-selection boundary: passing strategies across trials invokes
//    applyTrialStrategy, records strategyId, parameters, transitionKind, and
//    activatedAt on each trial record, and summarizeResearchSession compares the
//    trials by strategy and drift across the first and last trials.
// 3. Stop rule (D4): an unresolved request, unreconciled final state, unverified
//    seed, or container restart in trial 2 stops the session immediately, tears
//    down once, and records trials 3 and 4 as interrupted with the stop reason.
// 4. Single-run research, smoke, and capacity campaigns remain unchanged.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, it} from 'node:test';

import {
  COMPARATIVE_CAPACITY_PROFILE,
  COMPARATIVE_RESEARCH_PROFILE,
  COMPARATIVE_SMOKE_PROFILE,
  STRATEGY_TRANSITION_KIND,
  buildComparativeCampaignManifest,
  researchProfileWithSession,
} from '../comparative-benchmark-campaign-manifest.js';
import {
  PRODUCT_QUIESCENCE_STATUS,
  STRATEGY_FAILURE_CODE,
  createProductQuiescenceObserver,
  createTransactionTelemetryCollectors,
  createTrialStrategyApplicator,
  runComparativeCampaign,
  writeResearchSessionSummary,
} from '../comparative-benchmark-campaign-runner.js';
import {
  buildFixtureRun,
  sealFixtureRun,
  setFixtureRequestOutcome,
} from '../comparative-benchmark-fixtures.js';
import {
  FAILURE_CLASS,
  OPERATION_OUTCOME,
  buildBenchmarkAttemptRecord,
  validateBenchmarkAccounting,
} from '../benchmark-operation-outcome.js';
import {
  createBenchmarkConnectionRegistry,
  createBenchmarkOutcomeAdapter,
  createTrackedPgClientFactory,
} from '../benchmark-oltp-attempt-capture.js';
import {summarizeResearchSession} from '../raw-observation-metrics.js';
import {
  COMMIT_SUB_PHASE_KEYS,
  captureWindowAlignedPostMeasurementDiagnostics,
  captureWindowAlignedPreMeasurementCursor,
  joinClientRequestsToServerTelemetry,
  summarizeTrialTransactionTelemetry,
} from '../raw-observation-transaction-telemetry.js';
import {
  CLOSURE_STATUS,
  computeRunObservationsDigest,
  validateCampaignHeader,
  validateRunRecord,
} from '../raw-observation-record.js';
import {
  arrayEvery,
  arrayFilter,
  arrayMap,
  stringIncludes,
} from '../real-product-captured-intrinsics.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const CLI_PATH = path.join(REPO_ROOT, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs');

function baseFixtureForCampaign(campaignId, trialIndex = 1, latencyMs = 40) {
  return buildFixtureRun({
    campaignId,
    targetId: 'lagrange',
    subkind: 'research',
    profileClass: 'research',
    workloadProfileId: 'scenario-a-research-v1',
    offeredRatePerSec: 5,
    repetition: trialIndex,
    latencyMs,
  });
}

function buildHeaderInput(campaignId) {
  const sample = baseFixtureForCampaign(campaignId);
  return {
    executionTarget: 'lab',
    physicalHosts: sample.deployment.hosts,
    harness: sample.identity.harness,
  };
}

function buildDeployment({campaignId, leaderHost = '10.0.0.1', onObserveRoles = null}) {
  const sample = baseFixtureForCampaign(campaignId);
  return {
    targetId: 'lagrange',
    runClass: 'publishable',
    topology: '3-node',
    hosts: sample.deployment.hosts.slice(0, 3),
    roles: arrayMap(sample.deployment.roles, (role) => ({...role, address: role.host})),
    storage: sample.deployment.storage,
    readiness: sample.deployment.readiness,
    placement: {partitions: 9},
    endpoint: sample.deployment.endpoint,
    identity: {products: structuredClone(sample.identity.products)},
    operations: {
      observeRoles: async () => (onObserveRoles ? onObserveRoles() : [{leader: leaderHost}]),
    },
  };
}

function buildMatrix(isoAt, avgMs = 1.25) {
  return {
    startedAt: isoAt,
    endedAt: isoAt,
    entries: [
      {
        from: '10.0.0.1',
        to: '10.0.0.2',
        transmitted: 20,
        received: 20,
        lossPercent: 0,
        minMs: avgMs - 0.2,
        avgMs,
        maxMs: avgMs + 0.4,
        mdevMs: 0.1,
      },
    ],
  };
}

function applyWorkloadFaultOverride(request, {unresolved, ambiguousCommits, transportFailures}) {
  if (unresolved > 0) {
    setFixtureRequestOutcome(request, OPERATION_OUTCOME.UNRESOLVED, FAILURE_CLASS.WATCHDOG_STOPPED);
  } else if (ambiguousCommits > 0) {
    setFixtureRequestOutcome(request, OPERATION_OUTCOME.UNRESOLVED, FAILURE_CLASS.AMBIGUOUS_COMMIT);
  } else if (transportFailures > 0) {
    setFixtureRequestOutcome(
      request,
      OPERATION_OUTCOME.TERMINAL_FAILURE,
      FAILURE_CLASS.TRANSPORT_FAILURE,
    );
  }
}

function buildTrialWorkloadResult({
  campaignId,
  trialIndex,
  semanticGate,
  baseLatencyMs = 40,
  unresolved = 0,
  ambiguousCommits = 0,
  transportFailures = 0,
  seedStatus = 'verified',
  finalStateStatus = 'reconciled',
}) {
  const latencyMs = baseLatencyMs + trialIndex * 2;
  const fixture = baseFixtureForCampaign(campaignId, trialIndex, latencyMs);
  fixture.observations.statementCatalog = [
    'BEGIN',
    'UPDATE warehouse SET w_ytd = w_ytd + $1',
    'COMMIT',
  ];
  for (const req of fixture.observations.requests) {
    req.executionElapsedMs = latencyMs;
    const att = req.attempts[0];
    att.timeline = [
      [0, att.startedMs, att.startedMs + 1, 'ok'],
      [1, att.startedMs + 1, att.endedMs - 1, 'ok'],
      [2, att.endedMs - 1, att.endedMs, 'ok'],
    ];
  }
  applyWorkloadFaultOverride(fixture.observations.requests[0], {
    unresolved,
    ambiguousCommits,
    transportFailures,
  });
  sealFixtureRun(fixture);
  fixture.observations.accounting = JSON.parse(
    JSON.stringify(validateBenchmarkAccounting(fixture.observations.requests)),
  );
  fixture.observations.warmup = {
    records: [{issuedAtMs: 0, completedAtMs: 1000}],
  };
  if (finalStateStatus !== 'reconciled') {
    fixture.correctness.finalState.status = finalStateStatus;
  }
  return {
    observations: fixture.observations,
    correctness: {
      status: finalStateStatus === 'reconciled' ? 'pass' : 'fail',
      semanticGate,
      finalState: fixture.correctness.finalState,
    },
    plan: {
      operationSliceDigest: fixture.plan.operationSliceDigest,
      plannedOperationCounts: fixture.plan.plannedOperationCounts,
      warmup: fixture.plan.warmup,
    },
    dataset: {
      ...fixture.deployment.dataset,
      resetMethod: trialIndex === 1 ? 'created-and-loaded' : 'truncated-and-reloaded',
      verification: {
        ...fixture.deployment.dataset.verification,
        status: seedStatus,
      },
    },
    placement: {partitions: 9},
    loadGenerator: fixture.deployment.loadGenerator,
    harness: fixture.identity.harness,
    events: [],
    failure: null,
    productFailure: null,
  };
}

function createSessionHarness({
  manifest,
  workloadForTrial = null,
  inspectForCall = null,
  onObserveRoles = null,
} = {}) {
  const records = [];
  const calls = {
    deploy: [],
    gate: [],
    settleStrategy: [],
    thermal: [],
    workload: [],
    inspect: [],
    teardown: [],
  };
  let clock = Date.parse('2026-11-28T10:00:00.000Z');
  const advanceClock = (ms = 1000) => {
    clock += ms;
    return clock;
  };
  const headerInput = buildHeaderInput(manifest.campaignId);

  const deps = {
    now: () => advanceClock(1000),
    deadlineAt: clock + 3_600_000,
    recordOwner: {
      validateCampaignHeader,
      validateRunRecord,
      computeRunObservationsDigest,
    },
    deployRun: async (run) => {
      calls.deploy.push(run.runId);
      return buildDeployment({campaignId: manifest.campaignId, onObserveRoles});
    },
    runSemanticGate: async ({run, deployment}) => {
      calls.gate.push(run.runId);
      // Durability restart in the gate updates non-endpoint container ctr-3's startedAt in place:
      const postGateProducts = arrayMap(deployment.identity.products, (prod) =>
        prod.containerId === 'ctr-3' ?
          {...prod, startedAt: '2026-11-01T11:59:00.000Z'} :
          prod,
      );
      const updatedDeployment = {
        ...deployment,
        identity: {...deployment.identity, products: postGateProducts},
      };
      const fixture = baseFixtureForCampaign(manifest.campaignId);
      return {
        gate: fixture.correctness.semanticGate,
        deployment: updatedDeployment,
        events: [{kind: 'dataset-reset', caseId: 'durability', at: new Date(clock).toISOString()}],
      };
    },
    checkThermalHeadroom: async ({trialIndex}) => {
      calls.thermal.push(trialIndex);
    },
    applyTrialStrategy: async ({run, strategy, trialIndex}) => {
      const activatedAt = new Date(advanceClock(500)).toISOString();
      calls.settleStrategy.push({runId: run.runId, trialIndex, strategyId: strategy.strategyId});
      return {
        applied: true,
        strategyId: strategy.strategyId,
        parameters: strategy.parameters ?? {},
        transitionKind: strategy.transitionKind,
        activatedAt,
      };
    },
    measureRoundTrip: async () => buildMatrix(new Date(advanceClock(200)).toISOString(), 1.5),
    deploymentRoundTrip: async () => buildMatrix('2026-11-01T11:55:00.000Z', 1.2),
    executeWorkloadRun: async ({run, semanticGate}) => {
      calls.workload.push(run.runId);
      const trialIndex = run.trialIndex ?? 1;
      if (workloadForTrial) {
        return workloadForTrial({run, trialIndex, semanticGate});
      }
      return buildTrialWorkloadResult({
        campaignId: manifest.campaignId,
        trialIndex,
        semanticGate,
      });
    },
    inspectProducts: async (deployment) => {
      calls.inspect.push(calls.inspect.length + 1);
      if (inspectForCall) {
        return inspectForCall({callIndex: calls.inspect.length, deployment});
      }
      return structuredClone(deployment.identity.products);
    },
    teardownRun: async (run) => {
      calls.teardown.push(run.runId);
      return {
        complete: true,
        removed: [{host: '10.0.0.1', containerIds: ['ctr-1', 'ctr-2', 'ctr-3']}],
        unclosed: [],
      };
    },
    appendRecords: async (batch) => {
      records.push(...batch);
    },
  };
  return {deps, records, calls, headerInput};
}

describe('warm-cluster research session loop', () => {
  it('runs a 4-trial research session in one deployment group: deploys once, gates once, ' +
    'settles and runs 4 trials with post-gate identity baseline, marks trials 1..3 kept ' +
    'and trial 4 complete, and tears down once', async () => {
    const profile = researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {trials: 4});
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'bench-warm-4',
      profile,
      targets: ['lagrange'],
    });
    assert.equal(manifest.runs.length, 4);
    assert.deepEqual(
      arrayMap(manifest.runs, (r) => [
        r.deploymentGroup,
        r.trialIndex,
        r.trialCount,
        r.repetition,
        r.freshDeployment,
      ]),
      [
        ['bench-warm-4-lagrange-g001', 1, 4, 1, true],
        ['bench-warm-4-lagrange-g001', 2, 4, 2, false],
        ['bench-warm-4-lagrange-g001', 3, 4, 3, false],
        ['bench-warm-4-lagrange-g001', 4, 4, 4, false],
      ],
    );

    let roleCall = 0;
    const {deps, records, calls, headerInput} = createSessionHarness({
      manifest,
      onObserveRoles: () => {
        roleCall += 1;
        // Shift leader on trial 3 to verify placementEpoch tracking across consecutive trials:
        return [{leader: roleCall >= 5 ? '10.0.0.2' : '10.0.0.1'}];
      },
    });
    const summary = await runComparativeCampaign({manifest, header: headerInput, deps});

    assert.equal(summary.exitCode, 0);
    assert.deepEqual(calls.deploy, ['bench-warm-4-r001'], 'must deploy exactly once for the group');
    assert.deepEqual(calls.gate, ['bench-warm-4-r001'], 'must run semantic gate once for the group');
    assert.deepEqual(calls.thermal, [1, 2, 3, 4], 'must check thermal headroom in settle before each trial');
    assert.equal(calls.workload.length, 4, 'must execute all 4 trial workloads');
    assert.deepEqual(calls.teardown, ['bench-warm-4-r004'], 'must tear down once on final trial');

    const runRecords = records.slice(1);
    assert.equal(runRecords.length, 4);
    assert.deepEqual(
      arrayMap(runRecords, (r) => r.deployment.closure.status),
      [
        CLOSURE_STATUS.KEPT,
        CLOSURE_STATUS.KEPT,
        CLOSURE_STATUS.KEPT,
        CLOSURE_STATUS.COMPLETE,
      ],
    );
    assert.deepEqual(
      arrayMap(runRecords, (r) => r.deployment.dataset.resetMethod),
      [
        'created-and-loaded',
        'truncated-and-reloaded',
        'truncated-and-reloaded',
        'truncated-and-reloaded',
      ],
    );

    // Every trial must compare against the post-gate baseline (where c2 restarted at 10:00:30Z):
    for (let i = 0; i < runRecords.length; i += 1) {
      const rec = runRecords[i];
      assert.equal(rec.execution.state, 'completed');
      assert.equal(rec.settle.trialIndex, i + 1);
      assert.equal(rec.settle.previousTrialAccounted, true);
      assert.equal(rec.settle.identityVerified, true);
      assert.deepEqual(rec.settle.productQuiescence, {
        status: 'unavailable',
        reason: 'no-product-census-call',
      });
      const ctr3 = arrayFilter(rec.identity.products, (p) => p.containerId === 'ctr-3')[0];
      assert.equal(ctr3.startedAt, '2026-11-01T11:59:00.000Z');
      validateRunRecord(rec);
    }

    const sessionSummary = summarizeResearchSession(records);
    assert.equal(sessionSummary.campaignId, 'bench-warm-4');
    assert.deepEqual(sessionSummary.deploymentGroups, ['bench-warm-4-lagrange-g001']);
    assert.equal(sessionSummary.trialCount, 4);
    assert.equal(sessionSummary.completedTrialCount, 4);
    assert.equal(sessionSummary.stoppedReason, null);
    assert.equal(sessionSummary.placementEpochs.initialEpoch, 1);
    assert.equal(sessionSummary.placementEpochs.finalEpoch, 2);
    assert.equal(sessionSummary.placementEpochs.transitions.length, 1);
    assert.ok(sessionSummary.trials[0].terminalCompleted > 0);
    assert.equal(sessionSummary.trials[0].terminalCompletedPerSec,
      sessionSummary.trials[0].committedPerSec);
    assert.equal(sessionSummary.trials[0].conflictExhaustedPerSec, 0);
    assert.equal(sessionSummary.trials[0].conflictExhaustedRate, 0);
    assert.equal(sessionSummary.trials[0].rateDenominators.windowBasis, 'max(scheduledMs,drainMs)');
    assert.ok(sessionSummary.drift);
    assert.equal(sessionSummary.drift.firstTrialIndex, 1);
    assert.equal(sessionSummary.drift.lastTrialIndex, 4);
    assert.equal(sessionSummary.drift.samePlacementEpoch, false);
    assert.equal(typeof sessionSummary.drift.terminalCompletedPerSecDelta, 'number');
  });

  it('supports the strategy-selection boundary across trials and compares trials by strategy ' +
    'in summarizeResearchSession', async () => {
    const strategies = [
      {strategyId: 'baseline-batch-1', parameters: {maxBatchSize: 1}},
      {strategyId: 'coalesced-batch-8', parameters: {maxBatchSize: 8}},
      {strategyId: 'baseline-batch-1', parameters: {maxBatchSize: 1}},
      {strategyId: 'coalesced-batch-8', parameters: {maxBatchSize: 8}},
    ];
    const profile = researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {
      trials: 4, strategies,
    });
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'bench-strat-4', profile, targets: ['lagrange'],
    });
    assert.deepEqual(
      arrayMap(manifest.runs, (r) => [r.strategy.strategyId, r.strategy.transitionKind]),
      [
        ['baseline-batch-1', STRATEGY_TRANSITION_KIND.FRESH_DEPLOYMENT],
        ['coalesced-batch-8', STRATEGY_TRANSITION_KIND.RETAINED_PROCESS],
        ['baseline-batch-1', STRATEGY_TRANSITION_KIND.RETAINED_PROCESS],
        ['coalesced-batch-8', STRATEGY_TRANSITION_KIND.RETAINED_PROCESS],
      ],
    );
    const {deps, records, calls, headerInput} = createSessionHarness({
      manifest,
      workloadForTrial: ({run, trialIndex, semanticGate}) =>
        buildTrialWorkloadResult({
          campaignId: manifest.campaignId, trialIndex, semanticGate,
          baseLatencyMs: run.strategy.strategyId === 'coalesced-batch-8' ? 20 : 50,
        }),
    });
    const summary = await runComparativeCampaign({manifest, header: headerInput, deps});
    assert.equal(summary.exitCode, 0);
    assert.equal(calls.settleStrategy.length, 4);
    assert.deepEqual(
      arrayMap(calls.settleStrategy, (s) => [s.trialIndex, s.strategyId]),
      [[1, 'baseline-batch-1'], [2, 'coalesced-batch-8'],
        [3, 'baseline-batch-1'], [4, 'coalesced-batch-8']],
    );
    const runRecords = records.slice(1);
    for (const rec of runRecords) {
      assert.ok(rec.strategy && rec.settle.strategy);
      assert.equal(rec.strategy.strategyId, rec.plan.strategy.strategyId);
      assert.deepEqual(rec.strategy.parameters, rec.plan.strategy.parameters);
      assert.match(rec.strategy.activatedAt, /^\d{4}-\d{2}-\d{2}T/u);
      validateRunRecord(rec);
    }
    const report = summarizeResearchSession(records);
    assert.equal(report.byStrategy.length, 2);
    const [baselineReport, coalescedReport] = report.byStrategy;
    assert.equal(baselineReport.strategyId, 'baseline-batch-1');
    assert.deepEqual(baselineReport.parameters, {maxBatchSize: 1});
    assert.deepEqual(baselineReport.trialIndices, [1, 3]);
    assert.equal(baselineReport.meanTerminalCompletedPerSec, baselineReport.meanCommittedPerSec);
    assert.equal(baselineReport.meanConflictExhaustedPerSec, 0);
    assert.equal(baselineReport.meanConflictExhaustedRate, 0);
    assert.equal(typeof baselineReport.meanWorkloadDrainSec, 'number');
    assert.equal(baselineReport.totalTerminalCompleted, baselineReport.totalCommitted);
    assert.equal(baselineReport.totalConflictExhausted, 0);
    assert.equal(coalescedReport.strategyId, 'coalesced-batch-8');
    assert.deepEqual(coalescedReport.parameters, {maxBatchSize: 8});
    assert.deepEqual(coalescedReport.trialIndices, [2, 4]);
    assert.ok(coalescedReport.medianExecutionP50Ms < baselineReport.medianExecutionP50Ms);
    assert.ok(coalescedReport.medianLatencyP50Ms < baselineReport.medianLatencyP50Ms);
  });

  for (const [label, stopCase] of [
    ['an unresolved request in trial 2', {
      reason: 'unresolved_requests',
      workloadOverride: {unresolved: 1},
    }],
    ['an unreconciled final state in trial 2', {
      reason: 'final_state_unreconciled',
      workloadOverride: {finalStateStatus: 'mismatch'},
    }],
    ['a container restart during trial 2', {
      reason: 'product_changed',
      restartOnTrial2: true,
    }],
  ]) {
    it(`stop rule: ${label} stops the session immediately, tears down once, and records ` +
      'trials 3 and 4 as interrupted with the stop reason', async () => {
      const profile = researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {trials: 4});
      const manifest = buildComparativeCampaignManifest({
        campaignId: 'bench-stop-4',
        profile,
        targets: ['lagrange'],
      });
      const {deps, records, calls, headerInput} = createSessionHarness({
        manifest,
        workloadForTrial: ({trialIndex, semanticGate}) =>
          buildTrialWorkloadResult({
            campaignId: manifest.campaignId,
            trialIndex,
            semanticGate,
            ...(trialIndex === 2 && stopCase.workloadOverride ? stopCase.workloadOverride : {}),
          }),
        inspectForCall: stopCase.restartOnTrial2 ? ({callIndex, deployment}) => {
          // Call 1 = trial 1 settle, Call 2 = trial 1 post-window,
          // Call 3 = trial 2 settle, Call 4 = trial 2 post-window (container ctr-3 restarted):
          if (callIndex >= 4) {
            return arrayMap(deployment.identity.products, (p) =>
              p.containerId === 'ctr-3' ? {...p, startedAt: '2026-11-28T10:09:00.000Z'} : p,
            );
          }
          return structuredClone(deployment.identity.products);
        } : null,
      });

      const summary = await runComparativeCampaign({manifest, header: headerInput, deps});
      assert.notEqual(summary.exitCode, 0);
      assert.equal(calls.deploy.length, 1, 'must deploy once');
      assert.equal(calls.gate.length, 1, 'must run semantic gate once');
      assert.equal(calls.workload.length, 2, 'must stop executing workloads after trial 2');
      assert.deepEqual(calls.teardown, ['bench-stop-4-r002'], 'must tear down immediately on trial 2');

      const runRecords = records.slice(1);
      assert.equal(runRecords.length, 4, 'all 4 planned trials must be recorded');
      assert.equal(runRecords[0].execution.state, 'completed');
      assert.equal(runRecords[0].deployment.closure.status, CLOSURE_STATUS.KEPT);

      // Trial 2 tore down the deployment and recorded the stop reason:
      assert.equal(runRecords[1].deployment.closure.status, CLOSURE_STATUS.COMPLETE);
      assert.deepEqual(runRecords[1].sessionStop, {
        stopped: true,
        trialIndex: 2,
        reason: stopCase.reason,
      });

      // Trials 3 and 4 are unissued interrupted records naming the stop reason:
      for (const idx of [2, 3]) {
        const rec = runRecords[idx];
        assert.equal(rec.execution.state, 'interrupted');
        assert.equal(rec.execution.failure.code, `stopped_after_trial_2:${stopCase.reason}`);
        assert.equal(rec.execution.failure.reason, stopCase.reason);
        assert.equal(rec.execution.failure.stoppedAfterTrialIndex, 2);
        assert.equal(rec.observations, null);
        assert.equal(rec.deployment, null);
      }

      const report = summarizeResearchSession(records);
      assert.equal(report.trialCount, 4);
      assert.equal(report.stoppedReason, stopCase.reason);
    });
  }

  it('validates optional settle and strategy fields and rejects malformed ones', () => {
    const valid = buildFixtureRun({
      campaignId: 'bench-validate-session',
      targetId: 'lagrange',
      subkind: 'research',
      profileClass: 'research',
      workloadProfileId: 'scenario-a-research-v1',
    });
    valid.settle = {
      settledAt: '2026-11-28T10:00:10.000Z',
      trialIndex: 1,
      previousTrialAccounted: true,
      identityVerified: true,
      productQuiescence: {status: 'unavailable', reason: 'no-product-census-call'},
      strategy: {
        strategyId: 'fast-path-v1',
        parameters: {batchSize: 4},
        transitionKind: 'fresh-deployment',
        activatedAt: '2026-11-28T10:00:09.000Z',
      },
    };
    valid.strategy = valid.settle.strategy;
    valid.deployment.closure = {status: CLOSURE_STATUS.KEPT, unclosed: []};
    validateRunRecord(sealFixtureRun(valid));

    const badSettle = structuredClone(valid);
    badSettle.settle.trialIndex = 0;
    assert.throws(() => validateRunRecord(sealFixtureRun(badSettle)), /trialIndex/u);

    const badStrategy = structuredClone(valid);
    badStrategy.strategy = {strategyId: '', parameters: {}};
    assert.throws(() => validateRunRecord(sealFixtureRun(badStrategy)), /strategyId/u);

    const badQuiescence = structuredClone(valid);
    badQuiescence.settle.productQuiescence = {status: 'invalid-quiescence-state'};
    assert.throws(
      () => validateRunRecord(sealFixtureRun(badQuiescence)),
      /productQuiescence\.status/u,
    );
  });

  it('negative control (P2 #2): refuses unconfigured or unconfirmed strategy applicators and ' +
    'unsupported strategy IDs without running the trial or recording activation', async () => {
    const profile = researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {
      trials: 2,
      strategies: ['baseline', 'baseline'],
    });
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'bench-strat-neg-1',
      profile,
      targets: ['lagrange'],
    });

    // 1. Removing applyTrialStrategy from composition fails explicitly with
    //    STRATEGY_APPLICATOR_UNAVAILABLE before deployment or workload execution:
    const noApplicator = createSessionHarness({manifest});
    delete noApplicator.deps.applyTrialStrategy;
    await assert.rejects(
      () => runComparativeCampaign({
        manifest,
        header: noApplicator.headerInput,
        deps: noApplicator.deps,
      }),
      (err) => {
        assert.equal(err.code, STRATEGY_FAILURE_CODE.APPLICATOR_UNAVAILABLE);
        return true;
      },
    );
    assert.equal(noApplicator.calls.deploy.length, 0);
    assert.equal(noApplicator.calls.workload.length, 0);
    assert.equal(noApplicator.records.length, 0);

    // 2. Returning an unconfirmed result from applyTrialStrategy fails with
    //    STRATEGY_ACTIVATION_UNCONFIRMED, tears down the deployment, and records no activation:
    const unconfirmed = createSessionHarness({manifest});
    unconfirmed.deps.applyTrialStrategy = async () => ({
      activatedAt: '2026-11-28T10:00:05.000Z',
    });
    await assert.rejects(
      () => runComparativeCampaign({
        manifest,
        header: unconfirmed.headerInput,
        deps: unconfirmed.deps,
      }),
      (err) => {
        assert.equal(err.code, STRATEGY_FAILURE_CODE.ACTIVATION_UNCONFIRMED);
        return true;
      },
    );
    assert.equal(unconfirmed.calls.workload.length, 0);
    assert.equal(unconfirmed.records.length, 0);
    assert.equal(unconfirmed.calls.teardown.length, 1,
      'must tear down deployment when strategy confirmation fails on trial 1');

    // 3. Canonical production strategy applicator accepts baseline/default and refuses
    //    unsupported strategy IDs with STRATEGY_UNSUPPORTED without recording activation:
    const supportedCanon = createSessionHarness({manifest});
    supportedCanon.deps.applyTrialStrategy = createTrialStrategyApplicator({
      now: supportedCanon.deps.now,
    });
    const canonSummary = await runComparativeCampaign({
      manifest,
      header: supportedCanon.headerInput,
      deps: supportedCanon.deps,
    });
    assert.equal(canonSummary.exitCode, 0);
    const canonRuns = supportedCanon.records.slice(1);
    assert.equal(canonRuns.length, 2);
    assert.equal(canonRuns[0].strategy.applied, true);
    assert.equal(canonRuns[0].strategy.strategyId, 'baseline');
    assert.equal(canonRuns[0].strategy.transitionKind, STRATEGY_TRANSITION_KIND.FRESH_DEPLOYMENT);
    assert.equal(canonRuns[1].strategy.applied, true);
    assert.equal(canonRuns[1].strategy.strategyId, 'baseline');
    assert.equal(canonRuns[1].strategy.transitionKind, STRATEGY_TRANSITION_KIND.RETAINED_PROCESS);

    const unsupportedProfile = researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {
      trials: 2,
      strategies: ['baseline', 'unsupported-experimental-knob'],
    });
    const unsupportedManifest = buildComparativeCampaignManifest({
      campaignId: 'bench-strat-neg-2',
      profile: unsupportedProfile,
      targets: ['lagrange'],
    });
    const unsupported = createSessionHarness({manifest: unsupportedManifest});
    unsupported.deps.applyTrialStrategy = createTrialStrategyApplicator({
      now: unsupported.deps.now,
    });
    await assert.rejects(
      () => runComparativeCampaign({
        manifest: unsupportedManifest,
        header: unsupported.headerInput,
        deps: unsupported.deps,
      }),
      (err) => {
        assert.equal(err.code, STRATEGY_FAILURE_CODE.UNSUPPORTED);
        return true;
      },
    );
    assert.equal(unsupported.calls.workload.length, 1,
      'trial 2 workload must not run when trial 2 strategy is unsupported');
    assert.equal(unsupported.records.length, 2,
      'only header and trial 1 may be appended; trial 2 must not record activation');
    assert.equal(unsupported.calls.teardown.length, 1,
      'retained deployment from trial 1 must be torn down when trial 2 strategy fails');
  });

  it('exceptional exit cleanup owner (P2 #3): tears down a retained KEPT deployment when ' +
    'appendRecords or onRunComplete throws after trial 1 while preserving the original error',
  async () => {
    const profile = researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {trials: 3});
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'bench-cleanup-err',
      profile,
      targets: ['lagrange'],
    });

    // Case 1: onRunComplete throws after trial 1's intermediate KEPT record:
    const onCompleteHarness = createSessionHarness({manifest});
    onCompleteHarness.deps.onRunComplete = async (record, {trialIndex}) => {
      if (trialIndex === 1) {
        assert.equal(record.deployment.closure.status, CLOSURE_STATUS.KEPT);
        const err = new Error('ENOSPC: no space left on device during onRunComplete');
        err.code = 'ENOSPC';
        throw err;
      }
    };
    await assert.rejects(
      () => runComparativeCampaign({
        manifest,
        header: onCompleteHarness.headerInput,
        deps: onCompleteHarness.deps,
      }),
      (err) => {
        assert.equal(err.code, 'ENOSPC');
        assert.match(err.message, /no space left on device/u);
        assert.equal(err.cleanupClosure?.status, CLOSURE_STATUS.COMPLETE);
        assert.equal(err.cleanupError, undefined);
        return true;
      },
    );
    assert.equal(onCompleteHarness.calls.workload.length, 1);
    assert.deepEqual(onCompleteHarness.calls.teardown, ['bench-cleanup-err-r001'],
      'outer cleanup owner must tear down retained deployment before rejecting');

    // Case 2: appendRecords throws on trial 1 AND teardown itself also fails:
    // original append error is preserved and cleanupError is attached separately.
    const appendFailHarness = createSessionHarness({manifest});
    appendFailHarness.deps.appendRecords = async () => {
      const err = new Error('EIO: disk write failure appending trial 1');
      err.code = 'EIO';
      throw err;
    };
    appendFailHarness.deps.teardownRun = async (run) => {
      appendFailHarness.calls.teardown.push(run.runId);
      throw new Error('ssh teardown disconnected');
    };
    await assert.rejects(
      () => runComparativeCampaign({
        manifest,
        header: appendFailHarness.headerInput,
        deps: appendFailHarness.deps,
      }),
      (err) => {
        assert.equal(err.code, 'EIO');
        assert.match(err.message, /disk write failure/u);
        assert.equal(err.cleanupClosure?.status, CLOSURE_STATUS.INCOMPLETE);
        assert.match(err.cleanupError?.message ?? '', /ssh teardown disconnected/u);
        return true;
      },
    );
    assert.deepEqual(appendFailHarness.calls.teardown, ['bench-cleanup-err-r001']);
  });

  it('observable session lifecycle wiring (Section 9.4): records observeProductQuiescence ' +
    'statuses (quiescent, active, unavailable) and emits research-session-summary.json',
  async () => {
    const profile = researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {
      trials: 3,
      strategies: ['baseline', 'default', 'baseline'],
    });
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'bench-quiescence-3',
      profile,
      targets: ['lagrange'],
    });
    const {deps, records, headerInput} = createSessionHarness({manifest});
    deps.applyTrialStrategy = createTrialStrategyApplicator({now: deps.now});
    let queryCalls = 0;
    deps.observeProductQuiescence = createProductQuiescenceObserver({
      createQueryReader: () => async () => {
        queryCalls += 1;
        if (queryCalls === 1) return [];
        if (queryCalls === 2) return [{status: 'ACTIVE'}, {status: 'PREPARING'}];
        throw new Error('sql_transactions temporarily unreachable');
      },
    });
    const deployOrig = deps.deployRun;
    deps.deployRun = async (run, callOpts) => {
      const deployed = await deployOrig(run, callOpts);
      return {
        ...deployed,
        access: {connection: {user: 'postgres', password: 'pw', database: 'lagrange'}},
      };
    };

    const summary = await runComparativeCampaign({manifest, header: headerInput, deps});
    assert.equal(summary.exitCode, 0);
    const runRecords = records.slice(1);
    assert.equal(runRecords.length, 3);
    assert.deepEqual(runRecords[0].settle.productQuiescence, {
      status: PRODUCT_QUIESCENCE_STATUS.QUIESCENT,
      activeTransactions: 0,
      authority: 'non-authoritative',
      source: 'sql_transactions',
    });
    assert.deepEqual(runRecords[1].settle.productQuiescence, {
      status: PRODUCT_QUIESCENCE_STATUS.ACTIVE,
      activeTransactions: 2,
      authority: 'non-authoritative',
      source: 'sql_transactions',
    });
    assert.deepEqual(runRecords[2].settle.productQuiescence, {
      status: PRODUCT_QUIESCENCE_STATUS.UNAVAILABLE,
      reason: 'sql_transactions temporarily unreachable',
      source: 'sql_transactions',
    });
    for (const rec of runRecords) {
      validateRunRecord(rec);
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-session-summary-'));
    try {
      const rawRelPath = 'test-output/research-sessions/bench-quiescence-3/raw-observations.ndjson';
      const emitted = writeResearchSessionSummary({
        rootDir: tmpRoot,
        rawObservationsPath: rawRelPath,
        header: summary.header,
        records: summary.records,
        writeFileSync: fs.writeFileSync,
        mkdirSync: fs.mkdirSync,
      });
      assert.equal(
        emitted.sessionSummaryPath,
        path.join('test-output/research-sessions/bench-quiescence-3', 'research-session-summary.json'),
      );
      const onDisk = JSON.parse(
        fs.readFileSync(path.join(tmpRoot, emitted.sessionSummaryPath), 'utf8'),
      );
      assert.equal(onDisk.campaignId, 'bench-quiescence-3');
      assert.equal(onDisk.trialCount, 3);
      assert.equal(onDisk.completedTrialCount, 3);
      assert.equal(onDisk.byStrategy.length, 2);
    } finally {
      fs.rmSync(tmpRoot, {recursive: true, force: true});
    }
  });

  it('preserves single-run research, smoke, and capacity manifests and CLI dry-run options', () => {
    const singleResearch = buildComparativeCampaignManifest({
      campaignId: 'bench-single-r',
      profile: COMPARATIVE_RESEARCH_PROFILE,
      targets: ['lagrange'],
    });
    assert.equal(singleResearch.runs.length, 1);
    assert.equal(Object.hasOwn(singleResearch.runs[0], 'deploymentGroup'), false);
    assert.equal(singleResearch.runs[0].freshDeployment, true);

    const smoke = buildComparativeCampaignManifest({
      campaignId: 'bench-single-s',
      profile: COMPARATIVE_SMOKE_PROFILE,
      targets: ['lagrange', 'pg-single-primary'],
    });
    assert.equal(smoke.runs.length, 2);
    assert.ok(arrayEvery(smoke.runs, (r) => !Object.hasOwn(r, 'deploymentGroup') &&
      r.freshDeployment === true));

    const capacity = buildComparativeCampaignManifest({
      campaignId: 'bench-single-c',
      profile: COMPARATIVE_CAPACITY_PROFILE,
      targets: ['lagrange', 'pg-single-primary'],
    });
    assert.ok(capacity.runs.length > 2);
    assert.ok(arrayEvery(capacity.runs, (r) => !Object.hasOwn(r, 'deploymentGroup') &&
      r.freshDeployment === true));

    // CLI dry-run with --trials and --strategies:
    const cliRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--execution-target', 'gcp',
        '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
        '--targets', 'lagrange',
        '--profile', 'research',
        '--storage-root', '/srv/research',
        '--trials', '3',
        '--strategies', 's1,s2,s1',
        '--campaign-id', 'bench-cli-warm',
        '--lagrange-image', 'lagrange:0.0.0',
        '--dry-run',
      ],
      {cwd: REPO_ROOT, encoding: 'utf8'},
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.manifest.runs.length, 3);
    assert.deepEqual(
      arrayMap(parsed.manifest.runs, (r) => [
        r.deploymentGroup,
        r.trialIndex,
        r.freshDeployment,
        r.strategy.strategyId,
      ]),
      [
        ['bench-cli-warm-lagrange-g001', 1, true, 's1'],
        ['bench-cli-warm-lagrange-g001', 2, false, 's2'],
        ['bench-cli-warm-lagrange-g001', 3, false, 's1'],
      ],
    );

    // Refuses --trials on non-research profiles:
    const badCli = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--execution-target', 'gcp',
        '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
        '--profile', 'smoke',
        '--trials', '2',
        '--dry-run',
      ],
      {cwd: REPO_ROOT, encoding: 'utf8'},
    );
    assert.notEqual(badCli.status, 0);
    assert.match(badCli.stderr, /only for --profile research/u);
  });

  it('Section 5A: supports research load controls in researchProfileWithSession and CLI ' +
    '--dry-run, and refuses non-research profiles or non-divisible measuredOperations', () => {
    // 1. researchProfileWithSession with workers, measuredOperations, warmupOperationsPerWorker,
    //    offeredRatePerSec (both multi-trial session and single-trial non-session):
    const customSession = researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {
      trials: 2,
      strategies: ['baseline', 'coalesced'],
      offeredRatePerSec: 25,
      workers: 4,
      measuredOperations: 80,
      warmupOperationsPerWorker: 0,
    });
    assert.equal(customSession.offeredRatePerSec, 25);
    assert.equal(customSession.workload.workers, 4);
    assert.equal(customSession.workload.measurementOperationsPerWorker, 20);
    assert.equal(customSession.workload.warmupOperationsPerWorker, 0);
    assert.ok(Object.isFrozen(customSession.workload));

    const sessionManifest = buildComparativeCampaignManifest({
      campaignId: 'bench-load-session',
      profile: customSession,
      targets: ['lagrange'],
    });
    assert.equal(sessionManifest.runs.length, 2);
    assert.equal(sessionManifest.runs[0].offeredRatePerSec, 25);
    assert.equal(sessionManifest.plan.workload.workers, 4);
    assert.equal(sessionManifest.plan.workload.measurementOperationsPerWorker, 20);
    assert.equal(sessionManifest.plan.workload.warmupOperationsPerWorker, 0);

    // Single-trial (isSession === false) with aliases concurrency and sampleSize:
    const singleCustom = researchProfileWithSession({
      offeredRatePerSec: 12.5,
      concurrency: 5,
      sampleSize: 100,
      warmupOperationsPerWorker: 2,
    });
    assert.equal(singleCustom.offeredRatePerSec, 12.5);
    assert.equal(singleCustom.workload.workers, 5);
    assert.equal(singleCustom.workload.measurementOperationsPerWorker, 20);
    assert.equal(singleCustom.workload.warmupOperationsPerWorker, 2);
    const singleManifest = buildComparativeCampaignManifest({
      campaignId: 'bench-load-single',
      profile: singleCustom,
      targets: ['lagrange'],
    });
    assert.equal(singleManifest.runs.length, 1);
    assert.equal(Object.hasOwn(singleManifest.runs[0], 'deploymentGroup'), false);
    assert.equal(singleManifest.runs[0].offeredRatePerSec, 12.5);
    assert.equal(singleManifest.plan.workload.workers, 5);
    assert.equal(singleManifest.plan.workload.measurementOperationsPerWorker, 20);

    // Negative controls on researchProfileWithSession:
    assert.throws(
      () => researchProfileWithSession({offeredRatePerSec: 0}),
      /offeredRatePerSec must be a positive number/u,
    );
    assert.throws(
      () => researchProfileWithSession({workers: 0}),
      /workers must be an integer >= 1/u,
    );
    assert.throws(
      () => researchProfileWithSession({workers: 4, concurrency: 4}),
      /cannot specify both workers and concurrency/u,
    );
    assert.throws(
      () => researchProfileWithSession({workers: 4, measuredOperations: 50}),
      /measuredOperations \(50\) must be a multiple of workers \(4\)/u,
    );
    assert.throws(
      () => researchProfileWithSession({
        measuredOperations: 40,
        measurementOperationsPerWorker: 20,
      }),
      /cannot specify both measuredOperations and measurementOperationsPerWorker/u,
    );
    assert.throws(
      () => researchProfileWithSession({warmupOperationsPerWorker: -1}),
      /warmupOperationsPerWorker must be an integer >= 0/u,
    );

    // 2. CLI --dry-run with load control flags:
    const loadCli = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--execution-target', 'gcp',
        '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
        '--targets', 'lagrange',
        '--profile', 'research',
        '--storage-root', '/srv/research',
        '--trials', '2',
        '--offered-rate-per-sec', '20',
        '--workers', '4',
        '--measured-operations', '120',
        '--warmup-operations-per-worker', '3',
        '--campaign-id', 'bench-cli-load',
        '--lagrange-image', 'lagrange:0.0.0',
        '--dry-run',
      ],
      {cwd: REPO_ROOT, encoding: 'utf8'},
    );
    assert.equal(loadCli.status, 0, loadCli.stderr);
    const loadPlan = JSON.parse(loadCli.stdout);
    assert.equal(loadPlan.manifest.runs.length, 2);
    assert.equal(loadPlan.manifest.runs[0].offeredRatePerSec, 20);
    assert.equal(loadPlan.manifest.plan.workload.workers, 4);
    assert.equal(loadPlan.manifest.plan.workload.measurementOperationsPerWorker, 30);
    assert.equal(loadPlan.manifest.plan.workload.warmupOperationsPerWorker, 3);

    // 3. CLI negative control: refuses load control flags when --profile is not research:
    const nonResearchLoadCli = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--execution-target', 'gcp',
        '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
        '--profile', 'smoke',
        '--offered-rate-per-sec', '15',
        '--dry-run',
      ],
      {cwd: REPO_ROOT, encoding: 'utf8'},
    );
    assert.notEqual(nonResearchLoadCli.status, 0);
    assert.match(nonResearchLoadCli.stderr, /only for --profile research/u);

    // 4. CLI negative control: refuses non-divisible --measured-operations:
    const indivCli = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--execution-target', 'gcp',
        '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
        '--targets', 'lagrange',
        '--profile', 'research',
        '--storage-root', '/srv/research',
        '--workers', '4',
        '--measured-operations', '50',
        '--lagrange-image', 'lagrange:0.0.0',
        '--dry-run',
      ],
      {cwd: REPO_ROOT, encoding: 'utf8'},
    );
    assert.notEqual(indivCli.status, 0);
    assert.match(indivCli.stderr, /must be a multiple of workers/u);
  });

  it('Section 5B: collects pre/post-window server transaction telemetry across trials, joins ' +
    'samples to client new_order and payment requests, and summarizes phase, COMMIT sub-phase, ' +
    'metadata submission/persistence, and observer overhead per trial and strategy', async () => {
    const profile = researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {
      trials: 2, strategies: ['baseline', 'coalesced'],
      offeredRatePerSec: 10, workers: 2, measuredOperations: 20,
    });
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'bench-telem-2', profile, targets: ['lagrange'],
    });
    const KIND_SPEC = {
      new_order: {wCount: 13, rCount: 11, wMs: 26, rMs: 11, cMs: 20, pCount: 3, obs: 40, sMs: 6},
      payment: {wCount: 4, rCount: 0, wMs: 8, rMs: 0, cMs: 12, pCount: 2, obs: 24, sMs: 2},
    };
    function buildServerOperations(spec, factor) {
      const beginOp = {kind: 'BEGIN', startOffsetMs: 0,
        waitBehindOtherWorkMs: 0.2 * factor, runMs: 2 * factor, subPhases: []};
      const readOps = spec.rCount > 0 ? [{kind: 'READ', startOffsetMs: 2,
        waitBehindOtherWorkMs: 0.1 * factor, runMs: spec.rMs * factor, subPhases: []}] : [];
      const writeOp = {kind: 'WRITE', startOffsetMs: 5,
        waitBehindOtherWorkMs: 0.4 * factor, runMs: spec.wMs * factor, subPhases: []};
      const commitOp = {
        kind: 'COMMIT', startOffsetMs: 15, waitBehindOtherWorkMs: 0.3 * factor,
        runMs: spec.cMs * factor, commitUnattributedMs: 1 * factor,
        subPhases: [
          {phase: 'FREEZE', ms: 2 * factor}, {phase: 'PREPARE_FANOUT', ms: 6 * factor},
          {phase: 'PREPARED_STATUS', ms: 2 * factor}, {phase: 'DECISION', ms: 4 * factor},
          {phase: 'COMMIT_FANOUT', ms: 3 * factor}, {phase: 'SETTLEMENT', ms: 2 * factor},
        ],
      };
      return [beginOp, ...readOps, writeOp, commitOp];
    }
    function buildServerSample({seq, sessionId, kind, fast, startedAtMonotonicMs}) {
      const spec = KIND_SPEC[kind];
      const factor = fast ? 0.5 : 1.0;
      const totalMs = (2 + spec.wMs + spec.rMs + spec.cMs) * factor + 1.5;
      return {
        completionSequence: seq,
        identity: {sessionId, transactionId: `tx-${seq}`, transactionEpoch: 1},
        startedAtMonotonicMs, outcome: 'COMMITTED', participantCount: spec.pCount,
        operations: buildServerOperations(spec, factor), operationsOmittedCount: 0,
        writeStatementCount: spec.wCount, writeStatementsMs: spec.wMs * factor,
        readStatementCount: spec.rCount, readStatementsMs: spec.rMs * factor,
        metadata: {
          submissionCountByPurpose: {
            registration: 1, participantAdmission: fast ? 1 : spec.pCount,
            manifestFreeze: 1, preparing: 1, decisionAndCommitting: 1, settlement: 1,
          },
          persistMsByPurpose: {
            registration: 1.0 * factor, participantAdmission: spec.pCount * factor,
            manifestFreeze: 1.2 * factor, preparing: 1.1 * factor,
            decisionAndCommitting: 1.8 * factor, settlement: 0.9 * factor,
          },
          readbackCount: 0, skippedParticipantSetMutationCount: fast ? 2 : 0,
        },
        accounting: {totalMs, attributedMs: totalMs - 0.5,
          betweenOperationsMs: 0.3, unattributedMs: 0.2},
        observationCount: spec.obs,
        participantRequests: {state: 'measured', entries: []},
      };
    }
    function buildNodeTelemetryEnvelope({nodeId, sinceSeq, obsCount, commitObs, readbacks,
      samples, withoutEntries, buildMs = 0.3}) {
      return {
        status: 200,
        json: {
          schemaVersion: 1, nodeId, bootIncarnation: 7, answerBuildMs: buildMs,
          sinceSequence: sinceSeq,
          sections: {
            coordinator: {
              availability: {state: 'measured'}, telemetryEpoch: 1, observationCount: obsCount,
              observations: {'runMs.COMMIT': commitObs, 'metadataReadbackCount': {count: readbacks}},
              samples,
              withoutSample: {capacity: 128, droppedCount: 0, entries: withoutEntries},
            },
            delivery: {availability: {state: 'measured'}, telemetryEpoch: 1,
              observationCount: 50, observations: {}},
          },
        },
      };
    }

    let currentTrial = 0;
    const {deps, records, headerInput} = createSessionHarness({
      manifest,
      workloadForTrial: ({trialIndex, semanticGate}) => {
        currentTrial = trialIndex;
        const fast = trialIndex === 2;
        const res = buildTrialWorkloadResult({
          campaignId: manifest.campaignId, trialIndex, semanticGate,
          baseLatencyMs: fast ? 18 : 42,
        });
        res.observations.statementCatalog = [
          'BEGIN', 'SELECT price_cents FROM item WHERE item_id = $1',
          'UPDATE warehouse SET ytd_cents = ytd_cents + $1 WHERE id = $2', 'COMMIT',
        ];
        res.observations.requests.forEach((req, idx) => {
          const isNewOrder = idx % 2 === 0;
          req.operationKind = isNewOrder ? 'new_order' : 'payment';
          req.workerId = isNewOrder ? 1 : 2;
          req.serverConnectionId = isNewOrder ? 101 : 102;
          req.executionElapsedMs = (isNewOrder ? 50 : 30) * (fast ? 0.5 : 1);
          const att = req.attempts[0];
          att.serverConnectionId = req.serverConnectionId;
          att.sessionId = isNewOrder ? 'uuid-sess-worker-1' : 'uuid-sess-worker-2';
          att.transactionId = `tx-${trialIndex * 100 + 2 + idx}`;
          att.writeStatementCount = isNewOrder ? 13 : 4;
          att.readStatementCount = isNewOrder ? 11 : 0;
        });
        return res;
      },
    });

    let telemetryClock = 5000;
    const reqCountPerTrial =
      baseFixtureForCampaign(manifest.campaignId).observations.requests.length;
    const collectors = createTransactionTelemetryCollectors({
      now: () => {
        telemetryClock += 3;
        return telemetryClock;
      },
      fetchHttpJson: async ({address, url}) => {
        if (address === '10.0.0.3') return {status: 404, json: null};
        const sinceSeq = Number(new URL(url).searchParams.get('sinceSequence') || '0');
        const trialSeqBase = currentTrial * 100;
        if (address === '10.0.0.2') {
          return buildNodeTelemetryEnvelope({
            nodeId: 'node-2', sinceSeq, obsCount: 50 + currentTrial * 10,
            commitObs: {count: currentTrial, sumMs: currentTrial * 5}, readbacks: currentTrial,
            samples: {capacity: 512, firstRetainedSequence: 1, lastCompletionSequence: 0,
              droppedCount: 0, nextSinceSequence: 0, moreFollows: false, entries: []},
            withoutEntries: [], buildMs: 0.2,
          });
        }
        if (sinceSeq === 0) {
          const preLastSeq = (currentTrial + 1) * 100;
          return buildNodeTelemetryEnvelope({
            nodeId: 'node-1', sinceSeq: 0, obsCount: 100 + currentTrial * 200,
            commitObs: {count: currentTrial * 10, sumMs: currentTrial * 150},
            readbacks: currentTrial * 2,
            samples: {capacity: 512, firstRetainedSequence: 1, lastCompletionSequence: preLastSeq,
              droppedCount: 0, nextSinceSequence: preLastSeq, moreFollows: false, entries: []},
            withoutEntries: currentTrial > 0 ? [{completionSequence: 1}] : [],
          });
        }
        const fast = currentTrial === 2;
        const allWindowSamples = [
          buildServerSample({seq: trialSeqBase + 1, sessionId: 'uuid-sess-worker-1',
            kind: 'new_order', fast, startedAtMonotonicMs: 100}),
          ...Array.from({length: reqCountPerTrial}, (_v, idx) => buildServerSample({
            seq: trialSeqBase + 2 + idx,
            sessionId: idx % 2 === 0 ? 'uuid-sess-worker-1' : 'uuid-sess-worker-2',
            kind: idx % 2 === 0 ? 'new_order' : 'payment',
            fast, startedAtMonotonicMs: 200 + idx * 10,
          })),
        ];
        const lastSeq = allWindowSamples[allWindowSamples.length - 1].completionSequence;
        const splitIdx = Math.ceil(allWindowSamples.length / 2);
        const page1 = allWindowSamples.slice(0, splitIdx);
        const page2 = allWindowSamples.slice(splitIdx);
        const isFirstPostPage = sinceSeq < page1[page1.length - 1].completionSequence;
        const entries = isFirstPostPage ? page1 : page2;
        return buildNodeTelemetryEnvelope({
          nodeId: 'node-1', sinceSeq, obsCount: 100 + currentTrial * 200 + 180,
          commitObs: {count: currentTrial * 10 + allWindowSamples.length,
            sumMs: currentTrial * 150 + allWindowSamples.length * 16},
          readbacks: currentTrial * 2 + 1,
          samples: {capacity: 512, firstRetainedSequence: trialSeqBase + 1,
            lastCompletionSequence: lastSeq, droppedCount: 0,
            nextSinceSequence: entries[entries.length - 1].completionSequence,
            moreFollows: isFirstPostPage, entries},
          withoutEntries: [{completionSequence: currentTrial + 1}], buildMs: 0.4,
        });
      },
    });
    Object.assign(deps, collectors);

    const summary = await runComparativeCampaign({manifest, header: headerInput, deps});
    assert.equal(summary.exitCode, 0);
    const runRecords = records.slice(1);
    assert.equal(runRecords.length, 2);
    for (const rec of runRecords) {
      assert.equal(rec.observations.transactionTelemetry.status, 'measured');
      assert.equal(rec.observations.transactionTelemetry.pageCount, 3);
      assert.deepEqual(
        arrayMap(rec.observations.transactionTelemetry.nodes, (n) => n.state),
        ['ANSWERED', 'ANSWERED', 'UNAVAILABLE'],
      );
      validateRunRecord(rec);
    }

    const sessionReport = summarizeResearchSession(records);
    const [t1, t2] = sessionReport.trials;
    assert.equal(t1.executionLatencyByKind.new_order.p50, 50);
    assert.equal(t1.executionLatencyByKind.payment.p50, 30);
    assert.equal(t2.executionLatencyByKind.new_order.p50, 25);
    assert.equal(t2.executionLatencyByKind.payment.p50, 15);

    const tt1 = t1.transactionTelemetry;
    assert.equal(tt1.status, 'measured');
    assert.deepEqual(tt1.joinSummary, {
      totalClientAttempts: reqCountPerTrial, exactJoinedAttempts: reqCountPerTrial,
      ambiguousAttempts: 0, unmatchedAttempts: 0, joinedAttempts: reqCountPerTrial,
      joinedAttemptsByOutcome: {committed: reqCountPerTrial, rolledBack: 0},
      totalServerSamples: reqCountPerTrial + 1, warmupServerSamples: 1,
      measurementServerSamples: reqCountPerTrial, joinedRequests: reqCountPerTrial,
      exactJoinedRequests: reqCountPerTrial, ambiguousRequests: 0,
      unmatchedRequests: 0, withoutSampleCount: 1,
    });
    assert.ok(tt1.observerOverhead.totalAnswerBuildMs > 0);
    assert.ok(tt1.observerOverhead.totalObservationCountDelta > 0);
    assert.ok(tt1.observerOverhead.meanObservationsPerSample > 0);
    assert.ok(tt1.metadataSubmissionsPerCommittedTx.mean >
      t2.transactionTelemetry.metadataSubmissionsPerCommittedTx.mean);
    assert.equal(tt1.metadataSubmissionsPerCommittedTx.byPurposeMean.registration, 1);
    assert.equal(
      Object.hasOwn(tt1.metadataSubmissionsPerCommittedTx.byPurposeMean, 'statementOutcome'),
      false,
    );
    assert.ok(tt1.metadataPersistMsPerCommittedTx.meanTotalMs >
      t2.transactionTelemetry.metadataPersistMsPerCommittedTx.meanTotalMs);
    assert.equal(tt1.phaseTimingsMs.COMMIT.samples, reqCountPerTrial);
    assert.equal(tt1.commitSubPhaseTimingsMs.PREPARE_FANOUT.mean, 6);
    assert.equal(tt1.commitSubPhaseTimingsMs.PREPARE_FANOUT.meanPerCommitMs, 6);
    assert.equal(tt1.commitSubPhaseTimingsMs.ROLLBACK_FANOUT.meanPerCommitMs, 0);
    assert.equal(t2.transactionTelemetry.commitSubPhaseTimingsMs.PREPARE_FANOUT.mean, 3);
    assert.equal(tt1.commitSubPhaseTimingsMs.commitUnattributedMs.mean, 1);
    assert.equal(tt1.byOperationKind.new_order.executionLatencyMs.p50, 50);
    assert.equal(tt1.byOperationKind.payment.executionLatencyMs.p50, 30);
    assert.equal(tt1.byOperationKind.new_order.commitRunMsMean, 20);
    assert.equal(tt1.byOperationKind.payment.commitRunMsMean, 12);

    const [strat1, strat2] = sessionReport.byStrategy;
    assert.equal(strat1.transactionTelemetry.status, 'measured');
    assert.equal(strat1.transactionTelemetry.joinSummary.joinedRequests, reqCountPerTrial);
    assert.ok(
      strat2.transactionTelemetry.byOperationKind.new_order.commitRunMsMean <
        strat1.transactionTelemetry.byOperationKind.new_order.commitRunMsMean,
    );
    assert.equal(strat1.aggregationMethod, 'median-of-trial-percentiles');
    assert.ok(strat1.queueDelayLatencyMs);
    assert.ok(strat1.pooledExecutionLatencyMs);
    assert.ok(strat1.pooledEndToEndLatencyMs);
    assert.ok(strat1.pooledQueueDelayLatencyMs);
    assert.ok(strat1.clientStatementAndRetrySummary);
  });

  it('Repairs 1-4: captures sessionId/transactionId per attempt, joins retry attempts with ' +
    'zero heuristic mis-associations, normalizes COMMIT sub-phases, summarizes statement ' +
    'categories, and aligns telemetry window cursor', async () => {
    const listeners = [];
    let queryCount = 0;
    const registry = createBenchmarkConnectionRegistry();
    const factory = createTrackedPgClientFactory(() => ({
      processID: 42,
      connection: {
        on(ev, fn) {
          if (ev === 'parameterStatus') listeners.push(fn);
        },
        stream: {destroy() {}},
      },
      async connect() {},
      async query(sql) {
        queryCount += 1;
        if (sql === 'BEGIN') {
          for (const fn of listeners) {
            fn({parameterName: 'lagrange.session_id', parameterValue: 'sess-wire-1'});
            fn({parameterName: 'lagrange.transaction_id', parameterValue: `tx-wire-${queryCount}`});
          }
        }
        return {command: sql, rowCount: 1, rows: []};
      },
      async end() {},
    }), registry);
    const client = factory({host: '10.0.0.1', port: 5432});
    const outcomeAdapter = createBenchmarkOutcomeAdapter({
      async executeTransaction() {
        await client.query('BEGIN');
        await client.query('UPDATE district SET next_order_id = 2 WHERE warehouse_id = 1');
        await client.query('COMMIT');
        return {orderId: 2};
      },
    }, registry);
    const committed = await outcomeAdapter.executeTransaction({kind: 'new_order'});
    assert.equal(committed.attemptEvidence.sessionId, 'sess-wire-1');
    assert.equal(committed.attemptEvidence.transactionId, 'tx-wire-1');
    const attRec = buildBenchmarkAttemptRecord({
      ...committed.attemptEvidence, attemptNo: 1, startedMs: 10, endedMs: 30,
      outcome: OPERATION_OUTCOME.COMMITTED,
    });
    assert.equal(attRec.sessionId, 'sess-wire-1');
    assert.equal(attRec.transactionId, 'tx-wire-1');

    const catalog = [
      'BEGIN', 'UPDATE district SET next_order_id = $1 WHERE warehouse_id = $2',
      'SELECT quantity FROM stock WHERE warehouse_id = $1',
      'UPDATE stock SET quantity = $1 WHERE warehouse_id = $2',
      'UPDATE warehouse SET ytd_cents = ytd_cents + $1 WHERE id = $2', 'COMMIT', 'ROLLBACK',
    ];
    const samples = [
      {completionSequence: 1, identity: {sessionId: 's-1', transactionId: 'tx-A1'},
        startedAtMonotonicMs: 100, outcome: 'COMMITTED', writeStatementCount: 2,
        readStatementCount: 1, accounting: {totalMs: 40}, operations: [{
          kind: 'COMMIT', runMs: 10, commitUnattributedMs: 1,
          subPhases: [{phase: 'FREEZE', ms: 3}, {phase: 'COMMIT_FANOUT', ms: 6}],
        }]},
      {completionSequence: 2, identity: {sessionId: 's-1', transactionId: 'tx-B1'},
        startedAtMonotonicMs: 150, outcome: 'ROLLED_BACK', writeStatementCount: 1,
        readStatementCount: 0, accounting: {totalMs: 12},
        operations: [{kind: 'ROLLBACK', runMs: 2}]},
      {completionSequence: 3, identity: {sessionId: 's-1', transactionId: 'tx-B2'},
        startedAtMonotonicMs: 170, outcome: 'COMMITTED', writeStatementCount: 1,
        readStatementCount: 0, accounting: {totalMs: 20}, operations: [{
          kind: 'COMMIT', runMs: 6, commitUnattributedMs: 1,
          subPhases: [{phase: 'FREEZE', ms: 5}],
        }]},
    ];
    const buildCounterexampleObs = (withTxId) => ({
      statementCatalog: catalog,
      transactionTelemetry: {status: 'measured', samples, withoutSample: [], nodes: []},
      requests: [
        {opId: 'measurement:1:1', operationKind: 'new_order', outcome: OPERATION_OUTCOME.COMMITTED,
          executionElapsedMs: 40, attempts: [{
            attemptNo: 1, startedMs: 100, endedMs: 140, outcome: OPERATION_OUTCOME.COMMITTED,
            ...(withTxId ? {transactionId: 'tx-A1', sessionId: 's-1'} : {}),
            timeline: [[0, 100, 101, 'ok'], [1, 101, 115, 'ok'], [2, 115, 125, 'ok'],
              [3, 125, 130, 'ok'], [5, 130, 140, 'ok']],
          }]},
        {opId: 'measurement:1:2', operationKind: 'payment', outcome: OPERATION_OUTCOME.COMMITTED,
          executionElapsedMs: 35, attempts: [
            {attemptNo: 1, startedMs: 150, endedMs: 162,
              outcome: OPERATION_OUTCOME.SERIALIZATION_CONFLICT, sqlstate: '40001',
              ...(withTxId ? {transactionId: 'tx-B1', sessionId: 's-1'} : {}),
              timeline: [[0, 150, 151, 'ok'], [4, 151, 160, 'error'], [6, 160, 162, 'ok']]},
            {attemptNo: 2, startedMs: 170, endedMs: 185, outcome: OPERATION_OUTCOME.COMMITTED,
              ...(withTxId ? {transactionId: 'tx-B2', sessionId: 's-1'} : {}),
              timeline: [[0, 170, 171, 'ok'], [4, 171, 179, 'ok'], [5, 179, 185, 'ok']]},
          ]},
      ],
    });

    const exactObs = buildCounterexampleObs(true);
    const exactJoined = joinClientRequestsToServerTelemetry(exactObs);
    assert.equal(exactJoined.joinSummary.totalClientAttempts, 3);
    assert.equal(exactJoined.joinSummary.exactJoinedAttempts, 3);
    assert.equal(exactJoined.joinSummary.ambiguousAttempts, 0);
    assert.equal(exactJoined.joinSummary.joinedRequests, 2);
    assert.deepEqual(
      exactJoined.joinSummary.joinedAttemptsByOutcome, {committed: 2, rolledBack: 1},
    );
    assert.deepEqual(
      arrayMap(exactJoined.joinedPairs,
        (p) => [p.candidate.attemptKey, p.sample.identity.transactionId]),
      [['measurement:1:1#1', 'tx-A1'], ['measurement:1:2#1', 'tx-B1'],
        ['measurement:1:2#2', 'tx-B2']],
    );
    const exactSummary = summarizeTrialTransactionTelemetry(exactObs);
    assert.equal(exactSummary.byOperationKind.payment.rolledBackAttemptsCount, 1);
    assert.equal(exactSummary.byOperationKind.payment.rolledBackServerTotalMsMean, 12);
    assert.equal(exactSummary.commitSubPhaseTimingsMs.COMMIT_FANOUT.whenEntered.mean, 6);
    assert.equal(exactSummary.commitSubPhaseTimingsMs.COMMIT_FANOUT.meanPerCommitMs, 3);
    const sumPerCommit = COMMIT_SUB_PHASE_KEYS.reduce(
      (s, k) => s + (exactSummary.commitSubPhaseTimingsMs[k].meanPerCommitMs ?? 0), 0);
    assert.equal(Number(sumPerCommit.toFixed(3)), exactSummary.phaseTimingsMs.COMMIT.runMs.mean);

    const unannotatedJoined = joinClientRequestsToServerTelemetry(buildCounterexampleObs(false));
    assert.equal(unannotatedJoined.joinSummary.exactJoinedAttempts, 0);
    assert.equal(unannotatedJoined.joinSummary.ambiguousAttempts, 3);
    assert.equal(unannotatedJoined.joinedPairs.length, 0);

    const alignedPre = await captureWindowAlignedPreMeasurementCursor(['10.0.0.1'], {
      fetchTelemetryHttpJson: async ({url}) => stringIncludes(url, '/services') ?
        {status: 200, json: {diagnostics: {resources: {
          latest: {process: {sampleIntervalMs: 5}},
        }}}} :
        {status: 200, json: {nodeId: 'node-1', bootIncarnation: 1, sinceSequence: 0, sections: {
          coordinator: {availability: {state: 'measured'}, telemetryEpoch: 1, samples: {
            lastCompletionSequence: 42, droppedCount: 0, moreFollows: false,
            nextSinceSequence: 42, entries: [],
          }},
          delivery: {availability: {state: 'measured'}, telemetryEpoch: 1},
        }}},
    });
    const alignedWindow = await captureWindowAlignedPostMeasurementDiagnostics(alignedPre, {
      fetchTelemetryHttpJson: async () => ({status: 200, json: {diagnostics: {resources: {
        latest: {sampleId: 9, process: {sampleIntervalMs: 82800, eventLoopDelayMs: 4.5,
          eventLoopUtilizationPercent: 61.2, mainThreadCpuPercent: 58.1}},
      }}}}),
    });
    assert.equal(alignedWindow.preMeasurementNodes[0].sinceSequence, 42);
    assert.equal(
      alignedWindow.postMeasurementResourceDiagnostics['10.0.0.1'].sampleIntervalMs,
      82800,
    );
  });
});
