// The multi-system comparative matrix: the frozen coverage manifest's structure
// (14 advertised configurations and the advertised experiments) filled with the
// admission cells derived from the raw observation store. It carries no metric of
// its own, no winner and no completion count; every renderer consumes it.
import fs from 'node:fs';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import {CLAIM_CELL_STATUS, admitClaimCohorts} from './benchmark-claim-admission.js';
import {readInvalidationLedger} from './benchmark-invalidation-ledger.js';
import {
  SCENARIO_B_SHAPES,
  buildCoverageManifest,
} from './comparative-coverage-manifest.js';
import {
  DEFAULT_COMPARISON_HISTORY_NDJSON_PATH,
  parseComparisonHistoryNdjson,
  summarizeBenchmarkWithdrawal,
} from './oltp-comparison-history-store.js';
import {
  deriveAdmittedMeasurementsFromRawObservations,
  readRawObservationSources,
} from './raw-observation-store.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySome = Function.call.bind(Array.prototype.some);
const arraySort = Function.call.bind(Array.prototype.sort);
const numberIsFinite = Number.isFinite;
const numberToFixed = Function.call.bind(Number.prototype.toFixed);
const dateParse = Date.parse;

const DEFAULT_MULTI_SYSTEM_MATRIX_PATH = 'data/tidb-comparison/multi-system-matrix.json';
const DEFAULT_GCP_WARM_SESSIONS_PATH = 'data/tidb-comparison/gcp-warm-session-measurements.json';
const MULTI_SYSTEM_MATRIX_SCHEMA = 'lagrange-multi-system-comparative-matrix/v2';
const UTF8 = 'utf8';
const MILLION = 1000000;
const ROUND_TRIP_SIDES = Object.freeze(['atDeployment', 'before', 'after']);

function readOptionalGcpWarmSessions(rootDir) {
  const filePath = path.resolve(rootDir, DEFAULT_GCP_WARM_SESSIONS_PATH);
  return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, UTF8)) : null;
}

const SCENARIOS = Object.freeze(arrayMap([
  ['tidb-oltp-baseline', 'Scenario A: Contended OLTP Baseline',
    'tidb-reference-scenarios.md#scenario-a-tidb-oltp-baseline',
    'tidb-reference-semantic-gate.md#scenario-a-semantic-evidence-gate'],
  ['tidb-distributed-risk-decision', 'Scenario B: Distributed Risk Decision',
    'tidb-reference-scenarios.md#scenario-b-tidb-distributed-risk-decision',
    'tidb-reference-paired-owner.md'],
  ['streaming-feature-risk-decision', 'Scenario C: Streaming Feature Store',
    'tidb-reference-scenarios.md#scenario-c-streaming-feature-risk-decision', null],
], ([scenarioId, label, definitionHref, contractHref]) =>
  Object.freeze({scenarioId, label, definitionHref, contractHref})));

function mapCells(claims, cellsByKey) {
  return Object.fromEntries(arrayMap(Object.entries(claims),
    ([column, claim]) => [column, cellsByKey.get(claim.claimKey)]));
}

function roundTo(value, digits) {
  return typeof value === 'number' && numberIsFinite(value) ?
    Number(numberToFixed(value, digits)) : null;
}

function medianOf(values, digits = 3) {
  const finite = arrayFilter(values, (v) => typeof v === 'number' && numberIsFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite];
  arraySort(sorted, (a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return roundTo(raw, digits);
}

function isRunInvalidated(entry, campaignHeaders, invalidations) {
  const run = entry.run;
  const header = campaignHeaders.get(run.campaignId);
  const commit = header && header.harness ? header.harness.gitCommit : null;
  return arraySome(invalidations, (inv) => {
    const scope = inv.scope;
    if (scope.file !== entry.file) return false;
    if (scope.campaignGitCommit !== null && scope.campaignGitCommit !== commit) return false;
    return scope.receiptIds === 'all' || arrayIncludes(scope.receiptIds, run.runId);
  });
}

function totalNetworkBytesOf(network) {
  if (!network || typeof network !== 'object') return null;
  if (typeof network.totalBytes === 'number' && numberIsFinite(network.totalBytes)) {
    return network.totalBytes;
  }
  if (!network.byHost || typeof network.byHost !== 'object') return null;
  let sum = 0;
  let count = 0;
  for (const val of Object.values(network.byHost)) {
    if (typeof val === 'number' && numberIsFinite(val) && val >= 0) {
      sum += val;
      count += 1;
    }
  }
  return count > 0 ? sum : null;
}

function extractMeasuredWireBytesPerDecision(rawRun, committed) {
  const source = rawRun && rawRun.measurementProvenance ?
    rawRun.measurementProvenance.wireBytesSource : 'not-measured';
  if (source !== 'measured-transport-counters' || !(committed > 0)) {
    return {wireBytesPerDecision: null, wireBytesSource: source || 'not-measured'};
  }
  const bytes = totalNetworkBytesOf(rawRun.observations ? rawRun.observations.network : null);
  return bytes !== null && bytes >= 0 ?
    {wireBytesPerDecision: roundTo(bytes / committed, 2), wireBytesSource: source} :
    {wireBytesPerDecision: null, wireBytesSource: 'not-measured'};
}

function validPositiveCostUsd(cost) {
  return Boolean(cost && typeof cost.observedCostUsd === 'number' &&
    numberIsFinite(cost.observedCostUsd) && cost.observedCostUsd > 0);
}

function validCostBasis(cost) {
  return Boolean(cost && typeof cost.basis === 'string' && cost.basis !== '');
}

// Per-run cost attribution ONLY: never divide a campaign-level header cost by a
// single run's commit count.
function extractMeasuredCostPerMillion(rawRun, committed) {
  const obs = rawRun ? rawRun.observations : null;
  const cost = obs ? obs.cost : null;
  if (!validPositiveCostUsd(cost) || !validCostBasis(cost) || !(committed > 0)) {
    return {costPerMillionDecisionsUsd: null, costBasis: 'not-measured'};
  }
  return {
    costPerMillionDecisionsUsd: roundTo((cost.observedCostUsd / committed) * MILLION, 4),
    costBasis: cost.basis,
  };
}

function extractObservedRttMedianMs(rawRun) {
  const rt = rawRun && rawRun.observations && rawRun.observations.network ?
    rawRun.observations.network.roundTrip : null;
  if (!rt || typeof rt !== 'object') return null;
  const avgs = [];
  for (const side of ROUND_TRIP_SIDES) {
    const entries = rt[side] && Array.isArray(rt[side].entries) ? rt[side].entries : [];
    for (const item of entries) {
      if (typeof item.avgMs === 'number' && numberIsFinite(item.avgMs)) avgs.push(item.avgMs);
    }
  }
  return medianOf(avgs, 3);
}

function extractScenarioBEffectTelemetry(rawRun) {
  const requests = rawRun && rawRun.observations && Array.isArray(rawRun.observations.requests) ?
    rawRun.observations.requests : [];
  const committed = arrayFilter(requests, (r) => r && r.outcome === 'committed' && r.effectSummary);
  const inFlights = [];
  const stageCounts = [];
  let overlapProven = false;
  for (const req of committed) {
    const eff = req.effectSummary;
    if (typeof eff.fanOutMaxInFlight === 'number' && numberIsFinite(eff.fanOutMaxInFlight)) {
      inFlights.push(eff.fanOutMaxInFlight);
    }
    if (eff.overlappingExecutionProven === true) overlapProven = true;
    if (eff.stageDigests && typeof eff.stageDigests === 'object') {
      stageCounts.push(Object.keys(eff.stageDigests).length);
    }
  }
  return {
    observedMaxParallelism: inFlights.length > 0 ? Math.max(...inFlights) : null,
    overlappingExecutionProven: overlapProven,
    observedStages: medianOf(stageCounts, 1),
  };
}

function summarizeCompactRun(runMetric, rawRun, isScenarioB) {
  const committed = runMetric.accounting ? runMetric.accounting.committed : 0;
  const base = {
    runId: runMetric.runId,
    offeredRatePerSec: runMetric.offeredRatePerSec,
    repetition: runMetric.repetition,
    committedPerSec: runMetric.committedPerSec,
    terminalCompletedPerSec: runMetric.terminalCompletedPerSec,
    errorRate: runMetric.errorRate,
    latencyMs: runMetric.latencyMs,
    queueDelayMs: runMetric.queueDelayMs,
    drainMs: runMetric.drainMs,
    drainOverrunMs: runMetric.drainOverrunMs,
    accounting: runMetric.accounting,
  };
  if (!isScenarioB) return base;
  return {
    ...base,
    ...extractMeasuredWireBytesPerDecision(rawRun, committed),
    ...extractMeasuredCostPerMillion(rawRun, committed),
    ...extractScenarioBEffectTelemetry(rawRun),
    observedRttMedianMs: extractObservedRttMedianMs(rawRun),
  };
}

function resolveBudgetScope(header, firstRun) {
  if (header && header.budgetScope !== undefined) return header.budgetScope;
  if (header && header.manifest && header.manifest.budgetScope !== undefined) {
    return header.manifest.budgetScope;
  }
  if (firstRun && firstRun.plan && firstRun.plan.budgetScope !== undefined) {
    return firstRun.plan.budgetScope;
  }
  return null;
}

function firstPresent(primary, secondary) {
  return primary !== null && primary !== undefined ? primary :
    (secondary !== null && secondary !== undefined ? secondary : null);
}

function propOf(obj, key) {
  return obj && obj[key] !== undefined ? obj[key] : null;
}

function extractCohortExecutionMeta(firstRun, header, cohortRecord) {
  const plan = propOf(firstRun, 'plan');
  const identity = propOf(firstRun, 'identity');
  const harness = propOf(identity, 'harness');
  const headerHarness = propOf(header, 'harness');
  return {
    executionTarget: firstPresent(propOf(firstRun, 'executionTarget'),
      propOf(header, 'executionTarget')),
    manifestDigest: firstPresent(propOf(plan, 'manifestDigest'),
      propOf(header, 'manifestDigest')),
    harnessGitCommit: firstPresent(propOf(harness, 'gitCommit'),
      propOf(headerHarness, 'gitCommit')),
    workloadProfileId: firstPresent(propOf(plan, 'workloadProfileId'), cohortRecord.profileId),
    semanticProfileId: propOf(plan, 'semanticProfileId'),
    budgetScope: resolveBudgetScope(header, firstRun),
  };
}

function isAdmittedCapacityCell(cell) {
  return cell.status === CLAIM_CELL_STATUS.VALID_OBSERVED &&
    Boolean(cell.metrics && cell.metrics.capacity);
}

function buildCohortContextEntry({
  targetId, claimColumn, unit, isScenarioB, cohortRecord, runsById, campaignHeaders,
}) {
  const cell = cohortRecord.cell;
  const admittedCapacity = isAdmittedCapacityCell(cell);
  const runIds = cell.evidence && Array.isArray(cell.evidence.runIds) ? cell.evidence.runIds : [];
  const firstRun = runIds.length > 0 ? runsById.get(runIds[0]) || null : null;
  const header = campaignHeaders.get(cohortRecord.campaignId) || null;
  const compactRuns = admittedCapacity ? arrayMap(
    cell.metrics.runs || [],
    (rm) => summarizeCompactRun(rm, runsById.get(rm.runId) || null, isScenarioB),
  ) : [];
  return {
    targetId,
    claimColumn,
    cohortKey: cohortRecord.cohortKey,
    campaignId: cohortRecord.campaignId,
    profileId: cohortRecord.profileId,
    profileClass: cohortRecord.profileClass,
    startedAt: cohortRecord.startedAt,
    completeComparable: cohortRecord.completeComparable,
    crossArmComparability: cohortRecord.crossArmComparability,
    cellStatus: cell.status,
    cellReasons: cell.reasons,
    evidenceRunIds: runIds,
    observedIdentity: cell.metrics ? cell.metrics.observedIdentity : null,
    ...extractCohortExecutionMeta(firstRun, header, cohortRecord),
    unit,
    capacity: admittedCapacity ? cell.metrics.capacity : null,
    runs: compactRuns,
  };
}

function collectScenarioCohortContext({
  manifest, raw, invalidations, runsById, claimColumns, unit, isScenarioB,
}) {
  const entries = [];
  for (const target of manifest.targets) {
    const targetClaims = manifest.targetClaims.get(target.targetId);
    for (const claimColumn of claimColumns) {
      const claim = targetClaims ? targetClaims[claimColumn] : null;
      if (!claim) continue;
      const res = admitClaimCohorts({
        claim,
        runs: raw.runs,
        campaignHeaders: raw.campaignHeaders,
        retainedReferences: raw.retainedReferences,
        invalidations,
        allCampaignRuns: raw.runs,
      });
      for (const cohortRecord of res.cohorts) {
        entries.push(buildCohortContextEntry({
          targetId: target.targetId, claimColumn, unit, isScenarioB,
          cohortRecord, runsById, campaignHeaders: raw.campaignHeaders,
        }));
      }
    }
  }
  return entries;
}

function resolveLiveScopeMetadata(raw, invalidations) {
  const liveRuns = arrayFilter(
    raw.runs,
    (entry) => !isRunInvalidated(entry, raw.campaignHeaders, invalidations),
  );
  const timestamps = [];
  const commits = new Set();
  for (const entry of liveRuns) {
    const run = entry.run;
    const header = raw.campaignHeaders.get(run.campaignId);
    const ts = (header && header.startedAt) || (run.execution && run.execution.startedAt) || null;
    if (ts && numberIsFinite(dateParse(ts))) timestamps.push(ts);
    const commit = run.identity && run.identity.harness ? run.identity.harness.gitCommit : null;
    if (commit) commits.add(commit);
  }
  arraySort(timestamps, (a, b) => dateParse(a) - dateParse(b));
  return {
    latestObservedAt: timestamps.length > 0 ? timestamps[timestamps.length - 1] : null,
    observedHarnessCommits: [...commits].sort(),
  };
}

function buildHeadlineContext(manifest, raw, invalidations) {
  const runsById = new Map(arrayMap(raw.runs, (entry) => [entry.run.runId, entry.run]));
  const scenarioBColumns = arrayMap(SCENARIO_B_SHAPES, (shape) => `scenarioB/${shape}`);
  const liveScope = resolveLiveScopeMetadata(raw, invalidations);
  return {
    latestObservedAt: liveScope.latestObservedAt,
    observedHarnessCommits: liveScope.observedHarnessCommits,
    cohortsByScenario: {
      scenarioA: collectScenarioCohortContext({
        manifest, raw, invalidations, runsById,
        claimColumns: ['scenarioA'], unit: 'tx/s', isScenarioB: false,
      }),
      scenarioB: collectScenarioCohortContext({
        manifest, raw, invalidations, runsById,
        claimColumns: scenarioBColumns, unit: 'decisions/s', isScenarioB: true,
      }),
    },
  };
}

function buildMultiSystemComparativeMatrix(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const raw = readRawObservationSources(rootDir);
  const invalidations = readInvalidationLedger(rootDir);
  const admitted = deriveAdmittedMeasurementsFromRawObservations(rootDir);
  const cellsByKey = new Map(arrayMap(admitted.cells, (cell) => [cell.claimKey, cell]));
  const manifest = buildCoverageManifest();
  const history = parseComparisonHistoryNdjson(fs.readFileSync(
    path.resolve(rootDir, DEFAULT_COMPARISON_HISTORY_NDJSON_PATH), UTF8));
  const gcpWarmSessions = readOptionalGcpWarmSessions(rootDir);
  const headlineContext = buildHeadlineContext(manifest, raw, invalidations);
  return {
    schema: MULTI_SYSTEM_MATRIX_SCHEMA,
    coverageManifestId: manifest.manifestId,
    sufficiencyRuleId: admitted.sufficiencyRuleId,
    statusVocabulary: Object.values(CLAIM_CELL_STATUS),
    sources: admitted.sources,
    withdrawal: summarizeBenchmarkWithdrawal(history, invalidations),
    headlineContext,
    ...(gcpWarmSessions ? {gcpWarmSessions} : {}),
    scenarios: SCENARIOS,
    targets: arrayMap(manifest.targets, (t) => ({
      targetId: t.targetId,
      label: t.label,
      advertisedLabel: t.advertisedLabel,
      category: t.category,
      detailPageMd: `${t.detailPagePrefix}.md`,
      detailPageHtml: `${t.detailPagePrefix}.html`,
      claims: mapCells(manifest.targetClaims.get(t.targetId), cellsByKey),
    })),
    experiments: arrayMap(manifest.experiments, (exp) => ({
      experimentId: exp.experimentId,
      title: exp.title,
      columns: exp.columns,
      rows: arrayMap(exp.rows, (r) => ({
        rowId: r.rowId, label: r.label, cells: mapCells(r.cells, cellsByKey),
      })),
    })),
  };
}

function serializeMultiSystemComparativeMatrix(matrix) {
  return `${JSON.stringify(matrix, null, 2)}\n`;
}

async function writeMultiSystemComparativeMatrix(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const matrixPath = options.matrixPath || path.resolve(rootDir, DEFAULT_MULTI_SYSTEM_MATRIX_PATH);
  const matrix = options.matrix || buildMultiSystemComparativeMatrix({rootDir});
  await mkdir(path.dirname(matrixPath), {recursive: true});
  await writeFile(matrixPath, serializeMultiSystemComparativeMatrix(matrix), 'utf8');
  return {matrix, matrixPath};
}

export {
  DEFAULT_MULTI_SYSTEM_MATRIX_PATH,
  buildMultiSystemComparativeMatrix,
  MULTI_SYSTEM_MATRIX_SCHEMA,
  writeMultiSystemComparativeMatrix,
};
