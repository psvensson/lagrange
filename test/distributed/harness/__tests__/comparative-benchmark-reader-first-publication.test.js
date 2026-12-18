// Comprehensive tests for Wave 2C: reader-first comparative benchmark
// publication, canonical headline view model, accessible SVGs, matching HTML,
// cohort coexistence visibility, negative comparability falsifiers, and the
// scratch-invalidation falsifier through the entire recomputation chain.
//
// All populated fixtures run strictly inside isolated temp directories; the
// committed data/tidb-comparison store is read-only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  ADMISSION_REASON,
  CAPACITY_BOUND_KIND,
  CLAIM_CELL_STATUS,
} from '../benchmark-claim-admission.js';
import {appendInvalidationEntries} from '../benchmark-invalidation-ledger.js';
import {FAILURE_CLASS, OPERATION_OUTCOME} from '../benchmark-operation-outcome.js';
import {
  buildFixtureHeader,
  buildFixtureRun,
  sealFixtureRun,
  setFixtureRequestOutcome,
} from '../comparative-benchmark-fixtures.js';
import {writeFixtureRoot} from '../comparative-benchmark-publication-fixtures.js';
import {
  AVAILABILITY_SCOPE,
  ESTIMATOR_PAIRED_MEDIAN,
  HEADLINE_STATE,
  RATIO_DIRECTION,
  buildComparativeHeadlineViewModel,
  computeDirectionalRatio,
} from '../comparative-headline-view-model.js';
import {writeComparativeLandingArtifacts} from '../comparative-landing-page.js';
import {buildCoverageManifest} from '../comparative-coverage-manifest.js';
import {regenerateAllBenchmarkArtifactsFromAdmitted} from '../raw-observation-campaign-specs.js';
import {recomputeComparativeBenchmarks} from
  '../../../../scripts/checks/comparative-benchmark-recompute.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const RAW_FILE = 'data/tidb-comparison/raw-observations.ndjson';
const LEDGER_FILE = 'data/tidb-comparison/invalidations.ndjson';
const MATRIX_FILE = 'data/tidb-comparison/multi-system-matrix.json';
const UTF8 = 'utf8';

function withTempRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-first-pub-'));
  return Promise.resolve()
    .then(() => fn(root))
    .finally(() => fs.rmSync(root, {recursive: true, force: true}));
}

function buildSloCapacityRun({
  campaignId,
  targetId = 'lagrange',
  offeredRatePerSec,
  repetition,
  latencyMs = 15,
  queueDelayMs = 2,
  drainOverrunMs = 10,
  windowScaleFactor = 1,
  errorCount = 0,
  requestCount = 120,
  slo = {p99Ms: 100, maxErrorRate: 0.01},
}) {
  const run = buildFixtureRun({
    campaignId,
    targetId,
    subkind: 'main',
    offeredRatePerSec,
    repetition,
    latencyMs,
    requestCount,
  });
  run.plan.slo = slo;
  for (let i = 0; i < run.observations.requests.length; i += 1) {
    const req = run.observations.requests[i];
    req.queueDelayMs = queueDelayMs;
    req.executionStartedAtMs = req.intendedStartMs + queueDelayMs;
    req.completedAtMs = req.intendedStartMs + latencyMs;
    if (i < errorCount) {
      setFixtureRequestOutcome(
        req, OPERATION_OUTCOME.TERMINAL_FAILURE, FAILURE_CLASS.PRODUCT_ERROR,
      );
    }
  }
  const baseScheduled = Math.round((requestCount * 1000) / offeredRatePerSec);
  const scaledScheduled = Math.round(baseScheduled * windowScaleFactor);
  run.observations.window.scheduledMs = scaledScheduled;
  run.observations.window.drainOverrunMs = drainOverrunMs;
  run.observations.window.drainMs = scaledScheduled + drainOverrunMs;
  return sealFixtureRun(run);
}

function readPublishedSurface(root) {
  return {
    matrix: JSON.parse(fs.readFileSync(path.join(root, MATRIX_FILE), UTF8)),
    readme: fs.readFileSync(path.join(root, 'docs/benchmarks/README.md'), UTF8),
    html: fs.readFileSync(path.join(root, 'docs/benchmarks/index.html'), UTF8),
    svg: fs.readFileSync(path.join(root, 'docs/benchmarks/comparative-overview.svg'), UTF8),
    setupSvg: fs.readFileSync(
      path.join(root, 'docs/benchmarks/scenario-setup-time-breakdown.svg'), UTF8,
    ),
  };
}

function buildEmptyBaseMatrix() {
  const manifest = buildCoverageManifest();
  const emptyCell = (claim) => ({
    claimKey: claim.claimKey,
    claimKind: claim.claimKind,
    status: CLAIM_CELL_STATUS.NOT_MEASURED,
    reasons: [ADMISSION_REASON.NO_OBSERVATION],
    defectIds: [],
    evidence: {runIds: [], rawObservationsDigests: [], forensic: []},
    metrics: null,
  });
  return {
    schema: 'lagrange-multi-system-comparative-matrix/v2',
    coverageManifestId: manifest.manifestId,
    sufficiencyRuleId: 'comparative-capacity-sufficiency-v1',
    statusVocabulary: Object.values(CLAIM_CELL_STATUS),
    sources: [{path: RAW_FILE, sha256: 'sha256:fixture'}],
    withdrawal: {
      ledgerEntries: 0, entriesWithDefectIds: 0, entriesWithRecordIds: 0,
      historyRecords: 0, historyRecordsWithoutEntry: 0,
      admissionRule: ADMISSION_REASON.FORENSIC_RECORD,
    },
    targets: arrayMap(manifest.targets, (t) => ({
      targetId: t.targetId,
      label: t.label,
      advertisedLabel: t.advertisedLabel,
      category: t.category,
      detailPageMd: `${t.detailPagePrefix}.md`,
      detailPageHtml: `${t.detailPagePrefix}.html`,
      claims: Object.fromEntries(arrayMap(
        Object.entries(manifest.targetClaims.get(t.targetId)),
        ([col, cl]) => [col, emptyCell(cl)],
      )),
    })),
    experiments: arrayMap(manifest.experiments, (exp) => ({
      experimentId: exp.experimentId,
      title: exp.title,
      columns: exp.columns,
      rows: arrayMap(exp.rows, (r) => ({
        rowId: r.rowId,
        label: r.label,
        cells: Object.fromEntries(
          arrayMap(Object.entries(r.cells), ([col, cl]) => [col, emptyCell(cl)]),
        ),
      })),
    })),
  };
}

const SYNTHETIC_DEFAULTS = Object.freeze({
  campaignId: 'camp-b',
  profileId: 'prof-b',
  claimColumn: 'scenarioB/one-remote-stage',
  profileClass: 'capacity',
  startedAt: '2026-12-01T10:00:00.000Z',
  completeComparable: true,
  cellStatus: CLAIM_CELL_STATUS.VALID_OBSERVED,
  cellReasons: [],
  executionTarget: 'gcp',
  manifestDigest: `sha256:${'a'.repeat(64)}`,
  harnessGitCommit: '1'.repeat(40),
  semanticProfileId: 'scenario-b-risk-decision-semantic-v1',
  budgetScope: '7-node-rf3-e2-standard-4',
  unit: 'decisions/s',
  rate: 20,
  committedPerSec: 20,
  p50: 8,
  p95: 16,
  p99: 24,
  samples: 120,
  reps: [1, 2],
  observedTargets: ['lagrange', 'tidb-tikv'],
  capacityBoundKind: CAPACITY_BOUND_KIND.BOUNDED_CEILING,
  runExtras: {},
});

function buildSyntheticCapacity(cfg) {
  const noSlo = cfg.capacityBoundKind === CAPACITY_BOUND_KIND.NO_ELIGIBLE_RATE ||
    cfg.capacityBoundKind === CAPACITY_BOUND_KIND.SLO_NOT_PREREGISTERED;
  const sloEligible = noSlo ? null : {
    offeredRatePerSec: cfg.rate,
    observedCommittedPerSec: {
      min: cfg.committedPerSec, max: cfg.committedPerSec, mean: cfg.committedPerSec,
    },
    observedMaxP99Ms: cfg.p99,
    observedMaxErrorRate: 0,
  };
  const sloObj = cfg.capacityBoundKind === CAPACITY_BOUND_KIND.SLO_NOT_PREREGISTERED ?
    null : {p99Ms: 100, maxErrorRate: 0.01};
  return {
    byRate: [{
      offeredRatePerSec: cfg.rate,
      repetitions: cfg.reps.length,
      committedPerSec: {
        min: cfg.committedPerSec - 0.5, max: cfg.committedPerSec + 0.5, mean: cfg.committedPerSec,
      },
      rateDenominators: {
        windowBasis: 'max(scheduledMs,drainMs)',
        offered: cfg.samples * cfg.reps.length,
        issued: cfg.samples * cfg.reps.length,
        committed: cfg.samples * cfg.reps.length,
        conflictExhausted: 0,
      },
    }],
    sloEligible,
    capacityBoundKind: cfg.capacityBoundKind,
    sloEvaluation: {
      ruleId: 'comparative-capacity-slo-sustainability-v1',
      slo: sloObj,
      highestTestedRatePerSec: cfg.rate,
      firstFailingHigherRatePerSec:
        cfg.capacityBoundKind === CAPACITY_BOUND_KIND.BOUNDED_CEILING ? cfg.rate * 2 : null,
      byRate: [{
        offeredRatePerSec: cfg.rate,
        eligible: !noSlo,
        reasons: noSlo ? [cfg.capacityBoundKind === CAPACITY_BOUND_KIND.SLO_NOT_PREREGISTERED ?
          'slo_not_preregistered' : 'p99_exceeds_slo'] : [],
        observedMaxP99Ms: cfg.p99,
        observedMaxErrorRate: 0,
      }],
    },
  };
}

function makeSyntheticCohortEntry(overrides) {
  const cfg = {...SYNTHETIC_DEFAULTS, ...overrides};
  const makeRun = (rep) => ({
    runId: `${cfg.campaignId}-${cfg.targetId}-r${rep}`,
    offeredRatePerSec: cfg.rate,
    repetition: rep,
    committedPerSec: cfg.committedPerSec + (rep === 1 ? -0.5 : 0.5),
    terminalCompletedPerSec: cfg.committedPerSec + (rep === 1 ? -0.5 : 0.5),
    errorRate: 0,
    latencyMs: {samples: cfg.samples, p50: cfg.p50, p95: cfg.p95, p99: cfg.p99},
    queueDelayMs: {samples: cfg.samples, p50: 1, p95: 2, p99: 3},
    drainMs: 6000,
    drainOverrunMs: 10,
    accounting: {
      offered: cfg.samples, issued: cfg.samples, committed: cfg.samples,
      conflictExhausted: 0, unresolved: 0, unissued: 0,
    },
    ...cfg.runExtras,
  });
  return {
    targetId: cfg.targetId,
    claimColumn: cfg.claimColumn,
    cohortKey: overrides.cohortKey !== undefined ?
      overrides.cohortKey : `${cfg.campaignId}::${cfg.profileId}`,
    campaignId: cfg.campaignId,
    profileId: cfg.profileId,
    profileClass: cfg.profileClass,
    startedAt: cfg.startedAt,
    completeComparable: cfg.completeComparable,
    crossArmComparability: overrides.crossArmComparability || {
      campaignId: cfg.campaignId,
      comparable: true,
      reasons: [],
      observedTargets: cfg.observedTargets,
      expectedTargets: cfg.observedTargets,
    },
    cellStatus: cfg.cellStatus,
    cellReasons: cfg.cellReasons,
    evidenceRunIds: arrayMap(cfg.reps, (rep) => `${cfg.campaignId}-${cfg.targetId}-r${rep}`),
    observedIdentity: {
      reportedVersion: '0.4.2', productRevision: 'abc123456', harnessGitCommit: '1'.repeat(40),
    },
    executionTarget: cfg.executionTarget,
    manifestDigest: cfg.manifestDigest,
    harnessGitCommit: cfg.harnessGitCommit,
    workloadProfileId: cfg.profileId,
    semanticProfileId: cfg.semanticProfileId,
    budgetScope: cfg.budgetScope,
    unit: cfg.unit,
    capacity: overrides.capacity === null ? null : buildSyntheticCapacity(cfg),
    runs: overrides.runs !== undefined ? overrides.runs : arrayMap(cfg.reps, makeRun),
  };
}

describe('reader-first comparative benchmark publication', () => {
  it('1. renders admitted paired Scenario A cohort across MD, HTML, and SVG with exact ratios, bounds, provenance, and accessibility', async () => {
    await withTempRoot(async (root) => {
      const campaignId = 'camp-scen-a-paired-01';
      const header = {
        ...buildFixtureHeader({
          campaignId,
          targetIds: ['lagrange', 'tidb-tikv', 'pg-single-primary'],
        }),
        startedAt: '2026-12-01T12:00:00.000Z',
      };
      // Lagrange: passes at 20/s (20ms), misses p99 SLO at 50/s (180ms) -> bounded_ceiling!
      // TiDB: passes at 20/s (10ms) and 50/s (35ms) -> lower_bound!
      // PG single primary: passes at 20/s (6ms) and 50/s (12ms) -> lower_bound (kept distinct as single-primary)!
      const runs = [
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1, latencyMs: 20}),
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 20, repetition: 2, latencyMs: 24}),
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 50, repetition: 1, latencyMs: 180}),
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 50, repetition: 2, latencyMs: 190}),
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1, latencyMs: 10}),
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 2, latencyMs: 12}),
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 50, repetition: 1, latencyMs: 35}),
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 50, repetition: 2, latencyMs: 38}),
        buildSloCapacityRun({campaignId, targetId: 'pg-single-primary', offeredRatePerSec: 20, repetition: 1, latencyMs: 6}),
        buildSloCapacityRun({campaignId, targetId: 'pg-single-primary', offeredRatePerSec: 20, repetition: 2, latencyMs: 8}),
        buildSloCapacityRun({campaignId, targetId: 'pg-single-primary', offeredRatePerSec: 50, repetition: 1, latencyMs: 12}),
        buildSloCapacityRun({campaignId, targetId: 'pg-single-primary', offeredRatePerSec: 50, repetition: 2, latencyMs: 14}),
      ];
      writeFixtureRoot(root, {rawRecords: [header, ...runs]});
      await regenerateAllBenchmarkArtifactsFromAdmitted(root);

      const {matrix, readme, html, svg, setupSvg} = readPublishedSurface(root);
      const vm = buildComparativeHeadlineViewModel(matrix);
      assert.equal(vm.estimator, ESTIMATOR_PAIRED_MEDIAN);
      assert.equal(vm.scenarioA.state, HEADLINE_STATE.BOUNDED_CEILING);
      assert.equal(vm.scenarioA.cohort.campaignId, campaignId);
      assert.equal(vm.scenarioA.arms.length, 3);

      const lagArm = arrayFind(vm.scenarioA.arms, (a) => a.targetId === 'lagrange');
      const tidbArm = arrayFind(vm.scenarioA.arms, (a) => a.targetId === 'tidb-tikv');
      const pgArm = arrayFind(vm.scenarioA.arms, (a) => a.targetId === 'pg-single-primary');
      assert.equal(lagArm.capacityBoundKind, HEADLINE_STATE.BOUNDED_CEILING);
      assert.equal(tidbArm.capacityBoundKind, HEADLINE_STATE.LOWER_BOUND);
      assert.equal(pgArm.availabilityScope, AVAILABILITY_SCOPE.SINGLE_PRIMARY);
      assert.equal(tidbArm.availabilityScope, AVAILABILITY_SCOPE.HA_RF3);
      assert.equal(lagArm.observedAtMatchedRate.p99Qualified, true);
      assert.equal(lagArm.observedAtMatchedRate.nRuns, 2);
      assert.equal(lagArm.observedAtMatchedRate.committedTotal, 240);
      assert.equal(lagArm.sustainableThroughput.estimator, ESTIMATOR_PAIRED_MEDIAN);
      assert.equal(typeof lagArm.sustainableThroughput.iqr, 'number');
      assert.equal(lagArm.sustainableThroughput.unit, 'tx/s');
      assert.equal(lagArm.sustainableThroughput.denominators.windowBasis, 'max(scheduledMs,drainMs)');

      // Exact directional ratios: throughput L/C (20/50 ~ 0.40x) and latency C/L (11/22 = 0.50x)
      const vsTidb = arrayFind(vm.scenarioA.comparisons, (c) => c.comparatorTargetId === 'tidb-tikv');
      assert.equal(vsTidb.comparable, true);
      assert.equal(vsTidb.sustainableThroughputRatio.status, 'available');
      assert.equal(vsTidb.sustainableThroughputRatio.direction, RATIO_DIRECTION.HIGHER_IS_BETTER);
      assert.equal(vsTidb.sustainableThroughputRatio.boundQualification, 'lower_bound_not_saturated');
      assert.equal(vsTidb.sustainableThroughputRatio.favorsLagrange, false);
      assert.equal(vsTidb.p95LatencyRatio.status, 'available');
      assert.equal(vsTidb.p95LatencyRatio.direction, RATIO_DIRECTION.LOWER_IS_BETTER);
      assert.equal(vsTidb.p95LatencyRatio.ratio, 0.5);
      assert.equal(vsTidb.p95LatencyRatio.display, '0.50x');
      assert.equal(vsTidb.p99LatencyRatio.status, 'available');

      // Reader-first placement & MD/HTML/SVG numerical consistency
      const svgEmbedPos = stringIndexOf(readme, '![Comparative benchmark headline overview](comparative-overview.svg)');
      const headlinePos = stringIndexOf(readme, '## Scenario A headline (Conventional OLTP)');
      const matrixPos = stringIndexOf(readme, '## Advertised configurations');
      assert.ok(svgEmbedPos > 0 && headlinePos > svgEmbedPos && matrixPos > headlinePos,
        'overview SVG and headlines must appear above the full advertised status matrix');
      for (const expected of [
        campaignId,
        vsTidb.sustainableThroughputRatio.display,
        vsTidb.p95LatencyRatio.display,
        'lower bound',
        'bounded ceiling',
        'Single primary',
        'HA (RF=3)',
      ]) {
        assert.equal(stringIncludes(readme, expected), true, `README includes ${expected}`);
        assert.equal(stringIncludes(html, expected), true, `HTML includes ${expected}`);
      }
      assert.equal(stringIncludes(svg, campaignId), true);
      assert.equal(stringIncludes(svg, vsTidb.sustainableThroughputRatio.display), true);
      assert.equal(stringIncludes(svg, '[lower_bound_not_saturated]'), true);
      assert.equal(stringIncludes(svg, '[Single primary]'), true);
      assert.equal(stringIncludes(svg, '[HA (RF=3)]'), true);
      assert.equal(stringIncludes(svg, vsTidb.p95LatencyRatio.display), true);
      assert.equal(stringIncludes(svg, 'stroke:var(--bar-miss-stroke)'), true);
      assert.equal(stringIncludes(svg, '--bar-miss-stroke:#c2410c'), true);
      assert.equal(stringIncludes(svg, '--bar-miss-stroke:#f0883e'), true);
      assert.equal(stringIncludes(svg, 'role="img"'), true);
      assert.equal(stringIncludes(svg, 'aria-labelledby="svg-title svg-desc"'), true);
      assert.equal(stringIncludes(svg, '<title id="svg-title">'), true);
      assert.equal(stringIncludes(svg, '<desc id="svg-desc">'), true);
      assert.equal(stringIncludes(svg, 'prefers-color-scheme:dark'), true);
      assert.equal(stringIncludes(setupSvg, 'role="img"'), true);

      // HTML parity: embeds both SVGs, dark-mode WCAG status CSS vars, and sibling links
      assert.equal(stringIncludes(html, '<img src="comparative-overview.svg"'), true);
      assert.equal(stringIncludes(html, '<img src="scenario-setup-time-breakdown.svg"'), true);
      assert.equal(stringIncludes(html, 'href="postgresql-comparison-progress.html"'), true);
      assert.equal(stringIncludes(html, 'href="tidb-reference-scenarios.md"'), true);
      for (const cssToken of [
        '--st-blocked:#d2a8ff',
        '--st-invalid:#ff7b72',
        '--st-unsupported:#a5b4c4',
        '--st-research:#a5b4c4',
        '.blocked{color:var(--st-blocked)}',
      ]) {
        assert.equal(stringIncludes(html, cssToken), true, `HTML dark-mode CSS includes ${cssToken}`);
      }

      // Recompute passes 100% deterministically
      const recompute = await recomputeComparativeBenchmarks(root);
      assert.equal(recompute.ok, true, recompute.difference || 'recompute ok');
    });
  });

  it('2. renders SLO miss (no_eligible_rate), Scenario B telemetry (wire bytes/parallelism/RTT/cost), and tail-unqualified p99 honestly', async () => {
    await withTempRoot(async (root) => {
      // Part A: real Scenario A SLO miss where Lagrange fails every tested rate
      const campaignId = 'camp-slo-miss-01';
      const header = {
        ...buildFixtureHeader({campaignId, targetIds: ['lagrange', 'tidb-tikv']}),
        startedAt: '2026-12-01T13:00:00.000Z',
      };
      const runs = [
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1, latencyMs: 180, errorCount: 6}),
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 20, repetition: 2, latencyMs: 190, errorCount: 6}),
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1, latencyMs: 15}),
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 2, latencyMs: 17}),
      ];
      writeFixtureRoot(root, {rawRecords: [header, ...runs]});
      await regenerateAllBenchmarkArtifactsFromAdmitted(root);
      const {matrix, readme, html, svg} = readPublishedSurface(root);
      const vmMiss = buildComparativeHeadlineViewModel(matrix);
      assert.equal(vmMiss.scenarioA.state, HEADLINE_STATE.NO_ELIGIBLE_RATE);
      assert.equal(vmMiss.scenarioA.lagrangeArm.sustainableThroughput, null);
      assert.ok(vmMiss.scenarioA.lagrangeArm.observedAtMatchedRate.committedPerSec.median > 0,
        'observed throughput stays visible separately when SLO is missed');
      assert.ok(arrayIncludes(vmMiss.scenarioA.lagrangeArm.sloFailureReasons, 'p99_exceeds_slo'));
      assert.equal(
        vmMiss.scenarioA.comparisons[0].sustainableThroughputRatio.reason,
        'slo_miss_no_eligible_rate',
      );
      assert.equal(vmMiss.scenarioA.comparisons[0].sustainableThroughputRatio.ratio, null);
      assert.equal(stringIncludes(readme, 'No demonstrated SLO-eligible rate'), true);
      assert.equal(stringIncludes(html, 'No demonstrated SLO-eligible rate'), true);
      assert.equal(stringIncludes(svg, 'No SLO-eligible rate'), true);

      // Part B: Scenario B complete comparable cohort with measured wire bytes, parallelism, RTT, and cost
      const bMatrix = buildEmptyBaseMatrix();
      bMatrix.headlineContext = {
        latestObservedAt: '2026-12-01T14:00:00.000Z',
        observedHarnessCommits: ['1'.repeat(40)],
        cohortsByScenario: {
          scenarioA: [],
          scenarioB: [
            makeSyntheticCohortEntry({
              targetId: 'lagrange',
              campaignId: 'camp-scen-b-01',
              committedPerSec: 40,
              p50: 12,
              p95: 25,
              p99: 40,
              capacityBoundKind: CAPACITY_BOUND_KIND.LOWER_BOUND,
              runExtras: {
                wireBytesSource: 'measured-transport-counters',
                wireBytesPerDecision: 640,
                observedMaxParallelism: 4,
                overlappingExecutionProven: true,
                observedRttMedianMs: 1.5,
                observedStages: 4,
                costPerMillionDecisionsUsd: 2.5,
                costBasis: 'gcp-observed-vm-hours',
              },
            }),
            makeSyntheticCohortEntry({
              targetId: 'tidb-tikv',
              campaignId: 'camp-scen-b-01',
              committedPerSec: 20,
              p50: 24,
              p95: 50,
              p99: 80,
              capacityBoundKind: CAPACITY_BOUND_KIND.BOUNDED_CEILING,
              runExtras: {
                wireBytesSource: 'measured-transport-counters',
                wireBytesPerDecision: 1920,
                observedMaxParallelism: 1,
                overlappingExecutionProven: false,
                observedRttMedianMs: 1.5,
                observedStages: 4,
                costPerMillionDecisionsUsd: 5.0,
                costBasis: 'gcp-observed-vm-hours',
              },
            }),
          ],
        },
      };
      const vmB = buildComparativeHeadlineViewModel(bMatrix);
      assert.equal(vmB.scenarioB.state, HEADLINE_STATE.LOWER_BOUND);
      const compB = vmB.scenarioB.comparisons[0];
      assert.equal(compB.comparable, true);
      assert.equal(compB.sustainableThroughputRatio.ratio, 2);
      assert.equal(compB.sustainableThroughputRatio.display, '2.00x');
      assert.equal(compB.sustainableThroughputRatio.favorsLagrange, true);
      assert.equal(compB.p95LatencyRatio.ratio, 2);
      assert.equal(compB.wireBytesRatio.ratio, 3);
      assert.equal(compB.wireBytesRatio.display, '3.00x');
      assert.equal(compB.costRatio.ratio, 2);

      const renderedB = await writeComparativeLandingArtifacts({
        matrix: bMatrix,
        svgPath: path.join(root, 'b-overview.svg'),
        markdownPath: path.join(root, 'b-readme.md'),
        htmlPath: path.join(root, 'b-index.html'),
      });
      for (const token of ['camp-scen-b-01', '2.00x', '3.00x', '640.00 B/decision', 'max in-flight 4']) {
        assert.equal(stringIncludes(renderedB.markdown, token), true, `Scenario B MD includes ${token}`);
        assert.equal(stringIncludes(renderedB.html, token), true, `Scenario B HTML includes ${token}`);
      }
      assert.equal(stringIncludes(renderedB.svg, 'camp-scen-b-01'), true);
      assert.equal(stringIncludes(renderedB.svg, '640.0 B/dec'), true);

      // Part C: tail-unqualified p99 reasons, costBasis mismatch, slo_not_preregistered wording
      const unqualMatrix = buildEmptyBaseMatrix();
      unqualMatrix.headlineContext = {
        latestObservedAt: '2026-12-01T14:00:00.000Z',
        observedHarnessCommits: ['1'.repeat(40)],
        cohortsByScenario: {
          scenarioA: [],
          scenarioB: [
            makeSyntheticCohortEntry({
              targetId: 'lagrange',
              reps: [1, 2, 3],
              samples: 80, // total 240 >= 200, but < 100 per run -> run_samples_below_100
              capacityBoundKind: CAPACITY_BOUND_KIND.SLO_NOT_PREREGISTERED,
              runExtras: {
                wireBytesSource: 'not-measured',
                wireBytesPerDecision: 640,
                costPerMillionDecisionsUsd: 2.5,
                costBasis: 'gcp-observed-vm-hours',
              },
            }),
            makeSyntheticCohortEntry({
              targetId: 'tidb-tikv',
              reps: [1, 2, 3],
              samples: 80,
              capacityBoundKind: CAPACITY_BOUND_KIND.SLO_NOT_PREREGISTERED,
              runExtras: {
                wireBytesSource: 'not-measured',
                wireBytesPerDecision: 1920,
                costPerMillionDecisionsUsd: 5.0,
                costBasis: 'lab-power-estimate',
              },
            }),
          ],
        },
      };
      const vmUnqual = buildComparativeHeadlineViewModel(unqualMatrix);
      const unqualObs = vmUnqual.scenarioB.lagrangeArm.observedAtMatchedRate;
      assert.equal(unqualObs.p99Qualified, false);
      assert.equal(unqualObs.p99UnqualifiedReason, 'run_samples_below_100');
      assert.equal(vmUnqual.scenarioB.comparisons[0].p99LatencyRatio.reason, 'p99_tail_unqualified');
      assert.equal(vmUnqual.scenarioB.comparisons[0].wireBytesRatio.reason, 'wire_bytes_not_measured');
      assert.equal(vmUnqual.scenarioB.comparisons[0].costRatio.reason, 'cost_basis_mismatch');
      assert.equal(vmUnqual.scenarioB.comparisons[0].costRatio.ratio, null);
      assert.equal(
        vmUnqual.scenarioB.comparisons[0].sustainableThroughputRatio.reason,
        'slo_not_preregistered',
      );
      const renderedUnqual = await writeComparativeLandingArtifacts({
        matrix: unqualMatrix,
        svgPath: path.join(root, 'unqual-overview.svg'),
        markdownPath: path.join(root, 'unqual-readme.md'),
        htmlPath: path.join(root, 'unqual-index.html'),
      });
      for (const surf of [renderedUnqual.markdown, renderedUnqual.html, renderedUnqual.svg]) {
        assert.equal(stringIncludes(surf, 'SLO not preregistered'), true);
        assert.equal(stringIncludes(surf, 'No demonstrated SLO-eligible rate'), false);
        assert.equal(stringIncludes(surf, 'unqualified (run_samples_below_100)'), true);
        assert.equal(stringIncludes(surf, 'n<200'), false);
      }

      // Also verify 1 run x 250 samples (>=200 total, <2 runs) reports fewer_than_2_runs
      const oneRunMatrix = buildEmptyBaseMatrix();
      oneRunMatrix.headlineContext = {
        latestObservedAt: '2026-12-01T14:30:00.000Z',
        observedHarnessCommits: ['1'.repeat(40)],
        cohortsByScenario: {
          scenarioA: [],
          scenarioB: [
            makeSyntheticCohortEntry({targetId: 'lagrange', reps: [1], samples: 250}),
            makeSyntheticCohortEntry({targetId: 'tidb-tikv', reps: [1], samples: 250}),
          ],
        },
      };
      const vmOneRun = buildComparativeHeadlineViewModel(oneRunMatrix);
      assert.equal(vmOneRun.scenarioB.lagrangeArm.observedAtMatchedRate.p99Qualified, false);
      assert.equal(
        vmOneRun.scenarioB.lagrangeArm.observedAtMatchedRate.p99UnqualifiedReason,
        'fewer_than_2_runs',
      );
    });
  });

  it('3. negative falsifiers refuse incompatible cohorts, smoke-only cells, single-arm partial campaigns, invalid cells, and zero/missing denominators', () => {
    // Zero, negative, null, NaN, and Infinity denominators never yield Infinity, NaN, or 0
    const badPairs = [
      [10, 0], [0, 10], [-5, 10], [10, null], [Number.NaN, 10], [10, Number.POSITIVE_INFINITY],
    ];
    for (const [l, c] of badPairs) {
      for (const direction of [RATIO_DIRECTION.HIGHER_IS_BETTER, RATIO_DIRECTION.LOWER_IS_BETTER]) {
        const res = computeDirectionalRatio({lagrangeValue: l, comparatorValue: c, direction});
        assert.equal(res.ratio, null);
        assert.equal(res.status, 'unavailable');
        assert.equal(res.reason, 'zero_or_missing_denominator');
      }
    }

    // Incompatible cohort variations MUST all refuse comparison (state === no_comparable_cohort)
    const incompatibleCases = [
      ['different campaignId',
        {targetId: 'lagrange', campaignId: 'camp-1'},
        {targetId: 'tidb-tikv', campaignId: 'camp-2'}],
      ['different profileId',
        {targetId: 'lagrange', profileId: 'prof-1'},
        {targetId: 'tidb-tikv', profileId: 'prof-2'}],
      ['different budgetScope',
        {targetId: 'lagrange', budgetScope: '3-node'},
        {targetId: 'tidb-tikv', budgetScope: '7-node'}],
      ['different units',
        {targetId: 'lagrange', unit: 'tx/s'},
        {targetId: 'tidb-tikv', unit: 'decisions/s'}],
      ['different executionTarget',
        {targetId: 'lagrange', executionTarget: 'lab'},
        {targetId: 'tidb-tikv', executionTarget: 'gcp'}],
      ['smoke profile class',
        {targetId: 'lagrange', profileClass: 'smoke', cellReasons: [ADMISSION_REASON.SMOKE_PROFILE]},
        {targetId: 'tidb-tikv', profileClass: 'smoke', cellReasons: [ADMISSION_REASON.SMOKE_PROFILE]}],
      ['invalid cell status',
        {targetId: 'lagrange', cellStatus: CLAIM_CELL_STATUS.INVALID_MEASUREMENT},
        {targetId: 'tidb-tikv', cellStatus: CLAIM_CELL_STATUS.VALID_OBSERVED}],
      ['mismatched offered rates',
        {targetId: 'lagrange', rate: 20},
        {targetId: 'tidb-tikv', rate: 50}],
      ['mismatched repetitions',
        {targetId: 'lagrange', reps: [1, 2]},
        {targetId: 'tidb-tikv', reps: [1, 2, 3, 4]}],
      ['single-arm partial campaign',
        {targetId: 'lagrange', observedTargets: ['lagrange'], completeComparable: false,
          crossArmComparability: {comparable: false, reasons: ['insufficient_arms_for_comparison'], observedTargets: ['lagrange']}},
        null],
      ['null manifestDigest bypass (null === null)',
        {targetId: 'lagrange', manifestDigest: null},
        {targetId: 'tidb-tikv', manifestDigest: null}],
      ['null executionTarget bypass (null === null)',
        {targetId: 'lagrange', executionTarget: null},
        {targetId: 'tidb-tikv', executionTarget: null}],
      ['empty harnessGitCommit bypass',
        {targetId: 'lagrange', harnessGitCommit: ''},
        {targetId: 'tidb-tikv', harnessGitCommit: ''}],
      ['null semanticProfileId bypass (null === null)',
        {targetId: 'lagrange', semanticProfileId: null},
        {targetId: 'tidb-tikv', semanticProfileId: null}],
      ['empty offered rates bypass ([] === [])',
        {targetId: 'lagrange', runs: []},
        {targetId: 'tidb-tikv', runs: []}],
    ];
    for (const [label, lagOver, compOver] of incompatibleCases) {
      const m = buildEmptyBaseMatrix();
      m.headlineContext = {
        latestObservedAt: '2026-12-01T15:00:00.000Z',
        observedHarnessCommits: ['1'.repeat(40)],
        cohortsByScenario: {
          scenarioA: [],
          scenarioB: arrayFilter([
            makeSyntheticCohortEntry(lagOver),
            compOver ? makeSyntheticCohortEntry(compOver) : null,
          ], Boolean),
        },
      };
      const vm = buildComparativeHeadlineViewModel(m);
      assert.equal(vm.scenarioB.state, HEADLINE_STATE.NO_COMPARABLE_COHORT, `${label}: refused`);
      assert.deepEqual(vm.scenarioB.arms, [], `${label}: zero headline arms`);
      assert.equal(vm.scenarioB.comparisons.length, 0, `${label}: zero headline ratios`);
    }

    // Invalidated cohort timestamps are excluded from scope.latestObservedAt
    const tsMatrix = buildEmptyBaseMatrix();
    tsMatrix.headlineContext = {
      latestObservedAt: null,
      observedHarnessCommits: [],
      cohortsByScenario: {
        scenarioA: [],
        scenarioB: [
          makeSyntheticCohortEntry({
            targetId: 'lagrange', campaignId: 'camp-old', startedAt: '2026-11-28T10:00:00.000Z',
          }),
          makeSyntheticCohortEntry({
            targetId: 'tidb-tikv', campaignId: 'camp-old', startedAt: '2026-11-28T10:00:00.000Z',
          }),
          makeSyntheticCohortEntry({
            targetId: 'lagrange',
            campaignId: 'camp-inv-new',
            startedAt: '2026-12-01T18:00:00.000Z',
            cellStatus: CLAIM_CELL_STATUS.INVALID_MEASUREMENT,
            cellReasons: ['invalidated:inv-99'],
          }),
        ],
      },
    };
    const vmTs = buildComparativeHeadlineViewModel(tsMatrix);
    assert.equal(vmTs.scope.latestObservedAt, '2026-11-28T10:00:00.000Z');

    // Transitive compareCohortTime: missing startedAt sorts before timestamped cohorts regardless of input order
    const orderA = buildEmptyBaseMatrix();
    const noTs = makeSyntheticCohortEntry({targetId: 'lagrange', campaignId: 'camp-no-ts', startedAt: null});
    const early = makeSyntheticCohortEntry({targetId: 'lagrange', campaignId: 'camp-early', startedAt: '2026-11-01T00:00:00.000Z'});
    const late = makeSyntheticCohortEntry({targetId: 'lagrange', campaignId: 'camp-late', startedAt: '2026-12-01T00:00:00.000Z'});
    orderA.headlineContext = {
      latestObservedAt: null, observedHarnessCommits: [],
      cohortsByScenario: {scenarioA: [], scenarioB: [late, noTs, early]},
    };
    const orderB = buildEmptyBaseMatrix();
    orderB.headlineContext = {
      latestObservedAt: null, observedHarnessCommits: [],
      cohortsByScenario: {scenarioA: [], scenarioB: [early, late, noTs]},
    };
    const idsA = arrayMap(
      buildComparativeHeadlineViewModel(orderA).scenarioB.cohorts, (c) => c.campaignId,
    );
    const idsB = arrayMap(
      buildComparativeHeadlineViewModel(orderB).scenarioB.cohorts, (c) => c.campaignId,
    );
    assert.deepEqual(idsA, ['camp-no-ts', 'camp-early', 'camp-late']);
    assert.deepEqual(idsB, ['camp-no-ts', 'camp-early', 'camp-late']);
  });

  it('4. cohort coexistence shows newest attempted partial/failed cohort alongside last complete comparable cohort without picking fastest', async () => {
    await withTempRoot(async (root) => {
      const h1 = {...buildFixtureHeader({campaignId: 'camp-01-fast', targetIds: ['lagrange', 'tidb-tikv']}),
        startedAt: '2026-11-28T10:00:00.000Z'};
      const h2 = {...buildFixtureHeader({campaignId: 'camp-02-slower', targetIds: ['lagrange', 'tidb-tikv']}),
        startedAt: '2026-11-29T10:00:00.000Z'};
      const h3 = {...buildFixtureHeader({campaignId: 'camp-03-partial', targetIds: ['lagrange', 'tidb-tikv']}),
        startedAt: '2026-11-30T10:00:00.000Z'};
      const camp1 = [
        buildSloCapacityRun({campaignId: 'camp-01-fast', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1, latencyMs: 10}),
        buildSloCapacityRun({campaignId: 'camp-01-fast', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 2, latencyMs: 10}),
        buildSloCapacityRun({campaignId: 'camp-01-fast', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1, latencyMs: 20}),
        buildSloCapacityRun({campaignId: 'camp-01-fast', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 2, latencyMs: 20}),
      ];
      const camp2 = [
        buildSloCapacityRun({campaignId: 'camp-02-slower', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1, latencyMs: 40}),
        buildSloCapacityRun({campaignId: 'camp-02-slower', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 2, latencyMs: 40}),
        buildSloCapacityRun({campaignId: 'camp-02-slower', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1, latencyMs: 20}),
        buildSloCapacityRun({campaignId: 'camp-02-slower', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 2, latencyMs: 20}),
      ];
      // Newest campaign only completed 1 rep on lagrange and never ran tidb-tikv
      const camp3 = [
        buildSloCapacityRun({campaignId: 'camp-03-partial', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1, latencyMs: 5}),
      ];
      writeFixtureRoot(root, {rawRecords: [h1, ...camp1, h2, ...camp2, h3, ...camp3]});
      await regenerateAllBenchmarkArtifactsFromAdmitted(root);

      const {matrix, readme, html, svg} = readPublishedSurface(root);
      const vm = buildComparativeHeadlineViewModel(matrix);
      assert.equal(vm.scenarioA.cohorts.length, 3);
      assert.equal(vm.scenarioA.newestAttemptedCohort.campaignId, 'camp-03-partial');
      assert.equal(vm.scenarioA.newestAttemptedCohort.completeComparable, false);
      assert.equal(vm.scenarioA.lastCompleteComparableCohort.campaignId, 'camp-02-slower');
      assert.equal(vm.scenarioA.hasNewerNonComparableAttempt, true);
      assert.ok(stringIncludes(vm.scenarioA.cohortNotice, 'camp-03-partial'));
      assert.ok(stringIncludes(vm.scenarioA.cohortNotice, 'camp-02-slower'));
      // Latency p95 ratio reflects camp-02-slower (20 / 40 = 0.50x), NEVER faster camp-01-fast (2.00x)!
      assert.equal(vm.scenarioA.comparisons[0].p95LatencyRatio.ratio, 0.5);
      for (const surface of [readme, html, svg]) {
        assert.equal(stringIncludes(surface, 'camp-03-partial'), true, 'newer partial cohort visible');
        assert.equal(stringIncludes(surface, 'camp-02-slower'), true, 'last complete comparable visible');
        assert.equal(stringIncludes(surface, '0.50x'), true, 'honest slower ratio visible');
      }
      assert.equal((await recomputeComparativeBenchmarks(root)).ok, true);
    });
  });

  it('5. scratch-invalidation falsifier removes every affected headline number and ratio across matrix, SVG, Markdown, and HTML', async () => {
    await withTempRoot(async (scratch) => {
      const campaignId = 'camp-invalidation-falsifier';
      const header = {
        ...buildFixtureHeader({campaignId, targetIds: ['lagrange', 'tidb-tikv']}),
        startedAt: '2026-12-01T16:00:00.000Z',
      };
      const lagRuns = [
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1, latencyMs: 12}),
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 20, repetition: 2, latencyMs: 14}),
      ];
      const tidbRuns = [
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1, latencyMs: 26}),
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 2, latencyMs: 26}),
      ];
      writeFixtureRoot(scratch, {rawRecords: [header, ...lagRuns, ...tidbRuns]});
      await regenerateAllBenchmarkArtifactsFromAdmitted(scratch);

      const before = readPublishedSurface(scratch);
      const vmBefore = buildComparativeHeadlineViewModel(before.matrix);
      assert.equal(vmBefore.scenarioA.state, HEADLINE_STATE.LOWER_BOUND);
      assert.equal(vmBefore.scenarioA.comparisons[0].p95LatencyRatio.display, '2.00x');
      for (const surface of [before.readme, before.html, before.svg]) {
        assert.equal(stringIncludes(surface, campaignId), true);
        assert.equal(stringIncludes(surface, '2.00x'), true);
      }
      assert.equal((await recomputeComparativeBenchmarks(scratch)).ok, true);

      // Single canonical contract: without matrix.headlineContext, even populated cell.cohorts
      // MUST NOT fall back to a dual-source read.
      const cellOnlyMatrix = structuredClone(before.matrix);
      delete cellOnlyMatrix.headlineContext;
      const lagTarget = arrayFind(cellOnlyMatrix.targets, (t) => t.targetId === 'lagrange');
      const tidbTarget = arrayFind(cellOnlyMatrix.targets, (t) => t.targetId === 'tidb-tikv');
      const lagCell = lagTarget.claims.scenarioA;
      const tidbCell = tidbTarget.claims.scenarioA;
      const directComp = {
        comparable: true, reasons: [], observedTargets: ['lagrange', 'tidb-tikv'],
      };
      lagCell.cohorts = [{
        cohortKey: `${campaignId}::scenario-a-capacity`,
        campaignId,
        profileId: 'scenario-a-capacity',
        profileClass: 'capacity',
        startedAt: header.startedAt,
        completeComparable: true,
        crossArmComparability: directComp,
        cell: lagCell,
      }];
      tidbCell.cohorts = [{
        cohortKey: `${campaignId}::scenario-a-capacity`,
        campaignId,
        profileId: 'scenario-a-capacity',
        profileClass: 'capacity',
        startedAt: header.startedAt,
        completeComparable: true,
        crossArmComparability: directComp,
        cell: tidbCell,
      }];
      const vmWithoutContext = buildComparativeHeadlineViewModel(cellOnlyMatrix);
      assert.equal(vmWithoutContext.scenarioA.state, HEADLINE_STATE.NO_COMPARABLE_COHORT);
      assert.deepEqual(vmWithoutContext.scenarioA.arms, []);
      assert.deepEqual(vmWithoutContext.scenarioA.comparisons, []);
      assert.equal(stringIncludes(before.readme, '>= '), true, 'lower_bound renders >= prefix in MD');
      assert.equal(stringIncludes(before.svg, '&gt;= '), true, 'lower_bound renders XML-escaped >= prefix in SVG');

      // Append a ledger invalidation entry covering ONLY the comparator arm (tidb-tikv):
      // this MUST make the cohort non-comparable and remove ALL headline numbers & ratios!
      appendInvalidationEntries(path.join(scratch, LEDGER_FILE), [{
        id: 'inv-9001',
        recordedAt: '2026-12-01T17:00:00.000Z',
        scope: {
          file: RAW_FILE,
          campaignGitCommit: null,
          receiptIds: arrayMap(tidbRuns, (r) => r.runId),
        },
        reasons: [ADMISSION_REASON.PRODUCT_IDENTITY_MISMATCH],
        defectIds: ['D16'],
        note: 'scratch invalidation falsifier test for comparator arm',
        recordedBy: 'reader-first-publication-test',
      }]);

      // Before re-regeneration, offline recomputation detects stale headline artifacts
      const stale = await recomputeComparativeBenchmarks(scratch);
      assert.equal(stale.ok, false, 'stale publication must fail recomputation after invalidation');

      // Re-run full recomputation chain after invalidation
      await regenerateAllBenchmarkArtifactsFromAdmitted(scratch);
      assert.equal((await recomputeComparativeBenchmarks(scratch)).ok, true);

      const after = readPublishedSurface(scratch);
      const vmAfter = buildComparativeHeadlineViewModel(after.matrix);
      assert.equal(vmAfter.scenarioA.state, HEADLINE_STATE.NO_COMPARABLE_COHORT);
      assert.deepEqual(vmAfter.scenarioA.arms, []);
      assert.deepEqual(vmAfter.scenarioA.comparisons, []);
      // Matrix headlineContext has zero capacity on the invalidated tidb-tikv cohort
      const tidbCtx = arrayFind(
        after.matrix.headlineContext.cohortsByScenario.scenarioA,
        (c) => c.targetId === 'tidb-tikv',
      );
      assert.equal(tidbCtx.capacity, null);
      assert.deepEqual(tidbCtx.runs, []);
      assert.equal(tidbCtx.completeComparable, false);
      // Every headline ratio disappeared from README, HTML, and SVG, replaced by honest empty state
      for (const surface of [after.readme, after.html, after.svg]) {
        assert.equal(stringIncludes(surface, '2.00x'), false, 'invalidated headline ratio disappeared');
        assert.equal(
          stringIncludes(surface, 'No admitted comparable capacity cohort yet'),
          true,
          'honest empty state rendered after invalidation',
        );
      }
    });
  });

  it('6. committed repository artifacts show honest empty headline states and pass deterministic recompute', async () => {
    const {matrix, readme, html, svg, setupSvg} = readPublishedSurface(REPO_ROOT);
    const vm = buildComparativeHeadlineViewModel(matrix);
    assert.equal(vm.scenarioA.state, HEADLINE_STATE.NO_COMPARABLE_COHORT);
    assert.equal(vm.scenarioB.state, HEADLINE_STATE.NO_COMPARABLE_COHORT);
    assert.equal(vm.scope.comparableCohortCount, 0);
    const smokeCells = arrayFilter(
      arrayMap(matrix.targets, (target) => target?.claims?.['scenarioA/smoke']),
      Boolean,
    );
    const validSmokeCount = arrayFilter(
      smokeCells,
      (claim) => claim.status === CLAIM_CELL_STATUS.VALID_OBSERVED,
    ).length;
    assert.equal(vm.scope.statusCounts.smokeTotal, smokeCells.length);
    assert.equal(vm.scope.statusCounts.smokeValid, validSmokeCount);
    assert.equal(smokeCells.length, 4);

    for (const surface of [readme, html, svg]) {
      assert.equal(stringIncludes(surface, 'No admitted comparable capacity cohort yet'), true);
      assert.equal(stringIncludes(surface, '—'), false, 'zero em-dashes in public docs');
    }
    assert.equal(stringIncludes(readme, '![Comparative benchmark headline overview](comparative-overview.svg)'), true);
    assert.equal(stringIncludes(readme, '![Per-phase time breakdown](scenario-setup-time-breakdown.svg)'), true);
    assert.equal(stringIncludes(html, '<img src="comparative-overview.svg"'), true);
    assert.equal(stringIncludes(html, '<img src="scenario-setup-time-breakdown.svg"'), true);
    assert.equal(stringIncludes(svg, 'role="img"'), true);
    assert.equal(stringIncludes(svg, 'prefers-color-scheme:dark'), true);
    assert.equal(stringIncludes(setupSvg, 'role="img"'), true);
    assert.equal((await recomputeComparativeBenchmarks(REPO_ROOT)).ok, true);
  });

  it('7. enforces one cohort-wide matchedRate across 3-arm asymmetric-SLO cohorts and refuses header cost division', async () => {
    await withTempRoot(async (root) => {
      const campaignId = 'camp-3arm-asym-slo';
      const header = {
        ...buildFixtureHeader({
          campaignId,
          targetIds: ['lagrange', 'tidb-tikv', 'pg-single-primary'],
        }),
        startedAt: '2026-12-01T18:00:00.000Z',
        observedCost: {observedCostUsd: 42.5, basis: 'gcp-campaign-total'},
      };
      // lagrange passes 20 (20ms) and 50 (40ms);
      // tidb-tikv passes 20 (10ms), fails 50 (180ms > 100ms p99 SLO);
      // pg-single-primary passes 20 (5ms) and 50 (80ms).
      // Cohort-wide mutually SLO-eligible matchedRate MUST be 20/s for EVERY arm and ratio!
      const runs = [
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1, latencyMs: 20}),
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 20, repetition: 2, latencyMs: 20}),
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 50, repetition: 1, latencyMs: 40}),
        buildSloCapacityRun({campaignId, targetId: 'lagrange', offeredRatePerSec: 50, repetition: 2, latencyMs: 40}),
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1, latencyMs: 10}),
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 2, latencyMs: 10}),
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 50, repetition: 1, latencyMs: 180}),
        buildSloCapacityRun({campaignId, targetId: 'tidb-tikv', offeredRatePerSec: 50, repetition: 2, latencyMs: 180}),
        buildSloCapacityRun({campaignId, targetId: 'pg-single-primary', offeredRatePerSec: 20, repetition: 1, latencyMs: 5}),
        buildSloCapacityRun({campaignId, targetId: 'pg-single-primary', offeredRatePerSec: 20, repetition: 2, latencyMs: 5}),
        buildSloCapacityRun({campaignId, targetId: 'pg-single-primary', offeredRatePerSec: 50, repetition: 1, latencyMs: 80}),
        buildSloCapacityRun({campaignId, targetId: 'pg-single-primary', offeredRatePerSec: 50, repetition: 2, latencyMs: 80}),
      ];
      writeFixtureRoot(root, {rawRecords: [header, ...runs]});
      await regenerateAllBenchmarkArtifactsFromAdmitted(root);

      const {matrix, readme, html, svg} = readPublishedSurface(root);
      const vm = buildComparativeHeadlineViewModel(matrix);
      assert.equal(vm.scenarioA.matchedRatePerSec, 20);
      for (const arm of vm.scenarioA.arms) {
        assert.equal(arm.matchedRatePerSec, 20, `${arm.targetId} uses cohort matchedRate 20/s`);
      }
      const lagArm = arrayFind(vm.scenarioA.arms, (a) => a.targetId === 'lagrange');
      const tidbArm = arrayFind(vm.scenarioA.arms, (a) => a.targetId === 'tidb-tikv');
      const pgArm = arrayFind(vm.scenarioA.arms, (a) => a.targetId === 'pg-single-primary');
      assert.equal(lagArm.observedAtMatchedRate.p95Ms.median, 20);
      assert.equal(tidbArm.observedAtMatchedRate.p95Ms.median, 10);
      assert.equal(pgArm.observedAtMatchedRate.p95Ms.median, 5);

      const vsTidb = arrayFind(vm.scenarioA.comparisons, (c) => c.comparatorTargetId === 'tidb-tikv');
      const vsPg = arrayFind(vm.scenarioA.comparisons, (c) => c.comparatorTargetId === 'pg-single-primary');
      assert.equal(vsTidb.matchedRatePerSec, 20);
      assert.equal(vsPg.matchedRatePerSec, 20);
      assert.equal(vsTidb.p95LatencyRatio.ratio, 0.5);
      assert.equal(vsTidb.p95LatencyRatio.display, '0.50x');
      // 5 / 20 = 0.25x (at cohort matched 20/s), NEVER 80 / 40 = 2.00x (at 50/s)!
      assert.equal(vsPg.p95LatencyRatio.ratio, 0.25);
      assert.equal(vsPg.p95LatencyRatio.display, '0.25x');
      assert.equal(vsPg.costRatio.reason, 'cost_not_measured');
      for (const surface of [readme, html, svg]) {
        assert.equal(stringIncludes(surface, '0.25x'), true);
        assert.equal(stringIncludes(surface, '0.50x'), true);
        assert.equal(stringIncludes(surface, '2.00x'), false);
      }
      assert.equal((await recomputeComparativeBenchmarks(root)).ok, true);
    });
  });

  it('8. never silently omits failing comparator arms or secondary Lagrange arms in a cohort', async () => {
    await withTempRoot(async (root) => {
      // Part A: failing 3rd comparator arm invalidates the ENTIRE cohort (never silently dropped)
      const failThird = buildEmptyBaseMatrix();
      failThird.headlineContext = {
        latestObservedAt: '2026-12-01T19:00:00.000Z',
        observedHarnessCommits: ['1'.repeat(40)],
        cohortsByScenario: {
          scenarioA: [],
          scenarioB: [
            makeSyntheticCohortEntry({
              targetId: 'lagrange',
              observedTargets: ['lagrange', 'tidb-tikv', 'pg-single-primary'],
            }),
            makeSyntheticCohortEntry({
              targetId: 'tidb-tikv',
              observedTargets: ['lagrange', 'tidb-tikv', 'pg-single-primary'],
            }),
            makeSyntheticCohortEntry({
              targetId: 'pg-single-primary',
              observedTargets: ['lagrange', 'tidb-tikv', 'pg-single-primary'],
              cellStatus: CLAIM_CELL_STATUS.INVALID_MEASUREMENT,
              cellReasons: [ADMISSION_REASON.PRODUCT_IDENTITY_MISMATCH],
            }),
          ],
        },
      };
      const vmFailThird = buildComparativeHeadlineViewModel(failThird);
      assert.equal(vmFailThird.scenarioB.state, HEADLINE_STATE.NO_COMPARABLE_COHORT);
      assert.equal(vmFailThird.scenarioB.cohorts[0].completeComparable, false);
      assert.deepEqual(vmFailThird.scenarioB.arms, []);

      // Part B: multiple Lagrange arms (lagrange + lagrange-5node-rf3 + tidb-tikv) all valid -> all 3 preserved
      const multiLag = buildEmptyBaseMatrix();
      multiLag.headlineContext = {
        latestObservedAt: '2026-12-01T19:30:00.000Z',
        observedHarnessCommits: ['1'.repeat(40)],
        cohortsByScenario: {
          scenarioA: [],
          scenarioB: [
            makeSyntheticCohortEntry({
              targetId: 'lagrange',
              committedPerSec: 40,
              p95: 20,
              observedTargets: ['lagrange', 'lagrange-5node-rf3', 'tidb-tikv'],
            }),
            makeSyntheticCohortEntry({
              targetId: 'lagrange-5node-rf3',
              committedPerSec: 80,
              p95: 10,
              observedTargets: ['lagrange', 'lagrange-5node-rf3', 'tidb-tikv'],
            }),
            makeSyntheticCohortEntry({
              targetId: 'tidb-tikv',
              committedPerSec: 20,
              p95: 40,
              observedTargets: ['lagrange', 'lagrange-5node-rf3', 'tidb-tikv'],
            }),
          ],
        },
      };
      const vmMulti = buildComparativeHeadlineViewModel(multiLag);
      assert.equal(vmMulti.scenarioB.state, HEADLINE_STATE.BOUNDED_CEILING);
      assert.equal(vmMulti.scenarioB.arms.length, 3);
      assert.equal(vmMulti.scenarioB.comparisons.length, 2);
      const vsLag5 = arrayFind(
        vmMulti.scenarioB.comparisons, (c) => c.comparatorTargetId === 'lagrange-5node-rf3',
      );
      assert.equal(vsLag5.comparable, true);
      assert.equal(vsLag5.sustainableThroughputRatio.ratio, 0.5);
      const renderedMulti = await writeComparativeLandingArtifacts({
        matrix: multiLag,
        svgPath: path.join(root, 'multi-overview.svg'),
        markdownPath: path.join(root, 'multi-readme.md'),
        htmlPath: path.join(root, 'multi-index.html'),
      });
      for (const surface of [renderedMulti.markdown, renderedMulti.html, renderedMulti.svg]) {
        assert.equal(stringIncludes(surface, '5 nodes, RF=3 configured'), true);
        assert.equal(stringIncludes(surface, '0.50x'), true);
        assert.equal(stringIncludes(surface, '2.00x'), true);
      }

      // Part C: failing secondary Lagrange arm invalidates the ENTIRE cohort (never silently ignored)
      const failLag5 = structuredClone(multiLag);
      failLag5.headlineContext.cohortsByScenario.scenarioB[1].cellStatus =
        CLAIM_CELL_STATUS.PRODUCT_FAILURE;
      const vmFailLag5 = buildComparativeHeadlineViewModel(failLag5);
      assert.equal(vmFailLag5.scenarioB.state, HEADLINE_STATE.NO_COMPARABLE_COHORT);
      assert.equal(vmFailLag5.scenarioB.cohorts[0].completeComparable, false);
    });
  });
});
