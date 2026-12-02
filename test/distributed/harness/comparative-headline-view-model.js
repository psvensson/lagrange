// Single canonical reader-first view model for comparative benchmark headlines.
// Consumed identically by Markdown (docs/benchmarks/README.md), static HTML
// (docs/benchmarks/index.html) and accessible SVG (comparative-overview.svg).
//
// Invariants:
// - Single canonical input contract: matrix.headlineContext.cohortsByScenario
//   (zero dual-source fallback reads).
// - Paired/cohort aggregation only within the exact same admitted, complete,
//   cross-arm comparable cohort (requiring non-empty string identity fields,
//   matching campaignId, profileId, claimColumn, executionTarget, manifestDigest,
//   harnessGitCommit, semanticProfileId, budgetScope, unit, non-empty offered
//   rates, and repetitions).
// - One cohort-wide matchedRate shared across all arms and pairwise comparisons
//   so displayed latencies and ratios never contradict each other.
// - Zero silent omission of failing comparator arms or secondary Lagrange arms.
// - Explicit named states: lower_bound, bounded_ceiling, no_eligible_rate,
//   slo_not_preregistered, and no_comparable_cohort.
// - Zero/missing/non-finite denominator -> {ratio: null, status: 'unavailable'}.
// - Cohort coexistence visibility: newestAttemptedCohort and
//   lastCompleteComparableCohort are both preserved (never hides a newer failure,
//   never cherry-picks fastest).
import {
  ADMISSION_REASON,
  CAPACITY_BOUND_KIND,
  CLAIM_CELL_STATUS,
} from './benchmark-claim-admission.js';
import {BENCHMARK_PROFILE_CLASS} from './benchmark-workload-dispatch.js';
import {SMOKE_TARGETS, TARGET_ID} from './comparative-coverage-manifest.js';

const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayIndexOf = Function.call.bind(Array.prototype.indexOf);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySome = Function.call.bind(Array.prototype.some);
const arraySort = Function.call.bind(Array.prototype.sort);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);
const numberIsFinite = Number.isFinite;
const numberToFixed = Function.call.bind(Number.prototype.toFixed);
const dateParse = Date.parse;
const jsonStringify = JSON.stringify;

const HEADLINE_STATE = Object.freeze({
  NO_COMPARABLE_COHORT: 'no_comparable_cohort',
  LOWER_BOUND: CAPACITY_BOUND_KIND.LOWER_BOUND,
  BOUNDED_CEILING: CAPACITY_BOUND_KIND.BOUNDED_CEILING,
  NO_ELIGIBLE_RATE: CAPACITY_BOUND_KIND.NO_ELIGIBLE_RATE,
  SLO_NOT_PREREGISTERED: CAPACITY_BOUND_KIND.SLO_NOT_PREREGISTERED,
});

const RATIO_DIRECTION = Object.freeze({
  HIGHER_IS_BETTER: 'higher_is_better',
  LOWER_IS_BETTER: 'lower_is_better',
});

const AVAILABILITY_SCOPE = Object.freeze({
  HA_RF3: 'ha-rf3',
  SINGLE_PRIMARY: 'single-primary',
  CACHE_HA: 'cache-paired',
});

const ESTIMATOR_PAIRED_MEDIAN = 'paired-cohort-median';
const TAIL_QUALIFIED_MIN_TOTAL_SAMPLES = 200;
const TAIL_QUALIFIED_MIN_RUN_SAMPLES = 100;
const RATIO_DIGITS = 3;
const METRIC_DIGITS = 3;
const OVERVIEW_COLUMNS_KEYS = Object.freeze([
  'scenarioA',
  'scenarioB/one-remote-stage',
  'scenarioC/fresh-0ms',
]);

const SCENARIO_A_HEADLINE_TARGETS = Object.freeze([
  TARGET_ID.LAGRANGE,
  TARGET_ID.TIDB,
  TARGET_ID.PG_SYNC_STANDBYS,
  TARGET_ID.PG_SINGLE,
]);

const SCENARIO_B_HEADLINE_TARGETS = Object.freeze([
  TARGET_ID.LAGRANGE,
  TARGET_ID.LAGRANGE_5,
  TARGET_ID.TIDB,
  TARGET_ID.PG_PLPGSQL_SYNC_STANDBYS,
  TARGET_ID.PG_PLPGSQL_SINGLE,
]);

const SCENARIO_B_COLUMN_ORDER = Object.freeze([
  'scenarioB/one-remote-stage',
  'scenarioB/fan-out',
  'scenarioB/sequential',
  'scenarioB/local-only',
]);

const TARGET_AVAILABILITY_SCOPE = Object.freeze({
  [TARGET_ID.LAGRANGE]: AVAILABILITY_SCOPE.HA_RF3,
  [TARGET_ID.LAGRANGE_4]: AVAILABILITY_SCOPE.HA_RF3,
  [TARGET_ID.LAGRANGE_5]: AVAILABILITY_SCOPE.HA_RF3,
  [TARGET_ID.TIDB]: AVAILABILITY_SCOPE.HA_RF3,
  [TARGET_ID.PG_SINGLE]: AVAILABILITY_SCOPE.SINGLE_PRIMARY,
  [TARGET_ID.PG_SYNC_STANDBYS]: AVAILABILITY_SCOPE.HA_RF3,
  [TARGET_ID.PG_PLPGSQL_SINGLE]: AVAILABILITY_SCOPE.SINGLE_PRIMARY,
  [TARGET_ID.PG_PLPGSQL_SYNC_STANDBYS]: AVAILABILITY_SCOPE.HA_RF3,
  [TARGET_ID.CITUS_SQL]: AVAILABILITY_SCOPE.HA_RF3,
  [TARGET_ID.CITUS_UDF]: AVAILABILITY_SCOPE.HA_RF3,
  [TARGET_ID.YUGABYTE_YSQL]: AVAILABILITY_SCOPE.HA_RF3,
  [TARGET_ID.YUGABYTE_PROC]: AVAILABILITY_SCOPE.HA_RF3,
  [TARGET_ID.IGNITE]: AVAILABILITY_SCOPE.HA_RF3,
  [TARGET_ID.PG_VALKEY_SYNC]: AVAILABILITY_SCOPE.CACHE_HA,
  [TARGET_ID.PG_VALKEY_ASYNC]: AVAILABILITY_SCOPE.CACHE_HA,
});

const SCOPE_LABELS = Object.freeze({
  [AVAILABILITY_SCOPE.HA_RF3]: 'HA (RF=3)',
  [AVAILABILITY_SCOPE.SINGLE_PRIMARY]: 'Single primary',
  [AVAILABILITY_SCOPE.CACHE_HA]: 'Primary + cache',
});

const PAIR_IDENTITY_FIELDS = Object.freeze([
  ['cohortKey', 'incompatible_cohort'],
  ['campaignId', 'incompatible_cohort'],
  ['profileId', 'incompatible_cohort'],
  ['claimColumn', 'claim_column_mismatch'],
  ['unit', 'unit_mismatch'],
  ['executionTarget', 'execution_target_mismatch'],
  ['manifestDigest', 'manifest_digest_mismatch'],
  ['harnessGitCommit', 'harness_commit_mismatch'],
  ['semanticProfileId', 'semantic_profile_mismatch'],
]);

function orNull(value) {
  return value === undefined ? null : value;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && stringTrim(value) !== '';
}

function isPositiveFinite(value) {
  return typeof value === 'number' && numberIsFinite(value) && value > 0;
}

function roundNum(value, digits = METRIC_DIGITS) {
  if (typeof value !== 'number' || !numberIsFinite(value)) return null;
  return Number(numberToFixed(value, digits));
}

function isLagrangeTarget(targetId) {
  return stringStartsWith(String(targetId || ''), TARGET_ID.LAGRANGE);
}

function availabilityScopeOf(targetId) {
  return Object.hasOwn(TARGET_AVAILABILITY_SCOPE, targetId) ?
    TARGET_AVAILABILITY_SCOPE[targetId] : AVAILABILITY_SCOPE.HA_RF3;
}

function availabilityScopeLabelOf(targetId) {
  const scope = availabilityScopeOf(targetId);
  return Object.hasOwn(SCOPE_LABELS, scope) ? SCOPE_LABELS[scope] : scope;
}

function finiteNumbers(values) {
  return arrayFilter(values || [], (v) => typeof v === 'number' && numberIsFinite(v));
}

function quantileOfSorted(sorted, p) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function medianOfFinite(values, digits = METRIC_DIGITS) {
  const valid = finiteNumbers(values);
  if (valid.length === 0) return null;
  const sorted = [...valid];
  arraySort(sorted, (a, b) => a - b);
  return roundNum(quantileOfSorted(sorted, 0.5), digits);
}

function summarizePairedDistribution(values, meta) {
  const valid = finiteNumbers(values);
  if (valid.length === 0) return null;
  const sorted = [...valid];
  arraySort(sorted, (a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  const q1 = quantileOfSorted(sorted, 0.25);
  const q3 = quantileOfSorted(sorted, 0.75);
  return {
    estimator: ESTIMATOR_PAIRED_MEDIAN,
    median: roundNum(quantileOfSorted(sorted, 0.5)),
    mean: roundNum(sum / sorted.length),
    min: roundNum(sorted[0]),
    max: roundNum(sorted[sorted.length - 1]),
    iqr: sorted.length >= 2 ? roundNum(q3 - q1) : null,
    nRuns: meta.nRuns,
    committedTotal: meta.committedTotal,
    unit: meta.unit,
    denominators: orNull(meta.denominators),
  };
}

function ratioFormulaLabel(direction) {
  return direction === RATIO_DIRECTION.HIGHER_IS_BETTER ?
    'L / C (> 1.0x favors Lagrange)' :
    'C / L (> 1.0x favors Lagrange)';
}

function buildRatioEnvelope(meta) {
  const direction = meta.direction || RATIO_DIRECTION.HIGHER_IS_BETTER;
  return {
    direction,
    formula: ratioFormulaLabel(direction),
    comparatorTargetId: orNull(meta.comparatorTargetId),
    comparatorLabel: orNull(meta.comparatorLabel),
    availabilityScope: orNull(meta.availabilityScope),
    unit: orNull(meta.unit),
    estimator: ESTIMATOR_PAIRED_MEDIAN,
    cohortKey: orNull(meta.cohortKey),
    campaignId: orNull(meta.campaignId),
    boundQualification: orNull(meta.boundQualification),
  };
}

function unavailableRatio(reason, meta = {}) {
  return {
    ratio: null,
    display: null,
    status: 'unavailable',
    reason,
    numerator: null,
    denominator: null,
    favorsLagrange: null,
    ...buildRatioEnvelope(meta),
  };
}

/**
 * Compute a directional ratio between Lagrange and one named comparator.
 * Higher-is-better uses L / C; lower-is-better uses C / L.
 * Any missing, non-finite, zero, or negative value returns explicit unavailability.
 * @param {Object} input
 * @return {Object}
 */
function computeDirectionalRatio(input) {
  const {lagrangeValue, comparatorValue} = input;
  if (!isPositiveFinite(lagrangeValue) || !isPositiveFinite(comparatorValue)) {
    return unavailableRatio('zero_or_missing_denominator', input);
  }
  const higher = input.direction === RATIO_DIRECTION.HIGHER_IS_BETTER;
  const numerator = higher ? lagrangeValue : comparatorValue;
  const denominator = higher ? comparatorValue : lagrangeValue;
  const raw = numerator / denominator;
  if (!numberIsFinite(raw)) return unavailableRatio('zero_or_missing_denominator', input);
  const ratio = roundNum(raw, RATIO_DIGITS);
  return {
    ratio,
    display: `${numberToFixed(ratio, 2)}x`,
    status: 'available',
    reason: null,
    numerator: roundNum(numerator),
    denominator: roundNum(denominator),
    favorsLagrange: raw > 1,
    ...buildRatioEnvelope(input),
  };
}

function hasInvalidatedReason(reasons) {
  return arraySome(reasons || [], (r) => stringStartsWith(String(r), 'invalidated:'));
}

function isSmokeOrInsufficient(reasons, profileClass) {
  if (profileClass === BENCHMARK_PROFILE_CLASS.SMOKE) return true;
  if (arrayIncludes(reasons || [], ADMISSION_REASON.SMOKE_PROFILE)) return true;
  return arrayIncludes(reasons || [], ADMISSION_REASON.INSUFFICIENT_SAMPLES);
}

function claimColumnPriority(claimColumn) {
  const idx = arrayIndexOf(SCENARIO_B_COLUMN_ORDER, claimColumn);
  return idx >= 0 ? idx : SCENARIO_B_COLUMN_ORDER.length;
}

function compareCohortTime(a, b) {
  const aMs = a.startedAt ? dateParse(a.startedAt) : Number.NaN;
  const bMs = b.startedAt ? dateParse(b.startedAt) : Number.NaN;
  const aFinite = numberIsFinite(aMs);
  const bFinite = numberIsFinite(bMs);
  if (aFinite !== bFinite) return aFinite ? 1 : -1;
  if (aFinite && aMs !== bMs) return aMs - bMs;
  if (a.cohortKey !== b.cohortKey) return a.cohortKey < b.cohortKey ? -1 : 1;
  return claimColumnPriority(b.claimColumn) - claimColumnPriority(a.claimColumn);
}

function extractRatesAndReps(runs) {
  const rates = [...new Set(finiteNumbers(arrayMap(runs, (r) => r.offeredRatePerSec)))]
    .sort((a, b) => a - b);
  const repsByRate = {};
  for (const rate of rates) {
    const atRate = arrayFilter(runs, (r) => r.offeredRatePerSec === rate);
    repsByRate[rate] = [...new Set(finiteNumbers(arrayMap(atRate, (r) => r.repetition)))]
      .sort((a, b) => a - b);
  }
  return {rates, repsByRate};
}

function buildNormalizedArmCohort(target, fields, defaultUnit) {
  const runs = Array.isArray(fields.runs) ? fields.runs : [];
  const {rates, repsByRate} = extractRatesAndReps(runs);
  return {
    targetId: target.targetId,
    label: target.label,
    claimColumn: orNull(fields.claimColumn),
    availabilityScope: availabilityScopeOf(target.targetId),
    availabilityScopeLabel: availabilityScopeLabelOf(target.targetId),
    cohortKey: orNull(fields.cohortKey),
    campaignId: orNull(fields.campaignId),
    profileId: orNull(fields.profileId),
    profileClass: orNull(fields.profileClass),
    startedAt: orNull(fields.startedAt),
    completeComparable: Boolean(fields.completeComparable),
    crossArmComparability: orNull(fields.crossArmComparability),
    cellStatus: fields.cellStatus || CLAIM_CELL_STATUS.NOT_MEASURED,
    cellReasons: Array.isArray(fields.cellReasons) ? fields.cellReasons : [],
    evidenceRunIds: Array.isArray(fields.evidenceRunIds) ? fields.evidenceRunIds : [],
    observedIdentity: orNull(fields.observedIdentity),
    executionTarget: orNull(fields.executionTarget),
    manifestDigest: orNull(fields.manifestDigest),
    harnessGitCommit: orNull(fields.harnessGitCommit),
    workloadProfileId: orNull(fields.workloadProfileId),
    semanticProfileId: orNull(fields.semanticProfileId),
    budgetScope: orNull(fields.budgetScope),
    unit: fields.unit === undefined ? defaultUnit : fields.unit,
    rates,
    repsByRate,
    capacity: orNull(fields.capacity),
    runs,
  };
}

// Single canonical input contract: matrix.headlineContext.cohortsByScenario.
function collectScenarioArmCohorts(matrix, scenarioKey, unit) {
  const targets = matrix.targets || [];
  const targetsById = new Map(arrayMap(targets, (t) => [t.targetId, t]));
  const ctx = matrix.headlineContext ? matrix.headlineContext.cohortsByScenario : null;
  const ctxRecords = ctx ? ctx[scenarioKey] : null;
  if (!Array.isArray(ctxRecords)) return [];
  return arrayFilter(arrayMap(ctxRecords, (entry) => {
    const target = targetsById.get(entry.targetId);
    return target ? buildNormalizedArmCohort(target, entry, unit) : null;
  }), Boolean);
}

function hasNonEmptyCapacity(arm) {
  return Boolean(arm.capacity && Array.isArray(arm.capacity.byRate) &&
    arm.capacity.byRate.length > 0);
}

function collectMissingArmIdentityFields(arm) {
  const missing = [];
  for (const [field] of PAIR_IDENTITY_FIELDS) {
    if (!isNonEmptyString(arm[field])) missing.push(`missing_${field}`);
  }
  if (arm.rates.length === 0) missing.push('missing_offered_rates');
  return missing;
}

function checkArmAdmissionEligibility(arm) {
  const reasons = collectMissingArmIdentityFields(arm);
  if (arm.cellStatus !== CLAIM_CELL_STATUS.VALID_OBSERVED) {
    reasons.push(`arm_status_${arm.cellStatus}`);
  }
  if (hasInvalidatedReason(arm.cellReasons)) reasons.push('arm_invalidated');
  if (isSmokeOrInsufficient(arm.cellReasons, arm.profileClass)) {
    reasons.push('smoke_or_insufficient_profile');
  }
  if (arm.profileClass !== BENCHMARK_PROFILE_CLASS.CAPACITY) reasons.push('non_capacity_profile');
  if (!hasNonEmptyCapacity(arm)) reasons.push('capacity_missing');
  if (!arm.completeComparable || !arm.crossArmComparability ||
      !arm.crossArmComparability.comparable) {
    reasons.push('cross_arm_not_comparable');
  }
  return reasons;
}

function checkPairIdentityMismatches(lagrangeArm, compArm) {
  const reasons = [];
  for (const [field, reason] of PAIR_IDENTITY_FIELDS) {
    if (!isNonEmptyString(lagrangeArm[field]) || !isNonEmptyString(compArm[field])) {
      reasons.push(`missing_${field}`);
    } else if (lagrangeArm[field] !== compArm[field]) {
      reasons.push(reason);
    }
  }
  if (jsonStringify(lagrangeArm.budgetScope) !== jsonStringify(compArm.budgetScope)) {
    reasons.push('budget_mismatch');
  }
  if (lagrangeArm.rates.length === 0 || compArm.rates.length === 0) {
    reasons.push('missing_offered_rates');
  } else if (jsonStringify(lagrangeArm.rates) !== jsonStringify(compArm.rates) ||
      jsonStringify(lagrangeArm.repsByRate) !== jsonStringify(compArm.repsByRate)) {
    reasons.push('offered_rate_or_repetition_mismatch');
  }
  return reasons;
}

function pairObservedInBothArms(lagrangeArm, compArm) {
  const observedL = lagrangeArm.crossArmComparability ?
    lagrangeArm.crossArmComparability.observedTargets || [] : [];
  const observedC = compArm.crossArmComparability ?
    compArm.crossArmComparability.observedTargets || [] : [];
  return arrayIncludes(observedL, compArm.targetId) &&
    arrayIncludes(observedC, lagrangeArm.targetId);
}

function checkPairwiseArmCompatibility(lagrangeArm, compArm) {
  const reasons = [
    ...checkArmAdmissionEligibility(lagrangeArm),
    ...checkArmAdmissionEligibility(compArm),
    ...checkPairIdentityMismatches(lagrangeArm, compArm),
  ];
  if (!pairObservedInBothArms(lagrangeArm, compArm)) reasons.push('arm_not_in_observed_cohort');
  return [...new Set(reasons)].sort();
}

function tailUnqualifiedReason(runs) {
  if (!Array.isArray(runs) || runs.length < 2) return 'fewer_than_2_runs';
  let totalSamples = 0;
  for (const run of runs) {
    const lat = run.latencyMs;
    if (!lat || !numberIsFinite(lat.p99)) return 'missing_p99';
    if ((lat.samples || 0) < TAIL_QUALIFIED_MIN_RUN_SAMPLES) return 'run_samples_below_100';
    totalSamples += lat.samples;
  }
  return totalSamples < TAIL_QUALIFIED_MIN_TOTAL_SAMPLES ? 'total_samples_below_200' : null;
}

function sumRunField(runs, getter) {
  let sum = 0;
  for (const r of runs) {
    const val = getter(r);
    if (typeof val === 'number' && numberIsFinite(val)) sum += val;
  }
  return sum;
}

function isMeasuredWireBytesRun(run) {
  return run.wireBytesSource === 'measured-transport-counters' &&
    typeof run.wireBytesPerDecision === 'number' &&
    numberIsFinite(run.wireBytesPerDecision);
}

function isMeasuredCostRun(run) {
  return typeof run.costPerMillionDecisionsUsd === 'number' &&
    numberIsFinite(run.costPerMillionDecisionsUsd) &&
    isNonEmptyString(run.costBasis) &&
    run.costBasis !== 'not-measured';
}

function resolveUniformCostBasis(runs) {
  if (runs.length === 0 || !arrayEvery(runs, isMeasuredCostRun)) return null;
  const basis = runs[0].costBasis;
  return arrayEvery(runs, (r) => r.costBasis === basis) ? basis : null;
}

function summarizeScenarioBTelemetryAtRate(runs, committedTotal) {
  const allWire = runs.length > 0 && arrayEvery(runs, isMeasuredWireBytesRun);
  const costBasis = resolveUniformCostBasis(runs);
  const parallelismVals = finiteNumbers(arrayMap(runs, (r) => r.observedMaxParallelism));
  return {
    wireBytesPerDecision: allWire ? summarizePairedDistribution(
      arrayMap(runs, (r) => r.wireBytesPerDecision),
      {unit: 'B/decision', nRuns: runs.length, committedTotal},
    ) : null,
    wireBytesSource: allWire ? 'measured-transport-counters' : 'not-measured',
    costPerMillionDecisionsUsd: costBasis ? summarizePairedDistribution(
      arrayMap(runs, (r) => r.costPerMillionDecisionsUsd),
      {unit: 'USD/1M decisions', nRuns: runs.length, committedTotal},
    ) : null,
    costBasis: costBasis || 'not-measured',
    observedMaxParallelism: parallelismVals.length > 0 ? Math.max(...parallelismVals) : null,
    overlappingExecutionProven: runs.length > 0 &&
      arrayEvery(runs, (r) => r.overlappingExecutionProven === true),
    observedRttMedianMs: medianOfFinite(arrayMap(runs, (r) => r.observedRttMedianMs)),
    observedStages: medianOfFinite(arrayMap(runs, (r) => r.observedStages), 1),
  };
}

function summarizeRateCounts(rateRuns, bucket) {
  const committedTotal = sumRunField(rateRuns, (r) => r.accounting && r.accounting.committed);
  const offeredTotal = sumRunField(rateRuns, (r) => r.accounting && r.accounting.offered);
  const issuedTotal = sumRunField(rateRuns, (r) => r.accounting && r.accounting.issued);
  const conflictExhaustedTotal = sumRunField(
    rateRuns, (r) => r.accounting && r.accounting.conflictExhausted,
  );
  const unresolvedTotal = sumRunField(rateRuns, (r) => r.accounting && r.accounting.unresolved);
  const unissuedTotal = sumRunField(rateRuns, (r) => r.accounting && r.accounting.unissued);
  const denominators = (bucket && bucket.rateDenominators) || {
    windowBasis: 'max(scheduledMs,drainMs)',
    offered: offeredTotal,
    issued: issuedTotal,
    committed: committedTotal,
    conflictExhausted: conflictExhaustedTotal,
  };
  return {
    committedTotal, offeredTotal, issuedTotal, conflictExhaustedTotal,
    unresolvedTotal, unissuedTotal, denominators,
  };
}

function maxFiniteOrNull(values, digits = METRIC_DIGITS) {
  const valid = finiteNumbers(values);
  return valid.length > 0 ? roundNum(Math.max(...valid), digits) : null;
}

function summarizeRateLatencyBlock(rateRuns, baseMeta, sloBucket) {
  const p99UnqualifiedReason = tailUnqualifiedReason(rateRuns);
  const p99Qualified = p99UnqualifiedReason === null;
  const p50Vals = arrayMap(rateRuns, (r) => r.latencyMs && r.latencyMs.p50);
  const p95Vals = arrayMap(rateRuns, (r) => r.latencyMs && r.latencyMs.p95);
  const p99Vals = arrayMap(rateRuns, (r) => r.latencyMs && r.latencyMs.p99);
  const queueVals = arrayMap(rateRuns, (r) => r.queueDelayMs && r.queueDelayMs.p99);
  const msMeta = {...baseMeta, unit: 'ms'};
  return {
    p50Ms: summarizePairedDistribution(p50Vals, msMeta),
    p95Ms: summarizePairedDistribution(p95Vals, msMeta),
    p99Qualified,
    p99UnqualifiedReason,
    p99Ms: p99Qualified ? summarizePairedDistribution(p99Vals, msMeta) : null,
    observedMaxP99Ms: sloBucket ? sloBucket.observedMaxP99Ms : maxFiniteOrNull(p99Vals),
    observedMaxErrorRate: sloBucket ? sloBucket.observedMaxErrorRate :
      maxFiniteOrNull(arrayMap(rateRuns, (r) => r.errorRate), 6),
    queueDelayP99Ms: summarizePairedDistribution(queueVals, msMeta),
  };
}

function findRateBuckets(arm, rate) {
  const cap = arm.capacity || {};
  const byRate = cap.byRate || [];
  const sloRates = cap.sloEvaluation ? cap.sloEvaluation.byRate || [] : [];
  return {
    bucket: arrayFind(byRate, (b) => b.offeredRatePerSec === rate) || null,
    sloBucket: arrayFind(sloRates, (b) => b.offeredRatePerSec === rate) || null,
  };
}

function summarizeArmAtRate(arm, rate) {
  const rateRuns = arrayFilter(arm.runs, (r) => r.offeredRatePerSec === rate);
  const {bucket, sloBucket} = findRateBuckets(arm, rate);
  const counts = summarizeRateCounts(rateRuns, bucket);
  const baseMeta = {
    nRuns: rateRuns.length,
    committedTotal: counts.committedTotal,
    denominators: counts.denominators,
  };
  return {
    offeredRatePerSec: rate,
    nRuns: rateRuns.length,
    ...counts,
    sloEligibleAtRate: sloBucket ? Boolean(sloBucket.eligible) : null,
    sloFailureReasons: sloBucket ? sloBucket.reasons || [] : [],
    committedPerSec: summarizePairedDistribution(
      arrayMap(rateRuns, (r) => r.committedPerSec), {...baseMeta, unit: arm.unit},
    ),
    ...summarizeRateLatencyBlock(rateRuns, baseMeta, sloBucket),
    scenarioBTelemetry: summarizeScenarioBTelemetryAtRate(rateRuns, counts.committedTotal),
  };
}

function collectSloFailureReasons(arm) {
  const byRate = arm.capacity && arm.capacity.sloEvaluation ?
    arm.capacity.sloEvaluation.byRate || [] : [];
  const failed = arrayFilter(byRate, (b) => !b.eligible);
  return [...new Set(arrayMap(failed, (b) => b.reasons || []).flat())].sort();
}

function formatBoundedCeilingLabel(arm, sustainableSummary) {
  const sloEval = arm.capacity ? arm.capacity.sloEvaluation : null;
  const failingRate = sloEval ? sloEval.firstFailingHigherRatePerSec : null;
  const failSuffix = numberIsFinite(failingRate) ? `; missed SLO at ${failingRate}/s` : '';
  return `${numberToFixed(sustainableSummary.committedPerSec.median, 2)} ${arm.unit} ` +
    `(bounded ceiling at ${sustainableSummary.offeredRatePerSec}/s offered${failSuffix})`;
}

function buildArmCapacityStateText(arm, sustainableSummary, observedSummary, failReasons) {
  const kind = (arm.capacity && arm.capacity.capacityBoundKind) ||
    HEADLINE_STATE.SLO_NOT_PREREGISTERED;
  if (kind === HEADLINE_STATE.LOWER_BOUND && sustainableSummary) {
    return `>= ${numberToFixed(sustainableSummary.committedPerSec.median, 2)} ${arm.unit} ` +
      `(lower bound at ${sustainableSummary.offeredRatePerSec}/s max offered)`;
  }
  if (kind === HEADLINE_STATE.BOUNDED_CEILING && sustainableSummary) {
    return formatBoundedCeilingLabel(arm, sustainableSummary);
  }
  if (kind === HEADLINE_STATE.NO_ELIGIBLE_RATE) {
    const suffix = failReasons.length > 0 ? ` (${failReasons.join(', ')})` : '';
    return `No demonstrated SLO-eligible rate${suffix}`;
  }
  const obsDist = observedSummary ? observedSummary.committedPerSec : null;
  const obsVal = obsDist ? ` (observed ${numberToFixed(obsDist.median, 2)} ${arm.unit})` : '';
  return `SLO not preregistered${obsVal}`;
}

function resolveDisplayRate(matchedRate, sloRate, rates) {
  if (matchedRate !== null && matchedRate !== undefined) return matchedRate;
  if (sloRate !== null && sloRate !== undefined) return sloRate;
  return rates.length > 0 ? rates[0] : null;
}

function buildArmHeadlineSummary(arm, matchedRate) {
  const cap = arm.capacity || {};
  const sloEval = cap.sloEvaluation || {};
  const boundKind = cap.capacityBoundKind || HEADLINE_STATE.SLO_NOT_PREREGISTERED;
  const sloRate = cap.sloEligible ? cap.sloEligible.offeredRatePerSec : null;
  const sustainableSummary = sloRate !== null ? summarizeArmAtRate(arm, sloRate) : null;
  const displayRate = resolveDisplayRate(matchedRate, sloRate, arm.rates);
  const matchedSummary = displayRate !== null ? summarizeArmAtRate(arm, displayRate) : null;
  const sloFailureReasons = collectSloFailureReasons(arm);
  return {
    targetId: arm.targetId,
    label: arm.label,
    availabilityScope: arm.availabilityScope,
    availabilityScopeLabel: arm.availabilityScopeLabel,
    claimColumn: arm.claimColumn,
    cohortKey: arm.cohortKey,
    campaignId: arm.campaignId,
    profileId: arm.profileId,
    unit: arm.unit,
    observedIdentity: arm.observedIdentity,
    capacityBoundKind: boundKind,
    sustainableThroughput: sustainableSummary ? sustainableSummary.committedPerSec : null,
    sustainableOfferedRatePerSec: sloRate,
    firstFailingHigherRatePerSec: orNull(sloEval.firstFailingHigherRatePerSec),
    highestTestedRatePerSec: orNull(sloEval.highestTestedRatePerSec),
    capacityStateLabel: buildArmCapacityStateText(
      arm, sustainableSummary, matchedSummary, sloFailureReasons,
    ),
    sloFailureReasons,
    matchedRatePerSec: displayRate,
    observedAtMatchedRate: matchedSummary,
    evidenceRunIds: arm.evidenceRunIds,
    ratesSummary: arrayMap(arm.rates, (rate) => summarizeArmAtRate(arm, rate)),
  };
}

function sloEligibilityMapOf(arm) {
  const byRate = arm.capacity && arm.capacity.sloEvaluation ?
    arm.capacity.sloEvaluation.byRate || [] : [];
  return new Map(arrayMap(byRate, (b) => [b.offeredRatePerSec, Boolean(b.eligible)]));
}

// One cohort-wide matched offered rate across every arm in the cohort:
// highest rate mutually SLO-eligible across ALL arms, else lowest common rate.
function selectCohortMatchedRate(arms) {
  if (!Array.isArray(arms) || arms.length === 0) return null;
  const commonRates = arrayFilter(
    arms[0].rates,
    (r) => arrayEvery(arms.slice(1), (a) => arrayIncludes(a.rates, r)),
  );
  if (commonRates.length === 0) return null;
  const sloMaps = arrayMap(arms, sloEligibilityMapOf);
  const mutuallyEligible = arrayFilter(
    commonRates,
    (r) => arrayEvery(sloMaps, (m) => m.get(r) === true),
  );
  return mutuallyEligible.length > 0 ?
    mutuallyEligible[mutuallyEligible.length - 1] : commonRates[0];
}

function computeSustainableRatio(lSum, cSum, compArm) {
  const meta = {
    direction: RATIO_DIRECTION.HIGHER_IS_BETTER,
    comparatorTargetId: compArm.targetId,
    comparatorLabel: compArm.label,
    availabilityScope: compArm.availabilityScope,
    unit: compArm.unit,
    cohortKey: compArm.cohortKey,
    campaignId: compArm.campaignId,
  };
  if (lSum.capacityBoundKind === HEADLINE_STATE.NO_ELIGIBLE_RATE ||
      cSum.capacityBoundKind === HEADLINE_STATE.NO_ELIGIBLE_RATE) {
    return unavailableRatio('slo_miss_no_eligible_rate', meta);
  }
  if (lSum.capacityBoundKind === HEADLINE_STATE.SLO_NOT_PREREGISTERED ||
      cSum.capacityBoundKind === HEADLINE_STATE.SLO_NOT_PREREGISTERED) {
    return unavailableRatio('slo_not_preregistered', meta);
  }
  const hasLower = lSum.capacityBoundKind === HEADLINE_STATE.LOWER_BOUND ||
    cSum.capacityBoundKind === HEADLINE_STATE.LOWER_BOUND;
  return computeDirectionalRatio({
    ...meta,
    lagrangeValue: lSum.sustainableThroughput ? lSum.sustainableThroughput.median : null,
    comparatorValue: cSum.sustainableThroughput ? cSum.sustainableThroughput.median : null,
    boundQualification: hasLower ? 'lower_bound_not_saturated' : 'bounded_ceiling',
  });
}

function buildIncompatibleComparison(baseMeta, unit, incompatibilities) {
  const reason = incompatibilities[0];
  const unavail = (direction, metricUnit) =>
    unavailableRatio(reason, {...baseMeta, direction, unit: metricUnit});
  return {
    ...baseMeta,
    comparable: false,
    incompatibilityReasons: incompatibilities,
    matchedRatePerSec: null,
    sustainableThroughputRatio: unavail(RATIO_DIRECTION.HIGHER_IS_BETTER, unit),
    matchedThroughputRatio: unavail(RATIO_DIRECTION.HIGHER_IS_BETTER, unit),
    p50LatencyRatio: unavail(RATIO_DIRECTION.LOWER_IS_BETTER, 'ms'),
    p95LatencyRatio: unavail(RATIO_DIRECTION.LOWER_IS_BETTER, 'ms'),
    p99LatencyRatio: unavail(RATIO_DIRECTION.LOWER_IS_BETTER, 'ms'),
    wireBytesRatio: unavail(RATIO_DIRECTION.LOWER_IS_BETTER, 'B/decision'),
    costRatio: unavail(RATIO_DIRECTION.LOWER_IS_BETTER, 'USD/1M decisions'),
  };
}

function optionalLowerBetterRatio(baseMeta, unit, missingReason, lVal, cVal) {
  if (lVal === null || cVal === null) {
    return unavailableRatio(missingReason, {
      ...baseMeta, direction: RATIO_DIRECTION.LOWER_IS_BETTER, unit,
    });
  }
  return computeDirectionalRatio({
    ...baseMeta,
    lagrangeValue: lVal,
    comparatorValue: cVal,
    direction: RATIO_DIRECTION.LOWER_IS_BETTER,
    unit,
  });
}

function computeCostRatio(baseMeta, lTel, cTel) {
  const lCost = lTel && lTel.costPerMillionDecisionsUsd ?
    lTel.costPerMillionDecisionsUsd.median : null;
  const cCost = cTel && cTel.costPerMillionDecisionsUsd ?
    cTel.costPerMillionDecisionsUsd.median : null;
  if (lCost === null || cCost === null) {
    return unavailableRatio('cost_not_measured', {
      ...baseMeta, direction: RATIO_DIRECTION.LOWER_IS_BETTER, unit: 'USD/1M decisions',
    });
  }
  if (lTel.costBasis !== cTel.costBasis) {
    return unavailableRatio('cost_basis_mismatch', {
      ...baseMeta, direction: RATIO_DIRECTION.LOWER_IS_BETTER, unit: 'USD/1M decisions',
    });
  }
  return computeDirectionalRatio({
    ...baseMeta,
    lagrangeValue: lCost,
    comparatorValue: cCost,
    direction: RATIO_DIRECTION.LOWER_IS_BETTER,
    unit: 'USD/1M decisions',
  });
}

function medianOfField(summary, field) {
  const dist = summary ? summary[field] : null;
  return dist ? dist.median : null;
}

function medianOfScenarioBField(summary, field) {
  const tel = summary ? summary.scenarioBTelemetry : null;
  const dist = tel ? tel[field] : null;
  return dist ? dist.median : null;
}

function buildPairwiseComparison(lagrangeArm, compArm, cohortMatchedRate) {
  const baseMeta = {
    comparatorTargetId: compArm.targetId,
    comparatorLabel: compArm.label,
    availabilityScope: compArm.availabilityScope,
    availabilityScopeLabel: compArm.availabilityScopeLabel,
    cohortKey: compArm.cohortKey,
    campaignId: compArm.campaignId,
  };
  const incompatibilities = checkPairwiseArmCompatibility(lagrangeArm, compArm);
  if (incompatibilities.length > 0 || cohortMatchedRate === null) {
    const reasons = incompatibilities.length > 0 ?
      incompatibilities : ['missing_common_offered_rate'];
    return buildIncompatibleComparison(baseMeta, compArm.unit, reasons);
  }
  const lSum = buildArmHeadlineSummary(lagrangeArm, cohortMatchedRate);
  const cSum = buildArmHeadlineSummary(compArm, cohortMatchedRate);
  const lAt = lSum.observedAtMatchedRate;
  const cAt = cSum.observedAtMatchedRate;
  const p99Qualified = Boolean(lAt && lAt.p99Qualified && cAt && cAt.p99Qualified);
  return {
    ...baseMeta,
    comparable: true,
    incompatibilityReasons: [],
    matchedRatePerSec: cohortMatchedRate,
    sustainableThroughputRatio: computeSustainableRatio(lSum, cSum, compArm),
    matchedThroughputRatio: computeDirectionalRatio({
      ...baseMeta,
      lagrangeValue: medianOfField(lAt, 'committedPerSec'),
      comparatorValue: medianOfField(cAt, 'committedPerSec'),
      direction: RATIO_DIRECTION.HIGHER_IS_BETTER,
      unit: compArm.unit,
    }),
    p50LatencyRatio: computeDirectionalRatio({
      ...baseMeta,
      lagrangeValue: medianOfField(lAt, 'p50Ms'),
      comparatorValue: medianOfField(cAt, 'p50Ms'),
      direction: RATIO_DIRECTION.LOWER_IS_BETTER,
      unit: 'ms',
    }),
    p95LatencyRatio: computeDirectionalRatio({
      ...baseMeta,
      lagrangeValue: medianOfField(lAt, 'p95Ms'),
      comparatorValue: medianOfField(cAt, 'p95Ms'),
      direction: RATIO_DIRECTION.LOWER_IS_BETTER,
      unit: 'ms',
    }),
    p99LatencyRatio: p99Qualified ? computeDirectionalRatio({
      ...baseMeta,
      lagrangeValue: medianOfField(lAt, 'p99Ms'),
      comparatorValue: medianOfField(cAt, 'p99Ms'),
      direction: RATIO_DIRECTION.LOWER_IS_BETTER,
      unit: 'ms',
    }) : unavailableRatio('p99_tail_unqualified', {
      ...baseMeta, direction: RATIO_DIRECTION.LOWER_IS_BETTER, unit: 'ms',
    }),
    wireBytesRatio: optionalLowerBetterRatio(
      baseMeta, 'B/decision', 'wire_bytes_not_measured',
      medianOfScenarioBField(lAt, 'wireBytesPerDecision'),
      medianOfScenarioBField(cAt, 'wireBytesPerDecision'),
    ),
    costRatio: computeCostRatio(
      baseMeta,
      lAt ? lAt.scenarioBTelemetry : null,
      cAt ? cAt.scenarioBTelemetry : null,
    ),
  };
}

function selectPrimaryLagrangeArm(lagrangeArms) {
  if (lagrangeArms.length === 0) return null;
  const canonical = arrayFind(lagrangeArms, (a) => a.targetId === TARGET_ID.LAGRANGE);
  if (canonical) return canonical;
  const sorted = [...lagrangeArms];
  arraySort(sorted, (a, b) => (a.targetId < b.targetId ? -1 : 1));
  return sorted[0];
}

function collectGroupReasons(group, primaryLagrangeArm, comparatorArms, comparisons) {
  const reasons = [];
  if (!primaryLagrangeArm) reasons.push('missing_lagrange_arm');
  if (comparatorArms.length === 0) reasons.push('missing_comparator_arm');
  for (const arm of group.arms) {
    reasons.push(...checkArmAdmissionEligibility(arm));
    if (arm.crossArmComparability && !arm.crossArmComparability.comparable) {
      reasons.push(...(arm.crossArmComparability.reasons || []));
    }
  }
  for (const comp of comparisons) {
    if (!comp.comparable) reasons.push(...comp.incompatibilityReasons);
  }
  return [...new Set(reasons)].sort();
}

function evaluateCohortGroup(group) {
  const lagrangeArms = arrayFilter(group.arms, (a) => isLagrangeTarget(a.targetId));
  const primaryLagrangeArm = selectPrimaryLagrangeArm(lagrangeArms);
  const secondaryLagrangeArms = primaryLagrangeArm ?
    arrayFilter(lagrangeArms, (a) => a.targetId !== primaryLagrangeArm.targetId) : [];
  const comparatorArms = arrayFilter(group.arms, (a) => !isLagrangeTarget(a.targetId));
  const peerArms = [...secondaryLagrangeArms, ...comparatorArms];
  const cohortMatchedRate = selectCohortMatchedRate(group.arms);
  const comparisons = primaryLagrangeArm ?
    arrayMap(peerArms, (peer) => buildPairwiseComparison(
      primaryLagrangeArm, peer, cohortMatchedRate,
    )) : [];
  const comparableComparisons = arrayFilter(comparisons, (c) => c.comparable);
  const allArmsEligible = group.arms.length >= 2 &&
    arrayEvery(group.arms, (a) => checkArmAdmissionEligibility(a).length === 0);
  const completeComparable = Boolean(primaryLagrangeArm) && comparatorArms.length > 0 &&
    allArmsEligible && cohortMatchedRate !== null &&
    comparableComparisons.length === peerArms.length;
  return {
    ...group,
    cohortMatchedRate,
    completeComparable,
    comparabilityReasons: collectGroupReasons(
      group, primaryLagrangeArm, comparatorArms, comparisons,
    ),
    lagrangeArm: primaryLagrangeArm,
    peerArms,
    comparisons,
    armStatuses: arrayMap(group.arms, (a) => ({
      targetId: a.targetId, label: a.label, status: a.cellStatus, reasons: a.cellReasons,
    })),
  };
}

function groupScenarioCohorts(armCohorts) {
  const byKey = new Map();
  for (const arm of armCohorts) {
    const key = `${arm.cohortKey || 'missing'}::${arm.claimColumn || 'missing'}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.arms.push(arm);
    } else {
      byKey.set(key, {
        groupKey: key, cohortKey: arm.cohortKey, campaignId: arm.campaignId,
        profileId: arm.profileId, claimColumn: arm.claimColumn, startedAt: arm.startedAt,
        executionTarget: arm.executionTarget, harnessGitCommit: arm.harnessGitCommit,
        manifestDigest: arm.manifestDigest, budgetScope: arm.budgetScope,
        unit: arm.unit, arms: [arm],
      });
    }
  }
  return arrayMap([...byKey.values()].sort(compareCohortTime), evaluateCohortGroup);
}

function buildCohortDescriptor(group) {
  if (!group) return null;
  return {
    cohortKey: group.cohortKey,
    campaignId: group.campaignId,
    profileId: group.profileId,
    claimColumn: group.claimColumn,
    startedAt: group.startedAt,
    executionTarget: group.executionTarget,
    harnessGitCommit: group.harnessGitCommit,
    completeComparable: group.completeComparable,
    comparabilityReasons: group.comparabilityReasons,
    armStatuses: group.armStatuses,
  };
}

function buildEmptyTargetStatusRows(matrix, targetIds, defaultColumn) {
  const targetsById = new Map(arrayMap(matrix.targets || [], (t) => [t.targetId, t]));
  return arrayFilter(arrayMap(targetIds, (id) => {
    const target = targetsById.get(id);
    if (!target) return null;
    const cell = target.claims ? target.claims[defaultColumn] : null;
    return {
      targetId: target.targetId,
      label: target.label,
      availabilityScope: availabilityScopeOf(target.targetId),
      availabilityScopeLabel: availabilityScopeLabelOf(target.targetId),
      cellStatus: cell ? cell.status : CLAIM_CELL_STATUS.NOT_MEASURED,
      cellReasons: cell ? cell.reasons : [ADMISSION_REASON.NO_OBSERVATION],
    };
  }), Boolean);
}

function isSameCohortGroup(a, b) {
  return Boolean(a && b && a.cohortKey === b.cohortKey && a.claimColumn === b.claimColumn);
}

function buildCohortNotice(newest, lastComplete, scenarioLabel) {
  if (!newest || isSameCohortGroup(newest, lastComplete)) return null;
  const reasons = newest.comparabilityReasons.length > 0 ?
    ` (${newest.comparabilityReasons.join(', ')})` : '';
  const newestTime = newest.startedAt || 'unknown';
  const completePart = lastComplete ?
    ` Displaying last complete comparable cohort ${lastComplete.campaignId} ` +
      `(${lastComplete.profileId}, started ${lastComplete.startedAt || 'unknown'}).` :
    ' No prior complete comparable cohort exists.';
  return `${scenarioLabel} newest attempted cohort ${newest.campaignId} ` +
    `(${newest.profileId}, started ${newestTime}) is not complete/comparable` +
    `${reasons}.${completePart}`;
}

function buildPopulatedScenarioHeadline(shared, lastComplete) {
  const matchedRate = lastComplete.cohortMatchedRate;
  const lagrangeSummary = buildArmHeadlineSummary(lastComplete.lagrangeArm, matchedRate);
  const peerSummaries = arrayMap(
    lastComplete.peerArms,
    (arm) => buildArmHeadlineSummary(arm, matchedRate),
  );
  const sloEval = lastComplete.lagrangeArm.capacity ?
    lastComplete.lagrangeArm.capacity.sloEvaluation : null;
  return {
    ...shared,
    unit: lastComplete.unit,
    state: lagrangeSummary.capacityBoundKind,
    emptyReason: null,
    matchedRatePerSec: matchedRate,
    slo: sloEval ? sloEval.slo : null,
    cohort: buildCohortDescriptor(lastComplete),
    lastCompleteComparableCohort: buildCohortDescriptor(lastComplete),
    lagrangeArm: lagrangeSummary,
    arms: [lagrangeSummary, ...peerSummaries],
    comparisons: lastComplete.comparisons,
  };
}

function buildScenarioHeadline(matrix, config) {
  const armCohorts = collectScenarioArmCohorts(matrix, config.scenarioKey, config.unit);
  const grouped = groupScenarioCohorts(armCohorts);
  const newestAttempted = grouped.length > 0 ? grouped[grouped.length - 1] : null;
  const completeGroups = arrayFilter(grouped, (g) => g.completeComparable);
  const lastComplete = completeGroups.length > 0 ?
    completeGroups[completeGroups.length - 1] : null;
  const hasNewerNonComparableAttempt = Boolean(newestAttempted) &&
    !isSameCohortGroup(newestAttempted, lastComplete);
  const shared = {
    scenarioKey: config.scenarioKey,
    label: config.label,
    unit: config.unit,
    newestAttemptedCohort: buildCohortDescriptor(newestAttempted),
    hasNewerNonComparableAttempt,
    cohortNotice: hasNewerNonComparableAttempt ?
      buildCohortNotice(newestAttempted, lastComplete, config.label) : null,
    cohorts: arrayMap(grouped, buildCohortDescriptor),
    emptyStatusRows: buildEmptyTargetStatusRows(
      matrix, config.showcaseTargetIds, config.defaultColumn,
    ),
  };
  if (lastComplete) return buildPopulatedScenarioHeadline(shared, lastComplete);
  return {
    ...shared,
    state: HEADLINE_STATE.NO_COMPARABLE_COHORT,
    emptyReason: newestAttempted ?
      'newest_cohort_not_complete_comparable' : 'no_admitted_comparable_cohort',
    matchedRatePerSec: null,
    slo: null,
    cohort: null,
    lastCompleteComparableCohort: null,
    lagrangeArm: null,
    arms: [],
    comparisons: [],
  };
}

function tallyTargetOverviewClaims(targets, overview) {
  for (const target of targets) {
    const claims = target.claims || {};
    for (const col of OVERVIEW_COLUMNS_KEYS) {
      const cell = claims[col];
      if (cell && Object.hasOwn(overview, cell.status)) overview[cell.status] += 1;
    }
  }
}

function countValidSmokeTargets(targets) {
  let valid = 0;
  for (const targetId of SMOKE_TARGETS) {
    const target = arrayFind(targets, (t) => t.targetId === targetId);
    const smoke = target && target.claims ? target.claims['scenarioA/smoke'] : null;
    if (smoke && smoke.status === CLAIM_CELL_STATUS.VALID_OBSERVED) valid += 1;
  }
  return valid;
}

function computeStatusCounts(matrix) {
  const targets = matrix.targets || [];
  const overview = Object.fromEntries(
    arrayMap(Object.values(CLAIM_CELL_STATUS), (s) => [s, 0]),
  );
  tallyTargetOverviewClaims(targets, overview);
  return {
    overview,
    totalTargets: targets.length,
    totalOverviewCells: targets.length * OVERVIEW_COLUMNS_KEYS.length,
    smokeValid: countValidSmokeTargets(targets),
    smokeTotal: SMOKE_TARGETS.length,
  };
}

function extractObservedVersionEntry(target) {
  const claims = target.claims || {};
  const cap = claims.scenarioA;
  const smoke = claims['scenarioA/smoke'];
  const capValid = cap && cap.status === CLAIM_CELL_STATUS.VALID_OBSERVED;
  const active = capValid ? cap :
    (smoke && smoke.status === CLAIM_CELL_STATUS.VALID_OBSERVED ? smoke : null);
  const id = active && active.metrics ? active.metrics.observedIdentity : null;
  if (!id) return null;
  return {
    targetId: target.targetId,
    label: target.label,
    availabilityScopeLabel: availabilityScopeLabelOf(target.targetId),
    reportedVersion: orNull(id.reportedVersion),
    productRevision: orNull(id.productRevision),
    harnessGitCommit: orNull(id.harnessGitCommit),
    claimScope: capValid ? 'scenarioA/capacity' : 'scenarioA/smoke',
  };
}

function collectObservedVersions(matrix) {
  return arrayFilter(arrayMap(matrix.targets || [], extractObservedVersionEntry), Boolean);
}

function isCohortInvalidated(cohortDescriptor) {
  if (arrayIncludes(cohortDescriptor.comparabilityReasons || [], 'arm_invalidated')) return true;
  return arraySome(
    cohortDescriptor.armStatuses || [],
    (arm) => hasInvalidatedReason(arm.reasons),
  );
}

function resolveLatestObservedAt(matrix, scenarioA, scenarioB) {
  const candidates = [];
  if (matrix.headlineContext && matrix.headlineContext.latestObservedAt) {
    candidates.push(matrix.headlineContext.latestObservedAt);
  }
  for (const s of [scenarioA, scenarioB]) {
    for (const c of s.cohorts) {
      if (c.startedAt && !isCohortInvalidated(c)) candidates.push(c.startedAt);
    }
  }
  const sorted = arrayFilter(candidates, (ts) => numberIsFinite(dateParse(ts)))
    .sort((a, b) => dateParse(a) - dateParse(b));
  return sorted.length > 0 ? sorted[sorted.length - 1] : null;
}

function buildScopeSummary(matrix, scenarioA, scenarioB) {
  const observedVersions = collectObservedVersions(matrix);
  const ctxCommits = matrix.headlineContext ?
    matrix.headlineContext.observedHarnessCommits || [] : [];
  const harnessCommits = [...new Set(arrayFilter([
    ...ctxCommits,
    ...arrayMap(observedVersions, (v) => v.harnessGitCommit),
    scenarioA.cohort ? scenarioA.cohort.harnessGitCommit : null,
    scenarioB.cohort ? scenarioB.cohort.harnessGitCommit : null,
  ], Boolean))].sort();
  const statusCounts = computeStatusCounts(matrix);
  const comparableCohortCount =
    (scenarioA.state !== HEADLINE_STATE.NO_COMPARABLE_COHORT ? 1 : 0) +
    (scenarioB.state !== HEADLINE_STATE.NO_COMPARABLE_COHORT ? 1 : 0);
  return {
    latestObservedAt: resolveLatestObservedAt(matrix, scenarioA, scenarioB),
    observedHarnessCommits: harnessCommits,
    observedVersions,
    statusCounts,
    comparableCohortCount,
    topologySummary: 'HA (RF=3) clusters kept distinct from single-primary PostgreSQL controls; ' +
      `${statusCounts.totalTargets} advertised configurations`,
    sufficiencyRuleId: orNull(matrix.sufficiencyRuleId),
    coverageManifestId: orNull(matrix.coverageManifestId),
  };
}

/**
 * Build the single canonical reader-first headline view model shared by
 * Markdown (README.md), HTML (index.html), and SVG (comparative-overview.svg).
 * @param {Object} matrix
 * @return {Object}
 */
function buildComparativeHeadlineViewModel(matrix) {
  const scenarioA = buildScenarioHeadline(matrix, {
    scenarioKey: 'scenarioA',
    label: 'Scenario A (Conventional OLTP)',
    defaultColumn: 'scenarioA',
    unit: 'tx/s',
    showcaseTargetIds: SCENARIO_A_HEADLINE_TARGETS,
  });
  const scenarioB = buildScenarioHeadline(matrix, {
    scenarioKey: 'scenarioB',
    label: 'Scenario B (Data-Local Nested Decisions)',
    defaultColumn: 'scenarioB/one-remote-stage',
    unit: 'decisions/s',
    showcaseTargetIds: SCENARIO_B_HEADLINE_TARGETS,
  });
  return {
    schema: 'lagrange-comparative-headline-view-model/v1',
    estimator: ESTIMATOR_PAIRED_MEDIAN,
    scope: buildScopeSummary(matrix, scenarioA, scenarioB),
    scenarioA,
    scenarioB,
  };
}

export {
  AVAILABILITY_SCOPE,
  ESTIMATOR_PAIRED_MEDIAN,
  HEADLINE_STATE,
  RATIO_DIRECTION,
  buildComparativeHeadlineViewModel,
  computeDirectionalRatio,
};
