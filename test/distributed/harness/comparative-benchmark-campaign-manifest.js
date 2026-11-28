/**
 * The frozen manifest a comparative-benchmark campaign runs from, written and
 * digested BEFORE any run: targets x scenario x subkind x offered rate x
 * repetition in the counter-balanced order of the paired sweep owner
 * (oltp-paired-sweep-plan.js), with every dataset/plan/profile digest taken
 * from the canonical owners (never a label hash, D15), the warm-up and the
 * SLO. Runs carry only those plan variables: claims without execution
 * (Scenario B/C, scale-out, partition, movement, RTT, recovery, backfill) are
 * declared by stream A's coverage manifest (comparative-coverage-manifest.js)
 * as not-measured/blocked cells, never as knobs on a run (D12, D22).
 */
import {createHash} from 'node:crypto';

import {
  BENCHMARK_OPERATION_FAMILY,
  BENCHMARK_PROFILE_CLASS,
  BENCHMARK_WORKLOAD_PROFILE,
} from './benchmark-workload-dispatch.js';
import {benchmarkCanonicalDigest} from './benchmark-operation-outcome.js';
import {COMPARISON_VIEW} from './comparative-system-budget.js';
import {
  buildOltpBaselineDataset,
  hashOltpBaselineDataset,
} from './oltp-baseline-dataset.js';
import {
  buildOltpBaselinePlan,
  hashOltpBaselineMeasurementPlan,
} from './oltp-baseline-workload.js';
import {OLTP_OPEN_LOOP_PROFILE} from './oltp-open-loop-step-owner.js';
import {OLTP_PAIRED_RETRY_POLICY} from './oltp-paired-retry-owner.js';
import {
  OLTP_SCENARIO_A_SEMANTIC_PROFILE,
  hashScenarioASemanticProfile,
} from './oltp-scenario-a-semantic-profile.js';
import {
  OLTP_PAIRED_SWEEP_SYSTEM,
  buildScenarioAPairedSweepPlan,
} from './oltp-paired-sweep-plan.js';
import {
  arrayIncludes,
  arrayIsArray,
  arrayMap,
  numberIsFinite,
  numberIsSafeInteger,
  stringPadStart,
  stringTrim,
} from './real-product-captured-intrinsics.js';
import {COMPARATIVE_TARGET} from './real-product-cluster-deployers.js';
import {
  DEFAULT_READINESS,
  RUN_CLASS,
  requireCampaignId,
} from './real-product-deployment-contract.js';

const MANIFEST_SCHEMA = 'lagrange-comparative-campaign-manifest/v1';
const SCENARIO_A = 'scenarioA';
const RUN_ORDINAL_WIDTH = 3;

const SMOKE_WORKLOAD_PROFILE =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_A_SMOKE];
const CAPACITY_WORKLOAD_PROFILE =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_A_OLTP];
const RESEARCH_WORKLOAD_PROFILE =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_A_RESEARCH];
const PLAN_KIND = Object.freeze({SMOKE: 'smoke', CAPACITY: 'capacity', RESEARCH: 'research'});
const SMOKE_EXECUTION_ORDER = 'recorded-not-counterbalanced';
const STRATEGY_TRANSITION_KIND = Object.freeze({
  FRESH_DEPLOYMENT: 'fresh-deployment',
  RETAINED_PROCESS: 'retained-process',
});
const GROUP_ORDINAL_PREFIX = 'g';
const MIN_TRIALS = 1;

// A smoke campaign is not a comparison: one run per arm at one offered rate,
// in the recorded order of its targets (not counter-balanced), no sweep plan.
const COMPARATIVE_SMOKE_PROFILE = Object.freeze({
  id: 'comparative-smoke-v2',
  supersedes: 'comparative-smoke-v1',
  supersededBecause: 'v1 ran the capacity sweep shape (36 fresh deployments) for a smoke',
  kind: PLAN_KIND.SMOKE,
  comparable: false,
  runClass: RUN_CLASS.SMOKE,
  profileClass: BENCHMARK_PROFILE_CLASS.SMOKE,
  offeredRatePerSec: 5,
  // The smoke claim of stream A's coverage manifest (scenarioA/smoke, smoke
  // targets lagrange, tidb-tikv, pg-single-primary) and the workload
  // dispatch's smoke family share the subkind; the dispatch owns the workload.
  subkind: 'smoke',
  workloadSubkind: 'smoke',
  workloadProfileId: SMOKE_WORKLOAD_PROFILE.id,
  campaignBudgetMinutes: 60,
  slo: Object.freeze({p99Ms: 2000, maxErrorRate: 0.05}),
  workload: SMOKE_WORKLOAD_PROFILE.workload,
});

// A research campaign measures one product on one substrate: one run per
// target at one offered rate, one fresh deployment per run, never comparable,
// never admissible and never published (the admission reason and the store
// refusal). The workload is the smoke configuration, frozen in the plan.
// A research run's formation time is a measurement, not a gate: the plan declares the
// wait. The default is the shared comparative deadline; the bound keeps a campaign finite.
const MS_PER_SECOND = 1000;
const DEFAULT_FORMATION_WAIT_SECONDS = DEFAULT_READINESS.formationDeadlineMs / MS_PER_SECOND;
const MAX_FORMATION_WAIT_SECONDS = 1800;

const COMPARATIVE_RESEARCH_PROFILE = Object.freeze({
  id: 'comparative-research-v1',
  kind: PLAN_KIND.RESEARCH,
  comparable: false,
  runClass: RUN_CLASS.PUBLISHABLE,
  profileClass: BENCHMARK_PROFILE_CLASS.RESEARCH,
  offeredRatePerSec: 5,
  subkind: BENCHMARK_PROFILE_CLASS.RESEARCH,
  workloadSubkind: BENCHMARK_PROFILE_CLASS.RESEARCH,
  workloadProfileId: RESEARCH_WORKLOAD_PROFILE.id,
  formationWaitSeconds: DEFAULT_FORMATION_WAIT_SECONDS,
  campaignBudgetMinutes: 120,
  slo: Object.freeze({p99Ms: 2000, maxErrorRate: 0.05}),
  workload: SMOKE_WORKLOAD_PROFILE.workload,
});

// A capacity campaign compares: the v2 paired sweep (counter-balanced system
// order and rate direction, balanced repetitions) over the capacity family.
const COMPARATIVE_CAPACITY_PROFILE = Object.freeze({
  id: 'comparative-capacity-v1',
  kind: PLAN_KIND.CAPACITY,
  comparable: true,
  runClass: RUN_CLASS.PUBLISHABLE,
  profileClass: 'capacity',
  subkind: 'main',
  workloadSubkind: 'main',
  workloadProfileId: CAPACITY_WORKLOAD_PROFILE.id,
  campaignBudgetMinutes: 240,
  slo: Object.freeze({p99Ms: 2000, maxErrorRate: 0.05}),
  workload: SMOKE_WORKLOAD_PROFILE.workload,
  sweep: Object.freeze({
    comparisonView: COMPARISON_VIEW.ARCHITECTURE_NATIVE,
    offeredRatesPerSec: Object.freeze([5, 10]),
  }),
});

/**
 * The research profile with a declared formation wait, or a refusal.
 * @param {number} seconds whole seconds, 1 to MAX_FORMATION_WAIT_SECONDS
 * @return {Object} the frozen profile
 */
function researchProfileWithFormationWait(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_FORMATION_WAIT_SECONDS) {
    throw new Error('the formation wait is whole seconds from 1 to ' +
      `${MAX_FORMATION_WAIT_SECONDS}, got ${seconds}`);
  }
  return Object.freeze({...COMPARATIVE_RESEARCH_PROFILE, formationWaitSeconds: seconds});
}

/**
 * A research profile that declares the product source it tests (the plan then carries it).
 * @param {Object} profile a research profile
 * @param {{declaredCommit: string, sourceFingerprintExpected: string}} product
 * @return {Object} the frozen profile
 */
function researchProfileWithProduct(profile, {declaredCommit, sourceFingerprintExpected}) {
  return Object.freeze({...profile, product: Object.freeze({declaredCommit,
    sourceFingerprintExpected})});
}

function normalizeStrategyParameters(strategyId, rawParams) {
  if (rawParams === undefined) return Object.freeze({});
  if (!rawParams || typeof rawParams !== 'object' || arrayIsArray(rawParams)) {
    throw new Error(`research strategy ${strategyId} parameters must be an object`);
  }
  return deepFreeze({...rawParams});
}

function normalizeTrialStrategy(item, index) {
  if (typeof item === 'string') {
    const strategyId = stringTrim(item);
    if (!strategyId) throw new Error(`research strategy at index ${index} must be non-empty`);
    return Object.freeze({strategyId, parameters: Object.freeze({})});
  }
  const isObj = Boolean(item && typeof item === 'object' && !arrayIsArray(item));
  const strategyId = isObj && typeof item.strategyId === 'string' ?
    stringTrim(item.strategyId) : '';
  if (!strategyId) {
    throw new Error(`research strategy at index ${index} requires a non-empty strategyId`);
  }
  return Object.freeze({
    strategyId,
    parameters: normalizeStrategyParameters(strategyId, item.parameters),
  });
}

function validatePositiveTrialCount(trials) {
  if (trials === undefined) return;
  if (!numberIsSafeInteger(trials) || trials < MIN_TRIALS) {
    throw new Error(`research session trials must be an integer >= 1, got ${trials}`);
  }
}

function validatePositiveOfferedRate(offeredRatePerSec) {
  if (offeredRatePerSec === undefined) return;
  if (!numberIsFinite(offeredRatePerSec) || offeredRatePerSec <= 0) {
    throw new Error(
      `research session offeredRatePerSec must be a positive number, got ${offeredRatePerSec}`,
    );
  }
}

function validateSafeIntegerAtLeast(value, name, min) {
  if (value === undefined) return;
  if (!numberIsSafeInteger(value) || value < min) {
    throw new Error(`research session ${name} must be an integer >= ${min}, got ${value}`);
  }
}

function resolveWorkersOption(workers, concurrency) {
  if (workers !== undefined && concurrency !== undefined) {
    throw new Error('research session cannot specify both workers and concurrency');
  }
  const resolved = workers ?? concurrency;
  validateSafeIntegerAtLeast(resolved, 'workers', 1);
  return resolved;
}

function resolveMeasurementOpsPerWorker({
  measuredOperations,
  sampleSize,
  measurementOperationsPerWorker,
  effectiveWorkers,
}) {
  if (measuredOperations !== undefined && sampleSize !== undefined) {
    throw new Error('research session cannot specify both measuredOperations and sampleSize');
  }
  const totalMeasured = measuredOperations ?? sampleSize;
  validateSafeIntegerAtLeast(
    measurementOperationsPerWorker,
    'measurementOperationsPerWorker',
    1,
  );
  if (totalMeasured === undefined) return measurementOperationsPerWorker;
  if (measurementOperationsPerWorker !== undefined) {
    throw new Error(
      'research session cannot specify both measuredOperations and measurementOperationsPerWorker',
    );
  }
  validateSafeIntegerAtLeast(totalMeasured, 'measuredOperations', 1);
  if (totalMeasured % effectiveWorkers !== 0) {
    throw new Error(
      `research session measuredOperations (${totalMeasured}) must be a multiple of ` +
        `workers (${effectiveWorkers})`,
    );
  }
  return totalMeasured / effectiveWorkers;
}

function resolveResearchWorkloadOverrides(options = {}, baseWorkload) {
  const workers = resolveWorkersOption(options.workers, options.concurrency);
  const effectiveWorkers = workers ?? baseWorkload.workers;
  const measurementOperationsPerWorker = resolveMeasurementOpsPerWorker({
    measuredOperations: options.measuredOperations,
    sampleSize: options.sampleSize,
    measurementOperationsPerWorker: options.measurementOperationsPerWorker,
    effectiveWorkers,
  });
  validateSafeIntegerAtLeast(
    options.warmupOperationsPerWorker,
    'warmupOperationsPerWorker',
    0,
  );
  const warmupOperationsPerWorker = options.warmupOperationsPerWorker;
  if (workers === undefined &&
      measurementOperationsPerWorker === undefined &&
      warmupOperationsPerWorker === undefined) {
    return undefined;
  }
  return Object.freeze({
    ...baseWorkload,
    ...(workers === undefined ? {} : {workers}),
    ...(measurementOperationsPerWorker === undefined ? {} : {measurementOperationsPerWorker}),
    ...(warmupOperationsPerWorker === undefined ? {} : {warmupOperationsPerWorker}),
  });
}

function normalizeStrategiesList(strategies, trials) {
  if (strategies === undefined || strategies === null) return undefined;
  if (!arrayIsArray(strategies) || strategies.length === 0) {
    throw new Error('research session strategies must be a non-empty array');
  }
  const normalizedStrategies = Object.freeze(arrayMap(strategies, normalizeTrialStrategy));
  if (trials !== undefined && normalizedStrategies.length > trials) {
    throw new Error(
      `research session strategies count (${normalizedStrategies.length}) ` +
        `exceeds trials (${trials})`,
    );
  }
  return normalizedStrategies;
}

function normalizeResearchSessionOptions(
  options = {},
  baseWorkload = COMPARATIVE_RESEARCH_PROFILE.workload,
) {
  const {trials, strategies, offeredRatePerSec} = options;
  validatePositiveTrialCount(trials);
  validatePositiveOfferedRate(offeredRatePerSec);
  const normalizedStrategies = normalizeStrategiesList(strategies, trials);
  const workload = resolveResearchWorkloadOverrides(options, baseWorkload);
  return {
    trials,
    strategies: normalizedStrategies,
    offeredRatePerSec,
    workload,
  };
}

/**
 * A research profile configured for a multi-trial warm-cluster experiment session
 * or custom research load controls.
 * @param {Object} profileOrOptions a research profile or session options
 * @param {Object} [maybeOptions]
 * @return {Object} the frozen profile
 */
function researchProfileWithSession(profileOrOptions, maybeOptions) {
  const hasProfile = Boolean(profileOrOptions && typeof profileOrOptions === 'object' &&
    profileOrOptions.kind === PLAN_KIND.RESEARCH);
  const baseProfile = hasProfile ? profileOrOptions : COMPARATIVE_RESEARCH_PROFILE;
  const rawOptions = (hasProfile ? maybeOptions : profileOrOptions) ?? {};
  const {trials, strategies, offeredRatePerSec, workload} =
    normalizeResearchSessionOptions(rawOptions, baseProfile.workload);
  return Object.freeze({
    ...baseProfile,
    ...(trials === undefined ? {} : {trials}),
    ...(strategies === undefined ? {} : {strategies}),
    ...(offeredRatePerSec === undefined ? {} : {offeredRatePerSec}),
    ...(workload === undefined ? {} : {workload}),
  });
}

/**
 * The readiness budget a plan's formation wait gives the one readiness owner: the
 * wall-clock deadline of the formation and as many attempts as the deadline holds at
 * the shared poll interval (so a single stage may use the whole wait).
 * @param {number} seconds the plan's formationWaitSeconds
 * @return {{formationDeadlineMs: number, attempts: number}}
 */
function researchReadinessBudget(seconds) {
  const formationDeadlineMs = seconds * MS_PER_SECOND;
  return {formationDeadlineMs,
    attempts: Math.max(DEFAULT_READINESS.attempts,
      Math.ceil(formationDeadlineMs / DEFAULT_READINESS.intervalMs))};
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${arrayMap(value, canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${arrayMap(Object.keys(value).sort(),
      (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function digestCampaignManifest(body) {
  return `sha256:${createHash('sha256').update(canonicalJson(body)).digest('hex')}`;
}

function sha(hex) {
  return `sha256:${hex}`;
}

function requireTargets(targets) {
  const known = Object.values(COMPARATIVE_TARGET);
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('a comparative campaign needs at least one target');
  }
  for (const target of targets) {
    if (!arrayIncludes(known, target)) throw new Error(`unknown comparative target ${target}`);
  }
  return [...new Set(targets)];
}

// The comparison system each target's arm runs (the sweep owner's and the
// workload dispatch's vocabulary). Two PostgreSQL arms in one campaign would
// be one system twice; the sweep owner refuses that.
const SYSTEM_OF_TARGET = Object.freeze({
  [COMPARATIVE_TARGET.LAGRANGE]: OLTP_PAIRED_SWEEP_SYSTEM.LAGRANGE,
  [COMPARATIVE_TARGET.TIDB_TIKV]: OLTP_PAIRED_SWEEP_SYSTEM.TIDB_TIKV,
  [COMPARATIVE_TARGET.PG_SINGLE_PRIMARY]: OLTP_PAIRED_SWEEP_SYSTEM.POSTGRESQL,
  [COMPARATIVE_TARGET.PG_SYNC_STANDBY_HA]: OLTP_PAIRED_SWEEP_SYSTEM.POSTGRESQL,
});

// Every system leads equally often and both rate directions are equally
// represented (the sweep owner's rule): the smallest such repetition count.
function minimumRepetitions(systemCount) {
  return systemCount % 2 === 0 ? systemCount : systemCount * 2;
}

// The digests of the canonical owners, without a sweep plan (smoke).
function smokePlanOf(profile, systems) {
  const workloadPlan = buildOltpBaselinePlan(profile.workload);
  return {
    sweepProfileId: null, sweepPlanDigest: null, executionOrder: SMOKE_EXECUTION_ORDER,
    datasetDigest: sha(hashOltpBaselineDataset(buildOltpBaselineDataset(profile.workload))),
    workloadPlanDigest: benchmarkCanonicalDigest(workloadPlan),
    measurementPlanDigest: sha(hashOltpBaselineMeasurementPlan(workloadPlan)),
    semanticProfileId: OLTP_SCENARIO_A_SEMANTIC_PROFILE.id,
    semanticProfileDigest: sha(hashScenarioASemanticProfile()),
    openLoopProfileId: OLTP_OPEN_LOOP_PROFILE.id, retryPolicyId: OLTP_PAIRED_RETRY_POLICY.id,
    workloadProfileId: profile.workloadProfileId, systems, profileClass: profile.profileClass,
    slo: profile.slo, workload: profile.workload,
    warmup: {operationsPerWorker: profile.workload.warmupOperationsPerWorker,
      beforeMeasurement: true},
    ...(profile.formationWaitSeconds === undefined ? {} :
      {formationWaitSeconds: profile.formationWaitSeconds}),
    ...(profile.product === undefined ? {} : {product: profile.product}),
  };
}

function runOf({campaignId, profile, targetId, offeredRatePerSec, repetition, orderIndex}) {
  return {runId: `${campaignId}-r${stringPadStart(String(orderIndex + 1),
    RUN_ORDINAL_WIDTH, '0')}`,
  claimKey: `${targetId}/${SCENARIO_A}/${profile.subkind}/${offeredRatePerSec}/${repetition}`,
  targetId, system: SYSTEM_OF_TARGET[targetId], scenario: SCENARIO_A,
  subkind: profile.subkind, workloadSubkind: profile.workloadSubkind,
  offeredRatePerSec, repetition, orderIndex, freshDeployment: true};
}

function appendResearchTargetRuns({runs, campaignId, profile, targetId, groupIndex}) {
  const session = normalizeResearchSessionOptions({
    trials: profile.trials,
    strategies: profile.strategies,
  });
  const strategies = session.strategies ?? null;
  const trialCount = session.trials ?? (strategies ? strategies.length : MIN_TRIALS);
  const isSession = trialCount > MIN_TRIALS || strategies !== null;
  if (!isSession) {
    runs.push(runOf({campaignId, profile, targetId, repetition: MIN_TRIALS,
      offeredRatePerSec: profile.offeredRatePerSec, orderIndex: runs.length}));
    return;
  }
  const groupOrdinal = stringPadStart(String(groupIndex + 1), RUN_ORDINAL_WIDTH, '0');
  const deploymentGroup = `${campaignId}-${targetId}-${GROUP_ORDINAL_PREFIX}${groupOrdinal}`;
  for (let trialIndex = MIN_TRIALS; trialIndex <= trialCount; trialIndex += 1) {
    const base = runOf({campaignId, profile, targetId, repetition: trialIndex,
      offeredRatePerSec: profile.offeredRatePerSec, orderIndex: runs.length});
    const strategyEntry = strategies ?
      strategies[(trialIndex - 1) % strategies.length] : null;
    const transitionKind = trialIndex === MIN_TRIALS ?
      STRATEGY_TRANSITION_KIND.FRESH_DEPLOYMENT :
      STRATEGY_TRANSITION_KIND.RETAINED_PROCESS;
    runs.push({
      ...base,
      deploymentGroup,
      trialIndex,
      trialCount,
      freshDeployment: trialIndex === MIN_TRIALS,
      ...(strategyEntry ? {
        strategy: {
          strategyId: strategyEntry.strategyId,
          parameters: strategyEntry.parameters,
          transitionKind,
        },
      } : {}),
    });
  }
}

function planOf(sweep, profile) {
  const identity = sweep.identity;
  return {
    sweepProfileId: sweep.profile.id,
    sweepPlanDigest: sha(sweep.sweepPlanSha256),
    datasetDigest: sha(identity.datasetSha256),
    workloadPlanDigest: sha(identity.workloadPlanSha256),
    measurementPlanDigest: sha(identity.measurementPlanSha256),
    semanticProfileId: identity.semanticProfileId,
    semanticProfileDigest: sha(identity.semanticProfileSha256),
    openLoopProfileId: identity.openLoopProfileId,
    retryPolicyId: identity.retryPolicyId,
    comparisonView: identity.comparisonView,
    workloadProfileId: profile.workloadProfileId,
    systems: identity.systems,
    profileClass: profile.profileClass,
    slo: identity.slo,
    workload: profile.workload,
    warmup: {operationsPerWorker: profile.workload.warmupOperationsPerWorker,
      beforeMeasurement: sweep.profile.warmupBeforeMeasurement},
  };
}

/**
 * @param {{campaignId: string, profile: Object, targets: Array<string>}} input
 * @return {Object} the frozen manifest with its `manifestDigest`
 */
function buildComparativeCampaignManifest({campaignId, profile, targets}) {
  requireCampaignId(campaignId);
  const selected = requireTargets(targets);
  const systems = arrayMap(selected, (target) => SYSTEM_OF_TARGET[target]);
  if (new Set(systems).size !== systems.length) {
    throw new Error('Scenario A campaign compared systems contain duplicates');
  }
  const runs = [];
  let plan;
  if (profile.kind === PLAN_KIND.SMOKE) {
    for (const targetId of selected) {
      runs.push(runOf({campaignId, profile, targetId, repetition: 1,
        offeredRatePerSec: profile.offeredRatePerSec, orderIndex: runs.length}));
    }
    plan = smokePlanOf(profile, systems);
  } else if (profile.kind === PLAN_KIND.RESEARCH) {
    selected.forEach((targetId, groupIndex) => {
      appendResearchTargetRuns({runs, campaignId, profile, targetId, groupIndex});
    });
    plan = smokePlanOf(profile, systems);
  } else {
    const sweep = buildScenarioAPairedSweepPlan({...profile.sweep, slo: profile.slo,
      workload: profile.workload, systems, repetitions: minimumRepetitions(systems.length)});
    const targetOf = new Map(arrayMap(selected, (target) => [SYSTEM_OF_TARGET[target],
      target]));
    for (const pair of sweep.pairs) {
      for (const targetId of arrayMap(pair.systemOrder, (system) => targetOf.get(system))) {
        runs.push(runOf({campaignId, profile, targetId, repetition: pair.repetition,
          offeredRatePerSec: pair.offeredRatePerSec, orderIndex: runs.length}));
      }
    }
    plan = planOf(sweep, profile);
  }
  const body = {schema: MANIFEST_SCHEMA, campaignId, profileId: profile.id,
    comparable: profile.comparable, runClass: profile.runClass,
    campaignBudgetMinutes: profile.campaignBudgetMinutes, targets: selected, plan, runs};
  return deepFreeze({...body, manifestDigest: digestCampaignManifest(body)});
}

export {
  COMPARATIVE_CAPACITY_PROFILE,
  COMPARATIVE_RESEARCH_PROFILE,
  COMPARATIVE_SMOKE_PROFILE,
  STRATEGY_TRANSITION_KIND,
  buildComparativeCampaignManifest,
  canonicalJson,
  digestCampaignManifest,
  researchProfileWithFormationWait,
  researchProfileWithProduct,
  researchProfileWithSession,
  researchReadinessBudget,
};
