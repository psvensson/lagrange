/**
 * The frozen manifest a comparative-benchmark campaign runs from, written and
 * digested BEFORE any run: targets x scenario x subkind x offered rate x
 * repetition in the counter-balanced order of the paired sweep owner, with
 * every dataset/plan/profile digest taken from the canonical owners (never a
 * label hash, D15), the warm-up and the SLO.
 *
 * Separates exact configuration identity (`targetId` / `configurationId`) from
 * engine/system family (`system` / `engineFamily`) and `executionMode` through
 * `scenario-b-configuration-registry.js`, so multi-configuration campaigns
 * (e.g. all 4 PostgreSQL deployments or all 14 configurations) run without
 * colliding on engine family.
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';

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
  arrayEvery,
  arrayIncludes,
  arrayIsArray,
  arrayMap,
  numberIsFinite,
  numberIsSafeInteger,
  stringPadStart,
  stringTrim,
} from './real-product-captured-intrinsics.js';

const arraySlice = Function.call.bind(Array.prototype.slice);
import {COMPARATIVE_TARGET} from './real-product-cluster-deployers.js';
import {
  DEFAULT_READINESS,
  POSTGRES_IMAGE_DEFAULT,
  RUN_CLASS,
  TIDB_IMAGE_DEFAULT,
  requireCampaignId,
} from './real-product-deployment-contract.js';
import {
  getScenarioBConfiguration,
  isKnownScenarioBTargetId,
} from './scenario-b-configuration-registry.js';
import {
  SCENARIO_B_V3_REALIZED_PROFILE,
} from './scenario-b-dynamic-investigation-dataset.js';
import {
  SCENARIO_B_SEMANTIC_PROFILE,
  SCENARIO_B_SEMANTIC_PROFILE_DIGEST,
  describeScenarioBWorkloadIdentity,
} from './scenario-b-run.js';
import {
  COMPARATIVE_SCENARIO_B_SEVEN_NODE_PILOT_PROFILE,
  VM_PROVISIONING_MODE,
  buildCampaignSpendPreflight,
  buildSevenNodeCampaignBudgetPreflight,
  evaluateCampaignSpendAdmission,
  evaluateSevenNodeCampaignSpendAdmission,
  readCampaignSpendLedger,
  reconcileCampaignSpendAllocation,
  reserveCampaignSpendAllocation,
  verifyProjectScopedClusterCleanup,
} from './scenario-b-seven-node-budget-preflight.js';

const MANIFEST_SCHEMA = 'lagrange-comparative-campaign-manifest/v1';
const SCENARIO_A = 'scenarioA';
const SCENARIO_B = 'scenarioB';
const RUN_ORDINAL_WIDTH = 3;

const SMOKE_WORKLOAD_PROFILE =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_A_SMOKE];
const CAPACITY_WORKLOAD_PROFILE =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_A_OLTP];
const RESEARCH_WORKLOAD_PROFILE =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_A_RESEARCH];
const SCENARIO_B_SMOKE_WORKLOAD_PROFILE =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_B_SMOKE];
const SCENARIO_B_CAPACITY_WORKLOAD_PROFILE =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_B_RISK_DECISION];
const SCENARIO_B_RESEARCH_WORKLOAD_PROFILE =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_B_RESEARCH];

const PLAN_KIND = Object.freeze({SMOKE: 'smoke', CAPACITY: 'capacity', RESEARCH: 'research'});
const SMOKE_EXECUTION_ORDER = 'recorded-not-counterbalanced';
const COUNTERBALANCED_EXECUTION_ORDER = 'alternate-rate-direction-and-rotate-configuration-order';
const STRATEGY_TRANSITION_KIND = Object.freeze({
  FRESH_DEPLOYMENT: 'fresh-deployment',
  RETAINED_PROCESS: 'retained-process',
});
const GROUP_ORDINAL_PREFIX = 'g';
const MIN_TRIALS = 1;

const COMPARATIVE_SMOKE_PROFILE = Object.freeze({
  id: 'comparative-smoke-v2',
  supersedes: 'comparative-smoke-v1',
  supersededBecause: 'v1 ran the capacity sweep shape (36 fresh deployments) for a smoke',
  kind: PLAN_KIND.SMOKE,
  scenario: SCENARIO_A,
  comparable: false,
  runClass: RUN_CLASS.SMOKE,
  profileClass: BENCHMARK_PROFILE_CLASS.SMOKE,
  offeredRatePerSec: 5,
  subkind: 'smoke',
  workloadSubkind: 'smoke',
  workloadProfileId: SMOKE_WORKLOAD_PROFILE.id,
  campaignBudgetMinutes: 60,
  slo: Object.freeze({p99Ms: 2000, maxErrorRate: 0.05}),
  workload: SMOKE_WORKLOAD_PROFILE.workload,
});

const MS_PER_SECOND = 1000;
const DEFAULT_FORMATION_WAIT_SECONDS = DEFAULT_READINESS.formationDeadlineMs / MS_PER_SECOND;
const MAX_FORMATION_WAIT_SECONDS = 1800;

const COMPARATIVE_RESEARCH_PROFILE = Object.freeze({
  id: 'comparative-research-v1',
  kind: PLAN_KIND.RESEARCH,
  scenario: SCENARIO_A,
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

const COMPARATIVE_CAPACITY_PROFILE = Object.freeze({
  id: 'comparative-capacity-v1',
  kind: PLAN_KIND.CAPACITY,
  scenario: SCENARIO_A,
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

const COMPARATIVE_SCENARIO_B_SMOKE_PROFILE = Object.freeze({
  id: 'comparative-scenario-b-smoke-v1',
  kind: PLAN_KIND.SMOKE,
  scenario: SCENARIO_B,
  comparable: false,
  runClass: RUN_CLASS.SMOKE,
  profileClass: BENCHMARK_PROFILE_CLASS.SMOKE,
  offeredRatePerSec: 10,
  subkind: 'smoke',
  workloadSubkind: 'smoke',
  workloadProfileId: SCENARIO_B_SMOKE_WORKLOAD_PROFILE.id,
  campaignBudgetMinutes: 60,
  slo: Object.freeze({p99Ms: 100, maxErrorRate: 0.01}),
  workload: SCENARIO_B_SMOKE_WORKLOAD_PROFILE.workload,
});

const COMPARATIVE_SCENARIO_B_CAPACITY_PROFILE = Object.freeze({
  id: 'comparative-scenario-b-capacity-v1',
  kind: PLAN_KIND.CAPACITY,
  scenario: SCENARIO_B,
  comparable: true,
  runClass: RUN_CLASS.PUBLISHABLE,
  profileClass: BENCHMARK_PROFILE_CLASS.CAPACITY,
  subkind: 'fan-out',
  workloadSubkind: 'fan-out',
  workloadProfileId: SCENARIO_B_CAPACITY_WORKLOAD_PROFILE.id,
  campaignBudgetMinutes: 240,
  slo: Object.freeze({p99Ms: 100, maxErrorRate: 0.01}),
  workload: Object.freeze({
    ...SCENARIO_B_CAPACITY_WORKLOAD_PROFILE.workload,
    targetGraphShape: 'fan-out',
  }),
  sweep: Object.freeze({
    comparisonView: COMPARISON_VIEW.ARCHITECTURE_NATIVE,
    offeredRatesPerSec: Object.freeze([20, 50]),
  }),
});

const COMPARATIVE_SCENARIO_B_LAB_PARTITIONED_V3_PROFILE = Object.freeze({
  id: 'comparative-scenario-b-lab-partitioned-v3',
  kind: PLAN_KIND.SMOKE,
  scenario: SCENARIO_B,
  comparable: false,
  runClass: RUN_CLASS.SMOKE,
  profileClass: BENCHMARK_PROFILE_CLASS.CAPACITY,
  offeredRatePerSec: 10,
  subkind: 'aggregate-mix',
  workloadSubkind: 'aggregate-mix',
  workloadProfileId: SCENARIO_B_CAPACITY_WORKLOAD_PROFILE.id,
  campaignBudgetMinutes: 60,
  slo: Object.freeze({p99Ms: 100, maxErrorRate: 0.01}),
  workload: Object.freeze({
    profileId: SCENARIO_B_V3_REALIZED_PROFILE.B0_LAB_PARTITIONED_V3,
    seed: 20261130,
    workers: 2,
    warmupOperationsPerWorker: 4,
    measurementOperationsPerWorker: 16,
    targetGraphShape: 'aggregate-mix',
  }),
});

const COMPARATIVE_SCENARIO_B_PRIMARY_V3_PROFILE = Object.freeze({
  id: 'comparative-scenario-b-primary-v3',
  kind: PLAN_KIND.CAPACITY,
  scenario: SCENARIO_B,
  comparable: true,
  runClass: RUN_CLASS.PUBLISHABLE,
  profileClass: BENCHMARK_PROFILE_CLASS.CAPACITY,
  subkind: 'aggregate-mix',
  workloadSubkind: 'aggregate-mix',
  workloadProfileId: SCENARIO_B_CAPACITY_WORKLOAD_PROFILE.id,
  campaignBudgetMinutes: 240,
  slo: Object.freeze({p99Ms: 100, maxErrorRate: 0.01}),
  workload: Object.freeze({
    profileId: SCENARIO_B_V3_REALIZED_PROFILE.B1_PRIMARY_V3,
    seed: 20261130,
    workers: 4,
    warmupOperationsPerWorker: 4,
    measurementOperationsPerWorker: 32,
    targetGraphShape: 'aggregate-mix',
  }),
  sweep: Object.freeze({
    comparisonView: COMPARISON_VIEW.MATCHED_TOTAL_BUDGET,
    offeredRatesPerSec: Object.freeze([20, 50]),
  }),
});

const COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE = Object.freeze({
  id: 'comparative-scenario-b-research-v1',
  kind: PLAN_KIND.RESEARCH,
  scenario: SCENARIO_B,
  comparable: false,
  runClass: RUN_CLASS.PUBLISHABLE,
  profileClass: BENCHMARK_PROFILE_CLASS.RESEARCH,
  offeredRatePerSec: 10,
  subkind: 'fan-out',
  workloadSubkind: BENCHMARK_PROFILE_CLASS.RESEARCH,
  workloadProfileId: SCENARIO_B_RESEARCH_WORKLOAD_PROFILE.id,
  formationWaitSeconds: DEFAULT_FORMATION_WAIT_SECONDS,
  campaignBudgetMinutes: 120,
  slo: Object.freeze({p99Ms: 100, maxErrorRate: 0.01}),
  workload: Object.freeze({
    ...SCENARIO_B_CAPACITY_WORKLOAD_PROFILE.workload,
    targetGraphShape: 'fan-out',
  }),
});

const COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE = Object.freeze({
  id: 'comparative-scenario-b-v3-research-v1',
  kind: PLAN_KIND.RESEARCH,
  scenario: SCENARIO_B,
  comparable: false,
  runClass: RUN_CLASS.PUBLISHABLE,
  profileClass: BENCHMARK_PROFILE_CLASS.RESEARCH,
  offeredRatePerSec: 10,
  subkind: 'aggregate-mix',
  workloadSubkind: BENCHMARK_PROFILE_CLASS.RESEARCH,
  workloadProfileId: SCENARIO_B_RESEARCH_WORKLOAD_PROFILE.id,
  formationWaitSeconds: DEFAULT_FORMATION_WAIT_SECONDS,
  campaignBudgetMinutes: 180,
  slo: Object.freeze({p99Ms: 2000, maxErrorRate: 0.01}),
  workload: Object.freeze({
    profileId: SCENARIO_B_V3_REALIZED_PROFILE.B0_LAB_PARTITIONED_V3,
    seed: 20261130,
    workers: 4,
    warmupOperationsPerWorker: 4,
    measurementOperationsPerWorker: 16,
    targetGraphShape: 'aggregate-mix',
  }),
});

function scenarioBProfileForShape(shape, baseProfile = COMPARATIVE_SCENARIO_B_CAPACITY_PROFILE) {
  return Object.freeze({
    ...baseProfile,
    id: `${baseProfile.id}-${shape}`,
    subkind: shape,
    workloadSubkind: shape,
    workload: Object.freeze({
      ...baseProfile.workload,
      targetGraphShape: shape,
    }),
  });
}

function researchProfileWithFormationWait(profileOrSeconds, maybeSeconds) {
  const hasProfile = Boolean(profileOrSeconds && typeof profileOrSeconds === 'object' &&
    profileOrSeconds.kind === PLAN_KIND.RESEARCH);
  const baseProfile = hasProfile ? profileOrSeconds : COMPARATIVE_RESEARCH_PROFILE;
  const seconds = hasProfile ? maybeSeconds : profileOrSeconds;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_FORMATION_WAIT_SECONDS) {
    throw new Error('the formation wait is whole seconds from 1 to ' +
      `${MAX_FORMATION_WAIT_SECONDS}, got ${seconds}`);
  }
  return Object.freeze({...baseProfile, formationWaitSeconds: seconds});
}

function researchProfileWithProduct(profile, {declaredCommit, sourceFingerprintExpected}) {
  return Object.freeze({
    ...profile,
    product: Object.freeze({declaredCommit, sourceFingerprintExpected}),
  });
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

function requireSweepPointRate(rawPoint, index) {
  const rate = rawPoint.offeredRatePerSec;
  if (!numberIsFinite(rate) || rate <= 0) {
    throw new Error(
      `research sweepPoints[${index}].offeredRatePerSec must be a positive number, got ${rate}`,
    );
  }
  return rate;
}

function verifyConsistentScheduledAndPerWorker(scheduled, perWorker, workers, index) {
  validateSafeIntegerAtLeast(scheduled, `sweepPoints[${index}].scheduledDecisions`, 1);
  validateSafeIntegerAtLeast(
    perWorker,
    `sweepPoints[${index}].measurementOperationsPerWorker`,
    1,
  );
  if (scheduled !== workers * perWorker) {
    throw new Error(
      `research sweepPoints[${index}] scheduledDecisions (${scheduled}) does not match ` +
        `workers (${workers}) * measurementOperationsPerWorker (${perWorker})`,
    );
  }
  return perWorker;
}

function resolveSweepPointOpsPerWorker(rawPoint, index, workers) {
  const scheduled = rawPoint.scheduledDecisions;
  const totalMeasured = rawPoint.measuredOperations ?? rawPoint.sampleSize;
  const perWorker = rawPoint.measurementOperationsPerWorker;
  if (scheduled !== undefined && totalMeasured !== undefined) {
    throw new Error(
      `research sweepPoints[${index}] cannot combine scheduledDecisions with measuredOperations`,
    );
  }
  if (scheduled === undefined && totalMeasured === undefined && perWorker === undefined) {
    throw new Error(
      `research sweepPoints[${index}] requires scheduledDecisions or ` +
        'measurementOperationsPerWorker',
    );
  }
  if (scheduled !== undefined && perWorker !== undefined) {
    return verifyConsistentScheduledAndPerWorker(scheduled, perWorker, workers, index);
  }
  return resolveMeasurementOpsPerWorker({
    measuredOperations: scheduled ?? rawPoint.measuredOperations,
    sampleSize: rawPoint.sampleSize,
    measurementOperationsPerWorker: perWorker,
    effectiveWorkers: workers,
  });
}

function normalizeSingleSweepPoint(rawPoint, index, baseWorkload, defaultWarmup) {
  if (!rawPoint || typeof rawPoint !== 'object' || arrayIsArray(rawPoint)) {
    throw new Error(`research sweepPoints[${index}] must be an object`);
  }
  const workers = resolveWorkersOption(rawPoint.workers, rawPoint.concurrency);
  if (workers === undefined) {
    throw new Error(`research sweepPoints[${index}] requires workers`);
  }
  const offeredRatePerSec = requireSweepPointRate(rawPoint, index);
  const measurementOperationsPerWorker = resolveSweepPointOpsPerWorker(rawPoint, index, workers);
  validateSafeIntegerAtLeast(
    rawPoint.warmupOperationsPerWorker,
    `sweepPoints[${index}].warmupOperationsPerWorker`,
    0,
  );
  const warmupOperationsPerWorker = rawPoint.warmupOperationsPerWorker ??
    defaultWarmup ?? baseWorkload.warmupOperationsPerWorker;
  return Object.freeze({
    workers,
    offeredRatePerSec,
    scheduledDecisions: workers * measurementOperationsPerWorker,
    measurementOperationsPerWorker,
    warmupOperationsPerWorker,
  });
}

function assertNoSweepPointsConflicts(options) {
  const conflicts = [
    ['workers', options.workers],
    ['concurrency', options.concurrency],
    ['offeredRatePerSec', options.offeredRatePerSec],
    ['measuredOperations', options.measuredOperations],
    ['sampleSize', options.sampleSize],
    ['measurementOperationsPerWorker', options.measurementOperationsPerWorker],
  ];
  for (const [name, value] of conflicts) {
    if (value !== undefined) {
      throw new Error(`research session cannot combine sweepPoints with ${name}`);
    }
  }
}

function normalizeSweepPointsList(options, baseProfile, baseWorkload) {
  const rawPoints = options.sweepPoints;
  if (rawPoints === undefined || rawPoints === null) return undefined;
  if (baseProfile.scenario !== SCENARIO_B) {
    throw new Error('research session sweepPoints is only supported for Scenario B research');
  }
  if (!arrayIsArray(rawPoints) || rawPoints.length === 0) {
    throw new Error('research session sweepPoints must be a non-empty array');
  }
  assertNoSweepPointsConflicts(options);
  validateSafeIntegerAtLeast(options.warmupOperationsPerWorker, 'warmupOperationsPerWorker', 0);
  if (options.trials !== undefined && options.trials !== rawPoints.length) {
    throw new Error(
      `research session trials (${options.trials}) must match sweepPoints count ` +
        `(${rawPoints.length}) when both are specified`,
    );
  }
  return Object.freeze(arrayMap(rawPoints, (point, index) =>
    normalizeSingleSweepPoint(point, index, baseWorkload, options.warmupOperationsPerWorker),
  ));
}

const SCENARIO_B_V3_PROFILE_IDS = Object.freeze(Object.values(SCENARIO_B_V3_REALIZED_PROFILE));

function resolveResearchDatasetProfileId(datasetProfileId, baseProfile) {
  if (datasetProfileId === undefined) return undefined;
  if (baseProfile.scenario !== SCENARIO_B) {
    throw new Error('research session datasetProfileId is only supported for Scenario B research');
  }
  if (!arrayIncludes(SCENARIO_B_V3_PROFILE_IDS, datasetProfileId)) {
    throw new Error(
      `research session datasetProfileId must be one of ${SCENARIO_B_V3_PROFILE_IDS.join(', ')}, ` +
        `got ${datasetProfileId}`,
    );
  }
  return datasetProfileId;
}

function resolveResearchSloOverride(sloP99Ms, baseProfile) {
  if (sloP99Ms === undefined) return undefined;
  if (!numberIsFinite(sloP99Ms) || sloP99Ms <= 0) {
    throw new Error(`research session sloP99Ms must be a positive number, got ${sloP99Ms}`);
  }
  return Object.freeze({...baseProfile.slo, p99Ms: sloP99Ms});
}

function normalizeResearchSessionOptions(
  options = {},
  baseWorkload = COMPARATIVE_RESEARCH_PROFILE.workload,
  baseProfile = COMPARATIVE_RESEARCH_PROFILE,
) {
  const {trials, strategies, offeredRatePerSec} = options;
  validatePositiveTrialCount(trials);
  validatePositiveOfferedRate(offeredRatePerSec);
  const datasetProfileId = resolveResearchDatasetProfileId(options.datasetProfileId, baseProfile);
  const slo = resolveResearchSloOverride(options.sloP99Ms, baseProfile);
  const effectiveBaseWorkload = datasetProfileId ?
    Object.freeze({...baseWorkload, profileId: datasetProfileId}) : baseWorkload;
  const sweepPoints = normalizeSweepPointsList(options, baseProfile, effectiveBaseWorkload);
  const effectiveTrials = sweepPoints ? sweepPoints.length : trials;
  const normalizedStrategies = normalizeStrategiesList(strategies, effectiveTrials);
  const resolvedWorkload = sweepPoints ?
    Object.freeze({
      ...effectiveBaseWorkload,
      workers: sweepPoints[0].workers,
      measurementOperationsPerWorker: sweepPoints[0].measurementOperationsPerWorker,
      warmupOperationsPerWorker: sweepPoints[0].warmupOperationsPerWorker,
    }) :
    resolveResearchWorkloadOverrides(options, effectiveBaseWorkload);
  const workload = resolvedWorkload ?? (datasetProfileId ? effectiveBaseWorkload : undefined);
  return {
    trials: effectiveTrials,
    strategies: normalizedStrategies,
    offeredRatePerSec: sweepPoints ? sweepPoints[0].offeredRatePerSec : offeredRatePerSec,
    workload,
    sweepPoints,
    slo,
  };
}

function researchProfileWithSession(profileOrOptions, maybeOptions) {
  const hasProfile = Boolean(profileOrOptions && typeof profileOrOptions === 'object' &&
    profileOrOptions.kind === PLAN_KIND.RESEARCH);
  const baseProfile = hasProfile ? profileOrOptions : COMPARATIVE_RESEARCH_PROFILE;
  const rawOptions = (hasProfile ? maybeOptions : profileOrOptions) ?? {};
  const {trials, strategies, offeredRatePerSec, workload, sweepPoints, slo} =
    normalizeResearchSessionOptions(rawOptions, baseProfile.workload, baseProfile);
  return Object.freeze({
    ...baseProfile,
    ...(trials === undefined ? {} : {trials}),
    ...(strategies === undefined ? {} : {strategies}),
    ...(offeredRatePerSec === undefined ? {} : {offeredRatePerSec}),
    ...(workload === undefined ? {} : {workload}),
    ...(sweepPoints === undefined ? {} : {sweepPoints}),
    ...(slo === undefined ? {} : {slo}),
  });
}

function researchReadinessBudget(seconds) {
  const formationDeadlineMs = seconds * MS_PER_SECOND;
  return {
    formationDeadlineMs,
    timeoutMs: formationDeadlineMs,
  };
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
  const seen = new Set();
  for (const target of targets) {
    if (!arrayIncludes(known, target) && !isKnownScenarioBTargetId(target)) {
      throw new Error(`unknown comparative target ${target}`);
    }
    if (seen.has(target)) {
      throw new Error(`comparative campaign contains duplicate configuration target ${target}`);
    }
    seen.add(target);
  }
  return [...targets];
}

function systemOfTarget(targetId) {
  return getScenarioBConfiguration(targetId).systemId;
}

function minimumRepetitions(count) {
  return count % 2 === 0 ? count : count * 2;
}

function resolveCapacityRepetitions(requestedRepetitions, count) {
  const period = minimumRepetitions(count);
  if (requestedRepetitions === undefined || requestedRepetitions === null) return period;
  if (!numberIsSafeInteger(requestedRepetitions) ||
      requestedRepetitions < period ||
      requestedRepetitions % period !== 0) {
    throw new Error(
      `capacity sweep requires repetitions as a positive multiple of ${period} ` +
        `(lcm(${count}, 2)), got ${requestedRepetitions}`,
    );
  }
  return requestedRepetitions;
}

function resolveScenarioOfProfile(profile) {
  return profile?.scenario === SCENARIO_B ? SCENARIO_B : SCENARIO_A;
}

function resolvePlanDigestsAndWorkload(profile, scenario) {
  if (scenario === SCENARIO_B) {
    const identity = describeScenarioBWorkloadIdentity(profile.workload, profile.workloadSubkind);
    return {
      datasetDigest: sha(identity.datasetDigest),
      workloadPlanDigest: sha(identity.workloadPlanDigest),
      measurementPlanDigest: sha(identity.measurementPlanDigest),
      semanticProfileId: SCENARIO_B_SEMANTIC_PROFILE.id,
      semanticProfileDigest: sha(SCENARIO_B_SEMANTIC_PROFILE_DIGEST),
      effectiveWorkload: identity.workload,
    };
  }
  const workloadPlan = buildOltpBaselinePlan(profile.workload);
  return {
    datasetDigest: sha(hashOltpBaselineDataset(buildOltpBaselineDataset(profile.workload))),
    workloadPlanDigest: benchmarkCanonicalDigest(workloadPlan),
    measurementPlanDigest: sha(hashOltpBaselineMeasurementPlan(workloadPlan)),
    semanticProfileId: OLTP_SCENARIO_A_SEMANTIC_PROFILE.id,
    semanticProfileDigest: sha(hashScenarioASemanticProfile()),
    effectiveWorkload: profile.workload,
  };
}

function smokePlanOf(profile, systems) {
  const scenario = resolveScenarioOfProfile(profile);
  const {
    datasetDigest, workloadPlanDigest, measurementPlanDigest,
    semanticProfileId, semanticProfileDigest, effectiveWorkload,
  } = resolvePlanDigestsAndWorkload(profile, scenario);
  return {
    sweepProfileId: null, sweepPlanDigest: null,
    executionOrder: SMOKE_EXECUTION_ORDER,
    datasetDigest, workloadPlanDigest, measurementPlanDigest,
    semanticProfileId, semanticProfileDigest,
    openLoopProfileId: OLTP_OPEN_LOOP_PROFILE.id,
    retryPolicyId: OLTP_PAIRED_RETRY_POLICY.id,
    workloadProfileId: profile.workloadProfileId,
    systems, profileClass: profile.profileClass,
    slo: profile.slo, workload: effectiveWorkload,
    warmup: {
      operationsPerWorker: effectiveWorkload.warmupOperationsPerWorker,
      beforeMeasurement: true,
    },
    ...(profile.formationWaitSeconds === undefined ? {} :
      {formationWaitSeconds: profile.formationWaitSeconds}),
    ...(profile.product === undefined ? {} : {product: profile.product}),
    ...(profile.sweepPoints === undefined ? {} : {sweepPoints: profile.sweepPoints}),
  };
}

function runOf({campaignId, profile, targetId, offeredRatePerSec, repetition, orderIndex}) {
  const scenario = resolveScenarioOfProfile(profile);
  const cfg = getScenarioBConfiguration(targetId);
  return {
    runId: `${campaignId}-r${stringPadStart(String(orderIndex + 1), RUN_ORDINAL_WIDTH, '0')}`,
    claimKey: `${targetId}/${scenario}/${profile.subkind}/${offeredRatePerSec}/${repetition}`,
    targetId, system: cfg.systemId, scenario,
    subkind: profile.subkind, workloadSubkind: profile.workloadSubkind,
    offeredRatePerSec, repetition, orderIndex, freshDeployment: true,
  };
}

function buildSweepPointRun({
  campaignId, profile, targetId, deploymentGroup, point, trialIndex, trialCount,
  repetitionByRate, strategies, orderIndex,
}) {
  const repetition = (repetitionByRate.get(point.offeredRatePerSec) ?? 0) + 1;
  repetitionByRate.set(point.offeredRatePerSec, repetition);
  const base = runOf({
    campaignId, profile, targetId, repetition,
    offeredRatePerSec: point.offeredRatePerSec, orderIndex,
  });
  const strategyEntry = strategies ? strategies[(trialIndex - 1) % strategies.length] : null;
  const transitionKind = trialIndex === MIN_TRIALS ?
    STRATEGY_TRANSITION_KIND.FRESH_DEPLOYMENT :
    STRATEGY_TRANSITION_KIND.RETAINED_PROCESS;
  const pointWorkload = Object.freeze({
    ...profile.workload,
    workers: point.workers,
    measurementOperationsPerWorker: point.measurementOperationsPerWorker,
    warmupOperationsPerWorker: point.warmupOperationsPerWorker,
  });
  return {
    ...base,
    deploymentGroup,
    trialIndex,
    trialCount,
    freshDeployment: trialIndex === MIN_TRIALS,
    workload: pointWorkload,
    scheduledDecisions: point.scheduledDecisions,
    ...(strategyEntry ? {
      strategy: {
        strategyId: strategyEntry.strategyId,
        parameters: strategyEntry.parameters,
        transitionKind,
      },
    } : {}),
  };
}

function appendResearchTargetRuns({runs, campaignId, profile, targetId, groupIndex}) {
  const session = normalizeResearchSessionOptions({
    trials: profile.trials,
    strategies: profile.strategies,
    sweepPoints: profile.sweepPoints,
  }, profile.workload, profile);
  const strategies = session.strategies ?? null;
  if (session.sweepPoints) {
    const groupOrdinal = stringPadStart(String(groupIndex + 1), RUN_ORDINAL_WIDTH, '0');
    const deploymentGroup = `${campaignId}-${targetId}-${GROUP_ORDINAL_PREFIX}${groupOrdinal}`;
    const repetitionByRate = new Map();
    const trialCount = session.sweepPoints.length;
    for (let i = 0; i < trialCount; i += 1) {
      runs.push(buildSweepPointRun({
        campaignId, profile, targetId, deploymentGroup, point: session.sweepPoints[i],
        trialIndex: i + 1, trialCount, repetitionByRate, strategies, orderIndex: runs.length,
      }));
    }
    return;
  }
  const trialCount = session.trials ?? (strategies ? strategies.length : MIN_TRIALS);
  const isSession = trialCount > MIN_TRIALS || strategies !== null;
  if (!isSession) {
    runs.push(runOf({
      campaignId,
      profile,
      targetId,
      repetition: MIN_TRIALS,
      offeredRatePerSec: profile.offeredRatePerSec,
      orderIndex: runs.length,
    }));
    return;
  }
  const groupOrdinal = stringPadStart(String(groupIndex + 1), RUN_ORDINAL_WIDTH, '0');
  const deploymentGroup = `${campaignId}-${targetId}-${GROUP_ORDINAL_PREFIX}${groupOrdinal}`;
  for (let trialIndex = MIN_TRIALS; trialIndex <= trialCount; trialIndex += 1) {
    const base = runOf({
      campaignId,
      profile,
      targetId,
      repetition: trialIndex,
      offeredRatePerSec: profile.offeredRatePerSec,
      orderIndex: runs.length,
    });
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
    warmup: {
      operationsPerWorker: profile.workload.warmupOperationsPerWorker,
      beforeMeasurement: sweep.profile.warmupBeforeMeasurement,
    },
  };
}

function rotateOrder(items, repetitionIndex) {
  const shift = repetitionIndex % items.length;
  return [...arraySlice(items, shift), ...arraySlice(items, 0, shift)];
}

function rateDirectionOrder(rates, repetitionIndex) {
  if (repetitionIndex % 2 === 0) return [...rates];
  const reversed = [];
  for (let i = rates.length - 1; i >= 0; i -= 1) {
    reversed.push(rates[i]);
  }
  return reversed;
}

function buildMultiConfigurationCapacityPlanAndRuns({
  campaignId,
  profile,
  selected,
  systems,
  repetitions: requestedRepetitions,
}) {
  const scenario = resolveScenarioOfProfile(profile);
  const repetitions = resolveCapacityRepetitions(
    requestedRepetitions ?? profile.sweep?.repetitions,
    selected.length,
  );
  const rates = [...(profile.sweep?.offeredRatesPerSec || [5, 10])];
  const comparisonView = profile.sweep?.comparisonView || COMPARISON_VIEW.ARCHITECTURE_NATIVE;
  const runs = [];

  for (let repIdx = 0; repIdx < repetitions; repIdx += 1) {
    const orderedRates = rateDirectionOrder(rates, repIdx);
    const orderedTargets = rotateOrder(selected, repIdx);
    for (const offeredRatePerSec of orderedRates) {
      for (const targetId of orderedTargets) {
        runs.push(runOf({
          campaignId,
          profile,
          targetId,
          repetition: repIdx + 1,
          offeredRatePerSec,
          orderIndex: runs.length,
        }));
      }
    }
  }

  const {
    datasetDigest,
    workloadPlanDigest,
    measurementPlanDigest,
    semanticProfileId,
    semanticProfileDigest,
    effectiveWorkload,
  } = resolvePlanDigestsAndWorkload(profile, scenario);

  const sweepProfileId = scenario === SCENARIO_B ?
    'scenario-b-multi-config-paired-sweep-v1' :
    'scenario-a-multi-config-paired-sweep-v1';
  const sweepIdentity = {
    profileId: sweepProfileId,
    configurations: selected,
    systems,
    comparisonView,
    offeredRatesPerSec: rates,
    repetitions,
    slo: profile.slo,
    datasetDigest,
    workloadPlanDigest,
    measurementPlanDigest,
    semanticProfileId,
    semanticProfileDigest,
    openLoopProfileId: OLTP_OPEN_LOOP_PROFILE.id,
    retryPolicyId: OLTP_PAIRED_RETRY_POLICY.id,
  };
  const sweepPlanDigest = sha(
    createHash('sha256').update(canonicalJson(sweepIdentity)).digest('hex'),
  );

  const plan = {
    sweepProfileId,
    sweepPlanDigest,
    executionOrder: COUNTERBALANCED_EXECUTION_ORDER,
    datasetDigest,
    workloadPlanDigest,
    measurementPlanDigest,
    semanticProfileId,
    semanticProfileDigest,
    openLoopProfileId: OLTP_OPEN_LOOP_PROFILE.id,
    retryPolicyId: OLTP_PAIRED_RETRY_POLICY.id,
    comparisonView,
    workloadProfileId: profile.workloadProfileId,
    systems,
    configurations: selected,
    profileClass: profile.profileClass,
    slo: profile.slo,
    workload: effectiveWorkload,
    warmup: {
      operationsPerWorker: effectiveWorkload.warmupOperationsPerWorker,
      beforeMeasurement: true,
    },
  };
  return {plan, runs};
}

function canUseLegacyScenarioASweep(profile, selected, systems) {
  const scenario = resolveScenarioOfProfile(profile);
  if (scenario !== SCENARIO_A) return false;
  if (selected.length < 2) return false;
  if (new Set(systems).size !== systems.length) return false;
  const knownSweepSystems = Object.values(OLTP_PAIRED_SWEEP_SYSTEM);
  return arrayEvery(systems, (s) => arrayIncludes(knownSweepSystems, s));
}

/**
 * @param {{campaignId: string, profile: Object, targets: Array<string>,
 *   repetitions?: number}} input
 * @return {Object} the frozen manifest with its `manifestDigest`
 */
function buildComparativeCampaignManifest({campaignId, profile, targets, repetitions}) {
  requireCampaignId(campaignId);
  const selected = requireTargets(targets);
  const systems = arrayMap(selected, systemOfTarget);
  const runs = [];
  let plan;
  if (profile.kind === PLAN_KIND.SMOKE) {
    for (const targetId of selected) {
      runs.push(runOf({
        campaignId,
        profile,
        targetId,
        repetition: 1,
        offeredRatePerSec: profile.offeredRatePerSec,
        orderIndex: runs.length,
      }));
    }
    plan = smokePlanOf(profile, systems);
  } else if (profile.kind === PLAN_KIND.RESEARCH) {
    selected.forEach((targetId, groupIndex) => {
      appendResearchTargetRuns({runs, campaignId, profile, targetId, groupIndex});
    });
    plan = smokePlanOf(profile, systems);
  } else if (canUseLegacyScenarioASweep(profile, selected, systems)) {
    const resolvedRepetitions = resolveCapacityRepetitions(
      repetitions ?? profile.sweep?.repetitions,
      systems.length,
    );
    const sweep = buildScenarioAPairedSweepPlan({
      ...profile.sweep,
      slo: profile.slo,
      workload: profile.workload,
      systems,
      repetitions: resolvedRepetitions,
    });
    const targetOf = new Map(arrayMap(selected, (target) => [systemOfTarget(target), target]));
    for (const pair of sweep.pairs) {
      for (const targetId of arrayMap(pair.systemOrder, (system) => targetOf.get(system))) {
        runs.push(runOf({
          campaignId,
          profile,
          targetId,
          repetition: pair.repetition,
          offeredRatePerSec: pair.offeredRatePerSec,
          orderIndex: runs.length,
        }));
      }
    }
    plan = planOf(sweep, profile);
  } else {
    const built = buildMultiConfigurationCapacityPlanAndRuns({
      campaignId,
      profile,
      selected,
      systems,
      repetitions,
    });
    runs.push(...built.runs);
    plan = built.plan;
  }
  const body = {
    schema: MANIFEST_SCHEMA, campaignId, profileId: profile.id,
    comparable: profile.comparable, runClass: profile.runClass,
    campaignBudgetMinutes: profile.campaignBudgetMinutes,
    targets: selected, plan, runs,
  };
  return deepFreeze({...body, manifestDigest: digestCampaignManifest(body)});
}

const COMPARATIVE_PROFILES_BY_ID = Object.freeze({
  'smoke': COMPARATIVE_SMOKE_PROFILE,
  'capacity': COMPARATIVE_CAPACITY_PROFILE,
  'research': COMPARATIVE_RESEARCH_PROFILE,
  'scenario-b-research': COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE,
  'scenario-b-v3-research': COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE,
  'scenario-b-smoke': COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
  'scenario-b-capacity': COMPARATIVE_SCENARIO_B_CAPACITY_PROFILE,
  'scenario-b-seven-node-pilot': COMPARATIVE_SCENARIO_B_SEVEN_NODE_PILOT_PROFILE,
  'scenario-b-lab-partitioned-v3': COMPARATIVE_SCENARIO_B_LAB_PARTITIONED_V3_PROFILE,
  'scenario-b-primary-v3': COMPARATIVE_SCENARIO_B_PRIMARY_V3_PROFILE,
});

const SPEND_CUSTODY_VALUE_FLAGS = Object.freeze({
  '--repetitions': 'repetitionsRaw',
  '--spend-approval-file': 'spendApprovalFile',
  '--spend-plan-file': 'spendPlanFile',
  '--spend-manifest-file': 'spendManifestFile',
  '--spend-quota-file': 'spendQuotaFile',
  '--spend-ledger-file': 'spendLedgerFile',
  '--gcp-project': 'gcpProject',
  '--gcp-account': 'gcpAccount',
  '--gcp-zone': 'gcpZone',
  '--cluster-prefix': 'clusterPrefix',
});

function spendCustodyCliDefaults(env) {
  return {
    spendApprovalFile: env.GCP_SPEND_APPROVAL_FILE || '',
    spendPlanFile: env.GCP_SPEND_PLAN_FILE || '',
    spendManifestFile: env.GCP_SPEND_MANIFEST_FILE || '',
    spendQuotaFile: env.GCP_SPEND_QUOTA_FILE || '',
    spendLedgerFile: env.GCP_SPEND_LEDGER_FILE || '',
    gcpProject: env.GCP_PROJECT_ID || env.PROJECT_ID || '',
    gcpAccount: env.GCP_ACCOUNT || '',
    gcpZone: env.GCP_ZONE || env.ZONE || '',
    clusterPrefix: env.CLUSTER_PREFIX || '',
  };
}

function buildDryRunBudgetPreflight(opts, manifest) {
  if (opts.executionTarget !== 'gcp') return null;
  return buildCampaignSpendPreflight({
    manifest,
    executionTarget: opts.executionTarget,
    ...(opts.gcpProject ? {project: opts.gcpProject} : {}),
    ...(opts.gcpZone ? {zone: opts.gcpZone} : {}),
    ...(opts.clusterPrefix ? {clusterPrefix: opts.clusterPrefix} : {}),
  });
}

function readRunnerSpendJson(filePath, label, deploymentFailure) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw deploymentFailure(
      'refused_missing_operator_approval',
      `${label} is required before live GCP provisioning or campaign execution`,
      {missingInput: label},
    );
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function resolveRunnerArtifactIdentity(opts, manifest) {
  const targets = arrayIsArray(manifest?.targets) ? manifest.targets : [];
  const systems = [...new Set(arrayMap(targets, systemOfTarget))];
  if (systems.length === 0 || arrayIncludes(systems, 'lagrange')) return opts.lagrangeImage;
  if (systems.length === 1 && systems[0] === 'tidb-tikv') {
    return opts.tidbImage || TIDB_IMAGE_DEFAULT;
  }
  if (systems.length === 1 && systems[0] === 'postgresql') {
    return opts.postgresImage || POSTGRES_IMAGE_DEFAULT;
  }
  return opts.lagrangeImage;
}

function resolveRunnerCandidate(opts, manifest, gitCommit) {
  if (!gitCommit) return undefined;
  const planProduct = manifest.plan ? manifest.plan.product : null;
  const productCommit = planProduct ? (planProduct.declaredCommit ?? planProduct.gitCommit) : null;
  return {
    productCommitSha: opts.lagrangeRevision || productCommit || gitCommit,
    harnessCommitSha: gitCommit,
    artifactIdentity: resolveRunnerArtifactIdentity(opts, manifest),
  };
}

function buildRunnerRuntimeContext(opts, manifest, gitCommit) {
  const candidate = resolveRunnerCandidate(opts, manifest, gitCommit);
  return {
    project: opts.gcpProject || undefined,
    account: opts.gcpAccount || undefined,
    zone: opts.gcpZone || undefined,
    clusterPrefix: opts.clusterPrefix || undefined,
    ...(candidate ? {candidate} : {}),
  };
}

function enforceRunnerGcpSpendAdmission({opts, manifest, gitCommit = null, deploymentFailure}) {
  const approval = readRunnerSpendJson(
    opts.spendApprovalFile, 'GCP_SPEND_APPROVAL_FILE', deploymentFailure,
  );
  const plan = readRunnerSpendJson(opts.spendPlanFile, 'GCP_SPEND_PLAN_FILE', deploymentFailure);
  const quota = readRunnerSpendJson(opts.spendQuotaFile, 'GCP_SPEND_QUOTA_FILE', deploymentFailure);
  const submittedManifest = opts.spendManifestFile ?
    readRunnerSpendJson(opts.spendManifestFile, 'GCP_SPEND_MANIFEST_FILE', deploymentFailure) :
    manifest;
  if (submittedManifest.manifestDigest !== manifest.manifestDigest) {
    throw deploymentFailure(
      'refused_manifest_digest_mismatch',
      `Approved manifest digest ${submittedManifest.manifestDigest} does not match ` +
        `campaign manifest ${manifest.manifestDigest}`,
      {expected: manifest.manifestDigest, actual: submittedManifest.manifestDigest},
    );
  }
  const decision = evaluateCampaignSpendAdmission({
    manifest: submittedManifest,
    plan,
    approval,
    quota,
    runtimeContext: buildRunnerRuntimeContext(opts, manifest, gitCommit),
    nowMs: Date.now(),
  });
  if (!decision.admitted) {
    throw deploymentFailure(decision.refusalCode, decision.reason, {
      planDigest: decision.planDigest,
      manifestDigest: decision.manifestDigest,
    });
  }
  return decision;
}

export {
  COMPARATIVE_CAPACITY_PROFILE,
  COMPARATIVE_PROFILES_BY_ID,
  COMPARATIVE_RESEARCH_PROFILE,
  COMPARATIVE_SCENARIO_B_CAPACITY_PROFILE,
  COMPARATIVE_SCENARIO_B_LAB_PARTITIONED_V3_PROFILE,
  COMPARATIVE_SCENARIO_B_PRIMARY_V3_PROFILE,
  COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE,
  COMPARATIVE_SCENARIO_B_SEVEN_NODE_PILOT_PROFILE,
  COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
  COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE,
  COMPARATIVE_SMOKE_PROFILE,
  SPEND_CUSTODY_VALUE_FLAGS,
  STRATEGY_TRANSITION_KIND,
  VM_PROVISIONING_MODE,
  buildCampaignSpendPreflight,
  buildComparativeCampaignManifest,
  buildDryRunBudgetPreflight,
  buildSevenNodeCampaignBudgetPreflight,
  canonicalJson,
  digestCampaignManifest,
  enforceRunnerGcpSpendAdmission,
  evaluateCampaignSpendAdmission,
  evaluateSevenNodeCampaignSpendAdmission,
  readCampaignSpendLedger,
  reconcileCampaignSpendAllocation,
  researchProfileWithFormationWait,
  researchProfileWithProduct,
  researchProfileWithSession,
  researchReadinessBudget,
  reserveCampaignSpendAllocation,
  scenarioBProfileForShape,
  spendCustodyCliDefaults,
  verifyProjectScopedClusterCleanup,
};
