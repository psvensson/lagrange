/**
 * Single authoritative owner for Scenario A & B GCP campaign resource
 * budgeting, manifest-derived run/deployment/VM-creation accounting, dated
 * regional pricing, VM-hour accounting, provider lifetime consumption
 * (`gcp-vm-lifetime.js`), fail-closed operator spend admission with
 * recomputation-before-trust, file-locked spend reservation/reconciliation
 * ledger, and project-scoped partial-creation / teardown verification.
 *
 * Consumes existing canonical owners (`scenario-b-configuration-registry.js`,
 * `gcp-vm-lifetime.js`, `docs/benchmarks/cloud/provision-gcp.sh`) without
 * creating a competing provisioner, scheduler, or cleanup daemon.
 */
import {createHash, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  BENCHMARK_OPERATION_FAMILY,
  BENCHMARK_PROFILE_CLASS,
  BENCHMARK_WORKLOAD_PROFILE,
} from './benchmark-workload-dispatch.js';
import {COMPARISON_VIEW} from './comparative-system-budget.js';
import {
  gcpVmLifetimeGcloudArgs,
  gcpVmLifetimeInstanceArgs,
} from './gcp-vm-lifetime.js';
import {
  arrayEvery,
  arrayFilter,
  arrayIncludes,
  arrayIsArray,
  arrayMap,
  dateParse,
  numberIsFinite,
  numberIsSafeInteger,
  objectFreeze,
  objectKeys,
  stringStartsWith,
  stringTrim,
} from './real-product-captured-intrinsics.js';
import {RUN_CLASS} from './real-product-deployment-contract.js';
import {
  SCENARIO_B_TARGET_ID,
  getScenarioBConfiguration,
} from './scenario-b-configuration-registry.js';

const arrayReduce = Function.call.bind(Array.prototype.reduce);
const mathCeil = Math.ceil;
const mathMax = Math.max;
const mathRound = Math.round;

const SEVEN_NODE_BUDGET_PREFLIGHT_SCHEMA =
  'lagrange-scenario-b-seven-node-budget-preflight/v1';
const CAMPAIGN_SPEND_PREFLIGHT_SCHEMA =
  'lagrange-campaign-spend-preflight/v1';
const SPEND_LEDGER_SCHEMA = 'lagrange-gcp-spend-ledger/v1';

const VM_PROVISIONING_MODE = objectFreeze({
  SHARED_CAMPAIGN_CLUSTER: 'shared-campaign-cluster',
  FRESH_CLUSTER_PER_DEPLOYMENT: 'fresh-cluster-per-deployment',
});

const SEVEN_NODE_CAMPAIGN_STAGE = objectFreeze({
  P1_LAGRANGE_PREFLIGHT: 'P1-lagrange-7node-preflight',
  P2_PAIRED_PILOT: 'P2-lagrange-vs-tidb-7node-paired-pilot',
  SCENARIO_A_CAMPAIGN: 'scenario-a-gcp-campaign',
  SCENARIO_B_CAMPAIGN: 'scenario-b-gcp-campaign',
  DISTRIBUTED_HARNESS_PROVISION: 'distributed-harness-gcp-provision',
});

const SEVEN_NODE_BUDGET_REFUSAL = objectFreeze({
  MISSING_OPERATOR_APPROVAL: 'refused_missing_operator_approval',
  MISSING_MANIFEST_OR_PLAN: 'refused_missing_manifest_or_plan',
  MANIFEST_DIGEST_MISMATCH: 'refused_manifest_digest_mismatch',
  PLAN_DIGEST_MISMATCH: 'refused_plan_digest_mismatch',
  PLAN_INTEGRITY_MISMATCH: 'refused_plan_integrity_mismatch',
  APPROVAL_EXPIRED: 'refused_approval_expired',
  PROJECT_MISMATCH: 'refused_project_mismatch',
  ACCOUNT_MISMATCH: 'refused_account_mismatch',
  ZONE_MISMATCH: 'refused_zone_mismatch',
  STAGE_MISMATCH: 'refused_stage_mismatch',
  ALLOCATION_IDENTITY_MISMATCH: 'refused_allocation_identity_mismatch',
  CANDIDATE_IDENTITY_MISMATCH: 'refused_candidate_identity_mismatch',
  OVER_BUDGET_USD: 'refused_over_budget_usd',
  OVER_BUDGET_VM_HOURS: 'refused_over_budget_vm_hours',
  OVER_BUDGET_LIFETIME: 'refused_over_budget_lifetime',
  OVER_BUDGET_ATTEMPTS: 'refused_over_budget_attempts',
  MISSING_PRICE_OR_QUOTA_INPUT: 'refused_missing_price_or_quota_input',
  AUTO_RETRY_SPENDING_FORBIDDEN: 'refused_auto_retry_spending_forbidden',
  MISSING_PROVIDER_EXPIRY: 'refused_missing_provider_expiry',
  LEDGER_PATH_REQUIRED: 'refused_ledger_path_required',
  CLUSTER_PREFIX_IN_USE: 'refused_cluster_prefix_in_use',
  CONCURRENT_OR_DUPLICATE_RESERVATION: 'refused_concurrent_or_duplicate_reservation',
  APPROVAL_ATTEMPTS_EXHAUSTED: 'refused_approval_attempts_exhausted',
  APPROVAL_VM_HOURS_EXHAUSTED: 'refused_approval_vm_hours_exhausted',
  APPROVAL_USD_EXHAUSTED: 'refused_approval_usd_exhausted',
});

const SCENARIO_B_CAPACITY_WORKLOAD_PROFILE =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_B_RISK_DECISION];

const COMPARATIVE_SCENARIO_B_SEVEN_NODE_PILOT_PROFILE = objectFreeze({
  id: 'comparative-scenario-b-seven-node-pilot-v1',
  kind: 'capacity',
  scenario: 'scenarioB',
  comparable: true,
  runClass: RUN_CLASS.PUBLISHABLE,
  profileClass: BENCHMARK_PROFILE_CLASS.CAPACITY,
  subkind: 'fan-out',
  workloadSubkind: 'fan-out',
  workloadProfileId: SCENARIO_B_CAPACITY_WORKLOAD_PROFILE.id,
  campaignBudgetMinutes: 240,
  slo: objectFreeze({p99Ms: 100, maxErrorRate: 0.01}),
  workload: objectFreeze({
    ...SCENARIO_B_CAPACITY_WORKLOAD_PROFILE.workload,
    targetGraphShape: 'fan-out',
  }),
  sweep: objectFreeze({
    comparisonView: COMPARISON_VIEW.MATCHED_TOTAL_BUDGET,
    offeredRatesPerSec: objectFreeze([20, 50]),
  }),
});

const DEFAULT_REGION = 'europe-north1';
const DEFAULT_ZONE = 'europe-north1-a';
const DEFAULT_MACHINE_TYPE = 'e2-standard-4';
const DEFAULT_CLUSTER_PREFIX = 'lagrange-bench';
const DEFAULT_BOOT_DISK_TYPE = 'pd-ssd';
const SEVEN_NODE_DATA_VM_COUNT = 7;
const DEDICATED_LOAD_GENERATOR_VM_COUNT = 1;
const REPLICATION_FACTOR = 3;
const BOOT_DISK_SIZE_GB = 50;
const PERSISTENT_DATA_DISK_SIZE_GB = 100;
const HOURS_PER_MONTH = 730;
const SECONDS_PER_HOUR = 3600;
const CENTS_MULTIPLIER = 100;
const VM_HOUR_PRECISION = 10000;
const CONTINGENCY_MULTIPLIER = 1.15;
const LOCK_WAIT_STEP_MS = 10;
const LOCK_WAIT_MAX_MS = 5000;
const LOCK_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

const MACHINE_TYPE_SPECS = objectFreeze({
  'e2-standard-2': objectFreeze({vcpus: 2, memoryGib: 8}),
  'e2-standard-4': objectFreeze({vcpus: 4, memoryGib: 16}),
  'e2-standard-8': objectFreeze({vcpus: 8, memoryGib: 32}),
  'e2-standard-16': objectFreeze({vcpus: 16, memoryGib: 64}),
  'e2-highmem-4': objectFreeze({vcpus: 4, memoryGib: 32}),
  'e2-highcpu-4': objectFreeze({vcpus: 4, memoryGib: 4}),
  'n2-standard-4': objectFreeze({vcpus: 4, memoryGib: 16}),
  'n2-standard-8': objectFreeze({vcpus: 8, memoryGib: 32}),
  'n2-standard-16': objectFreeze({vcpus: 16, memoryGib: 64}),
  'c2-standard-4': objectFreeze({vcpus: 4, memoryGib: 16}),
  'c2-standard-8': objectFreeze({vcpus: 8, memoryGib: 32}),
  'c2-standard-16': objectFreeze({vcpus: 16, memoryGib: 64}),
});

const DEFAULT_FINLAND_PRICE_TABLE = objectFreeze({
  region: DEFAULT_REGION,
  zone: DEFAULT_ZONE,
  machineType: DEFAULT_MACHINE_TYPE,
  currency: 'USD',
  priceSource: 'gcp-compute-engine-published-on-demand-europe-north1-2026-11',
  priceTableDate: '2026-11-30',
  computeUsdPerVmHour: 0.148,
  pdSsdUsdPerGbMonth: 0.187,
  networkEgressUsdPerGb: 0.02,
  networkEgressUpperBoundGbPerArm: 5,
  iopsAndSnapshotOverheadAllowanceUsdPerArm: 0.25,
});

const DEFAULT_US_CENTRAL1_PRICE_TABLE = objectFreeze({
  region: 'us-central1',
  zone: 'us-central1-a',
  machineType: DEFAULT_MACHINE_TYPE,
  currency: 'USD',
  priceSource: 'gcp-compute-engine-published-on-demand-us-central1-2026-11',
  priceTableDate: '2026-11-30',
  computeUsdPerVmHour: 0.134,
  pdSsdUsdPerGbMonth: 0.17,
  networkEgressUsdPerGb: 0.02,
  networkEgressUpperBoundGbPerArm: 5,
  iopsAndSnapshotOverheadAllowanceUsdPerArm: 0.25,
});

const P1_PHASE_BREAKDOWN = objectFreeze({
  provisioningSeconds: 300, formationSeconds: 300, datasetLoadSeconds: 600,
  warmupSeconds: 300, measurementSeconds: 1200, drainSeconds: 300,
  teardownSeconds: 600, reservedRetryAllowanceSeconds: 0,
});
const P2_PHASE_BREAKDOWN = objectFreeze({
  provisioningSeconds: 600, formationSeconds: 300, datasetLoadSeconds: 300,
  warmupSeconds: 180, measurementSeconds: 600, drainSeconds: 180,
  teardownSeconds: 600, reservedRetryAllowanceSeconds: 0,
});
const SCENARIO_A_PHASE_BREAKDOWN = objectFreeze({
  provisioningSeconds: 300, formationSeconds: 240, datasetLoadSeconds: 180,
  warmupSeconds: 60, measurementSeconds: 300, drainSeconds: 120,
  teardownSeconds: 300, reservedRetryAllowanceSeconds: 0,
});
const PHASE_KEYS = objectFreeze([
  'provisioningSeconds', 'formationSeconds', 'datasetLoadSeconds', 'warmupSeconds',
  'measurementSeconds', 'drainSeconds', 'teardownSeconds', 'reservedRetryAllowanceSeconds',
]);

function roundUsd(amount) {
  return mathRound(amount * CENTS_MULTIPLIER) / CENTS_MULTIPLIER;
}

function roundVmHours(hours) {
  return mathRound(hours * VM_HOUR_PRECISION) / VM_HOUR_PRECISION;
}

function canonicalJson(value) {
  if (arrayIsArray(value)) return `[${arrayMap(value, canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = objectKeys(value).sort();
    return `{${arrayMap(keys, (k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256Canonical(value) {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of objectKeys(value)) deepFreeze(value[key]);
    objectFreeze(value);
  }
  return value;
}

function nonEmptyString(value) {
  return typeof value === 'string' && stringTrim(value) !== '';
}

function computeCanonicalManifestDigest(manifest) {
  if (!manifest || typeof manifest !== 'object' || arrayIsArray(manifest)) {
    throw new Error('canonical campaign manifest object is required');
  }
  const {manifestDigest: _ignored, ...body} = manifest;
  return sha256Canonical(body);
}

function computePlanBodyDigest(plan) {
  if (!plan || typeof plan !== 'object' || arrayIsArray(plan)) return null;
  const {planDigest: _ignored, ...body} = plan;
  return sha256Canonical(body);
}

function validateCanonicalManifestInput(manifest) {
  if (!manifest || typeof manifest !== 'object' || arrayIsArray(manifest)) {
    throw new Error('buildCampaignSpendPreflight requires a canonical campaign manifest');
  }
  if (!nonEmptyString(manifest.campaignId)) {
    throw new Error('canonical manifest requires a non-empty campaignId');
  }
  if (!arrayIsArray(manifest.targets) || manifest.targets.length === 0) {
    throw new Error('canonical manifest requires a non-empty targets array');
  }
  if (!arrayIsArray(manifest.runs) || manifest.runs.length === 0) {
    throw new Error('canonical manifest requires a non-empty runs array');
  }
  const recomputedDigest = computeCanonicalManifestDigest(manifest);
  if (manifest.manifestDigest !== undefined && manifest.manifestDigest !== recomputedDigest) {
    throw new Error(
      `manifest digest mismatch: declared ${manifest.manifestDigest}, recomputed ${recomputedDigest}`,
    );
  }
  return recomputedDigest;
}

function summarizeManifestRuns(manifest) {
  const runs = manifest.runs;
  const offeredRates = new Set();
  const graphVariants = new Set();
  const repetitions = new Set();
  const deploymentGroups = new Set();
  const runsByTarget = {};
  let deploymentCount = 0;
  for (const targetId of manifest.targets) runsByTarget[targetId] = 0;
  for (const run of runs) {
    if (numberIsFinite(run.offeredRatePerSec)) offeredRates.add(run.offeredRatePerSec);
    const variant = run.workloadSubkind ?? run.subkind;
    if (nonEmptyString(variant)) graphVariants.add(variant);
    if (numberIsSafeInteger(run.repetition)) repetitions.add(run.repetition);
    if (nonEmptyString(run.deploymentGroup)) deploymentGroups.add(run.deploymentGroup);
    runsByTarget[run.targetId] = (runsByTarget[run.targetId] ?? 0) + 1;
    if (run.freshDeployment !== false) deploymentCount += 1;
  }
  const effectiveDeployments = mathMax(1, deploymentCount);
  const sortedRates = [...offeredRates].sort((a, b) => a - b);
  const sortedReps = [...repetitions].sort((a, b) => a - b);
  return {
    measuredRunCount: runs.length,
    deploymentCount: effectiveDeployments,
    retainedRunCount: runs.length - effectiveDeployments,
    offeredRatesPerSec: sortedRates,
    graphVariants: [...graphVariants].sort(),
    repetitions: sortedReps,
    repetitionCount: sortedReps.length,
    deploymentGroups: [...deploymentGroups].sort(),
    runsByTarget,
    scenario: runs[0]?.scenario ?? 'scenarioA',
  };
}

function resolveTopologyCounts(targets, options = {}) {
  let maxTargetDataHosts = 0;
  for (const targetId of targets) {
    const cfg = getScenarioBConfiguration(targetId);
    if (cfg.dataHostCount > maxTargetDataHosts) maxTargetDataHosts = cfg.dataHostCount;
  }
  const dataNodeVmCount = options.dataNodeVmCount ?? maxTargetDataHosts;
  if (!numberIsSafeInteger(dataNodeVmCount) || dataNodeVmCount < maxTargetDataHosts) {
    throw new Error(
      `dataNodeVmCount (${dataNodeVmCount}) must be an integer >= ${maxTargetDataHosts}`,
    );
  }
  const dedicatedLoadGeneratorVmCount =
    options.dedicatedLoadGeneratorVmCount ?? DEDICATED_LOAD_GENERATOR_VM_COUNT;
  if (!numberIsSafeInteger(dedicatedLoadGeneratorVmCount) || dedicatedLoadGeneratorVmCount < 0) {
    throw new Error(
      `dedicatedLoadGeneratorVmCount (${dedicatedLoadGeneratorVmCount}) must be an integer >= 0`,
    );
  }
  return {
    dataNodeVmCount,
    dedicatedLoadGeneratorVmCount,
    totalClusterVmCount: dataNodeVmCount + dedicatedLoadGeneratorVmCount,
  };
}

function resolveMachineSpec(machineType, priceTable = null) {
  if (numberIsSafeInteger(priceTable?.vcpus) && priceTable.vcpus > 0 &&
      numberIsSafeInteger(priceTable?.memoryGib) && priceTable.memoryGib > 0) {
    return {vcpus: priceTable.vcpus, memoryGib: priceTable.memoryGib};
  }
  if (nonEmptyString(machineType) &&
      Object.prototype.hasOwnProperty.call(MACHINE_TYPE_SPECS, machineType)) {
    return MACHINE_TYPE_SPECS[machineType];
  }
  throw new Error(
    `Unknown GCP machine type "${machineType}"; provide explicit priceTable.vcpus/memoryGib`,
  );
}

function parseBootDiskSizeGb(raw) {
  if (numberIsSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const match = /^([1-9][0-9]*)(?:GB|gb)?$/u.exec(stringTrim(raw));
    if (match) {
      const parsed = Number(match[1]);
      if (numberIsSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

function buildArmTopologySummary(
  targetId, dataNodeVmCount, dedicatedLoadGeneratorVmCount, machineSpec,
) {
  const cfg = getScenarioBConfiguration(targetId);
  const nativeView = cfg.resourceAccounting.views[COMPARISON_VIEW.ARCHITECTURE_NATIVE];
  const matchedView = cfg.resourceAccounting.views[COMPARISON_VIEW.MATCHED_TOTAL_BUDGET];
  const totalClusterVmCount = dataNodeVmCount + dedicatedLoadGeneratorVmCount;
  const productVmCount = cfg.dataHostCount;
  return objectFreeze({
    targetId: cfg.targetId,
    configurationId: cfg.configurationId,
    systemId: cfg.systemId,
    engineFamily: cfg.engineFamily,
    executionMode: cfg.executionMode,
    replicationModel: cfg.replicationContract.replicationModel,
    configuredReplicationFactor: cfg.replicationContract.configuredReplicationFactor,
    quorumDurableCommits: cfg.replicationContract.quorumDurableCommits,
    mandatoryRoles: cfg.resourceAccounting.mandatoryRoles,
    productVmCount,
    architectureNativeProductVmCount: nativeView.totalProductContainers,
    matchedBudgetProductVmCount: dataNodeVmCount,
    dedicatedLoadGeneratorVmCount,
    totalClusterVmCount,
    allocatedVcpuProduct: dataNodeVmCount * machineSpec.vcpus,
    allocatedMemoryGibProduct: dataNodeVmCount * machineSpec.memoryGib,
    allocatedVcpuWholeCluster: totalClusterVmCount * machineSpec.vcpus,
    allocatedMemoryGibWholeCluster: totalClusterVmCount * machineSpec.memoryGib,
    accountingViews: objectFreeze({
      [COMPARISON_VIEW.ARCHITECTURE_NATIVE]: nativeView,
      [COMPARISON_VIEW.MATCHED_TOTAL_BUDGET]: objectFreeze({
        ...matchedView,
        matchedVmCount: dataNodeVmCount,
        totalVcpu: dataNodeVmCount * machineSpec.vcpus,
        totalMemoryGb: dataNodeVmCount * machineSpec.memoryGib,
        totalDiskCapacityGb: dataNodeVmCount * PERSISTENT_DATA_DISK_SIZE_GB,
      }),
    }),
  });
}

function validatePhaseBreakdown(phaseBreakdown) {
  if (!phaseBreakdown || typeof phaseBreakdown !== 'object') {
    throw new Error('phaseBreakdown must be an object with non-negative second counts');
  }
  const normalized = {};
  for (const key of PHASE_KEYS) {
    const val = phaseBreakdown[key];
    if (!numberIsFinite(val) || val < 0) {
      throw new Error(`phaseBreakdown.${key} must be a non-negative finite number`);
    }
    normalized[key] = val;
  }
  return normalized;
}

function resolveDefaultPhaseBreakdown(stageId, scenario, measuredRunCount) {
  if (stageId === SEVEN_NODE_CAMPAIGN_STAGE.P1_LAGRANGE_PREFLIGHT) return P1_PHASE_BREAKDOWN;
  if (scenario === 'scenarioB') {
    return measuredRunCount === 1 ? P1_PHASE_BREAKDOWN : P2_PHASE_BREAKDOWN;
  }
  return SCENARIO_A_PHASE_BREAKDOWN;
}

function resolveDefaultStageId(targets, dataNodeVmCount, scenario) {
  if (dataNodeVmCount === SEVEN_NODE_DATA_VM_COUNT) {
    const isLagrangeOnly = targets.length === 1 &&
      targets[0] === SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3;
    return isLagrangeOnly ?
      SEVEN_NODE_CAMPAIGN_STAGE.P1_LAGRANGE_PREFLIGHT :
      SEVEN_NODE_CAMPAIGN_STAGE.P2_PAIRED_PILOT;
  }
  return scenario === 'scenarioB' ?
    SEVEN_NODE_CAMPAIGN_STAGE.SCENARIO_B_CAMPAIGN :
    SEVEN_NODE_CAMPAIGN_STAGE.SCENARIO_A_CAMPAIGN;
}

function resolveVmProvisioningMode(mode) {
  const resolved = mode ?? VM_PROVISIONING_MODE.SHARED_CAMPAIGN_CLUSTER;
  if (resolved !== VM_PROVISIONING_MODE.SHARED_CAMPAIGN_CLUSTER &&
      resolved !== VM_PROVISIONING_MODE.FRESH_CLUSTER_PER_DEPLOYMENT) {
    throw new Error(`unknown vmProvisioningMode ${resolved}`);
  }
  return resolved;
}

function resolveMaxAttempts(rawMaxAttempts) {
  const maxAttempts = rawMaxAttempts ?? 1;
  if (!numberIsSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`maxAttempts must be a positive integer >= 1, got ${rawMaxAttempts}`);
  }
  return maxAttempts;
}

function computeElapsedAndVmHours({
  manifestSummary,
  topologyCounts,
  phaseBreakdown,
  vmProvisioningMode,
  maxAttempts,
}) {
  const vmClusterProvisionCount =
    vmProvisioningMode === VM_PROVISIONING_MODE.FRESH_CLUSTER_PER_DEPLOYMENT ?
      manifestSummary.deploymentCount : 1;
  const singleAttemptVmCreationCount =
    vmClusterProvisionCount * topologyCounts.totalClusterVmCount;
  const maxTotalVmCreationCount = singleAttemptVmCreationCount * maxAttempts;
  const clusterLifecycleSeconds = vmClusterProvisionCount *
    (phaseBreakdown.provisioningSeconds + phaseBreakdown.teardownSeconds);
  const deploymentLifecycleSeconds =
    manifestSummary.deploymentCount * phaseBreakdown.formationSeconds;
  const perMeasuredRunSeconds = phaseBreakdown.datasetLoadSeconds +
    phaseBreakdown.warmupSeconds + phaseBreakdown.measurementSeconds + phaseBreakdown.drainSeconds;
  const measuredRunLifecycleSeconds = manifestSummary.measuredRunCount * perMeasuredRunSeconds;
  const singleAttemptElapsedSeconds = clusterLifecycleSeconds + deploymentLifecycleSeconds +
    measuredRunLifecycleSeconds + phaseBreakdown.reservedRetryAllowanceSeconds;
  const totalElapsedSeconds = singleAttemptElapsedSeconds * maxAttempts;
  const singleAttemptElapsedHours = singleAttemptElapsedSeconds / SECONDS_PER_HOUR;
  const singleAttemptClusterVmHours = roundVmHours(
    topologyCounts.totalClusterVmCount * singleAttemptElapsedHours,
  );
  const totalClusterVmHours = roundVmHours(singleAttemptClusterVmHours * maxAttempts);
  return {
    vmProvisioningMode,
    vmClusterProvisionCount,
    measuredRunCount: manifestSummary.measuredRunCount,
    deploymentCount: manifestSummary.deploymentCount,
    retainedRunCount: manifestSummary.retainedRunCount,
    singleAttemptVmCreationCount,
    vmCreationCount: singleAttemptVmCreationCount,
    maxTotalVmCreationCount,
    maxAttempts,
    clusterLifecycleSeconds,
    deploymentLifecycleSeconds,
    measuredRunLifecycleSeconds,
    singleAttemptElapsedSeconds,
    totalElapsedSeconds,
    singleAttemptClusterVmHours,
    totalClusterVmHours,
  };
}

function computeConservativeCostBreakdown({
  vmHours,
  elapsedSeconds,
  measuredRunCount,
  totalSsdGb,
  priceTable,
}) {
  const expectedComputeUsd = roundUsd(vmHours * priceTable.computeUsdPerVmHour);
  const elapsedHours = elapsedSeconds / SECONDS_PER_HOUR;
  const proratedDiskUsd = roundUsd(
    totalSsdGb * (elapsedHours / HOURS_PER_MONTH) * priceTable.pdSsdUsdPerGbMonth,
  );
  const networkEgressUpperBoundUsd = roundUsd(
    measuredRunCount * priceTable.networkEgressUpperBoundGbPerArm *
      priceTable.networkEgressUsdPerGb,
  );
  const extraRoleAndIopsOverheadUsd = roundUsd(
    measuredRunCount * priceTable.iopsAndSnapshotOverheadAllowanceUsdPerArm,
  );
  const diskAndNetworkUpperBoundUsd = roundUsd(
    proratedDiskUsd + networkEgressUpperBoundUsd + extraRoleAndIopsOverheadUsd,
  );
  const expectedTotalUsd = roundUsd(expectedComputeUsd + proratedDiskUsd);
  const conservativeUpperBoundTotalUsd = roundUsd(
    (expectedComputeUsd + diskAndNetworkUpperBoundUsd) * CONTINGENCY_MULTIPLIER,
  );
  return {
    expectedComputeUsd,
    proratedDiskUsd,
    networkEgressUpperBoundUsd,
    extraRoleAndIopsOverheadUsd,
    diskAndNetworkUpperBoundUsd,
    expectedTotalUsd,
    conservativeUpperBoundTotalUsd,
  };
}

function normalizeCandidateIdentity(candidate) {
  if (!candidate || typeof candidate !== 'object') {
    return {productCommitSha: null, harnessCommitSha: null, artifactIdentity: null};
  }
  return {
    productCommitSha: nonEmptyString(candidate.productCommitSha) ?
      stringTrim(candidate.productCommitSha) : null,
    harnessCommitSha: nonEmptyString(candidate.harnessCommitSha) ?
      stringTrim(candidate.harnessCommitSha) : null,
    artifactIdentity: nonEmptyString(candidate.artifactIdentity ?? candidate.imageIdentity) ?
      stringTrim(candidate.artifactIdentity ?? candidate.imageIdentity) : null,
  };
}

function resolveDatedPriceTableForZone(zone, machineType = DEFAULT_MACHINE_TYPE) {
  const tables = [DEFAULT_FINLAND_PRICE_TABLE, DEFAULT_US_CENTRAL1_PRICE_TABLE];
  for (const table of tables) {
    if (table.zone === zone && table.machineType === machineType) return table;
  }
  return null;
}

function resolvePriceTableForPreflight(options) {
  if (options.priceTable) return options.priceTable;
  if (nonEmptyString(options.zone)) {
    const machineType = options.machineType ?? DEFAULT_MACHINE_TYPE;
    const found = resolveDatedPriceTableForZone(stringTrim(options.zone), machineType);
    if (!found) {
      throw new Error(
        `No dated price table for zone ${options.zone} and machineType ${machineType}; ` +
        'pass an explicit dated priceTable',
      );
    }
    return found;
  }
  return DEFAULT_FINLAND_PRICE_TABLE;
}

function resolveBootDiskSpec(options) {
  const bootDiskSizeGb = options.bootDiskSizeGb !== undefined ?
    parseBootDiskSizeGb(options.bootDiskSizeGb) :
    (options.bootDiskSize !== undefined ?
      parseBootDiskSizeGb(options.bootDiskSize) : BOOT_DISK_SIZE_GB);
  if (bootDiskSizeGb === null) {
    throw new Error(`invalid bootDiskSizeGb: ${options.bootDiskSizeGb ?? options.bootDiskSize}`);
  }
  const bootDiskType = options.bootDiskType ?? DEFAULT_BOOT_DISK_TYPE;
  if (!nonEmptyString(bootDiskType)) {
    throw new Error(`invalid bootDiskType: ${bootDiskType}`);
  }
  return {bootDiskSizeGb, bootDiskType: stringTrim(bootDiskType)};
}

function resolvePreflightInputs(options, manifest, manifestSummary, topologyCounts) {
  const targets = [...manifest.targets];
  const stageId = options.stageId ??
    resolveDefaultStageId(targets, topologyCounts.dataNodeVmCount, manifestSummary.scenario);
  const clusterPrefix = options.clusterPrefix ?? DEFAULT_CLUSTER_PREFIX;
  const priceTable = resolvePriceTableForPreflight(options);
  const zone = nonEmptyString(options.zone) ? stringTrim(options.zone) : priceTable.zone;
  const machineType = nonEmptyString(options.machineType) ?
    stringTrim(options.machineType) : priceTable.machineType;
  if (!hasValidPriceTable(priceTable, zone, machineType)) {
    throw new Error(
      'buildCampaignSpendPreflight requires a valid dated priceTable aligned with ' +
      `zone ${zone} and machineType ${machineType}`,
    );
  }
  const machineSpec = resolveMachineSpec(machineType, priceTable);
  const {bootDiskSizeGb, bootDiskType} = resolveBootDiskSpec(options);
  const phaseBreakdown = validatePhaseBreakdown(
    options.phaseBreakdown ?? resolveDefaultPhaseBreakdown(
      stageId, manifestSummary.scenario, manifestSummary.measuredRunCount,
    ),
  );
  const isSevenNode = topologyCounts.dataNodeVmCount === SEVEN_NODE_DATA_VM_COUNT;
  return {
    targets, stageId, executionTarget: options.executionTarget ?? 'gcp', clusterPrefix,
    campaignAllocationId: options.campaignAllocationId ?? `${manifest.campaignId}:${clusterPrefix}`,
    project: nonEmptyString(options.project) ? stringTrim(options.project) : null,
    zone, machineType, machineSpec, bootDiskSizeGb, bootDiskType, priceTable, phaseBreakdown,
    vmProvisioningMode: resolveVmProvisioningMode(options.vmProvisioningMode),
    maxAttempts: resolveMaxAttempts(options.maxAttempts),
    schema: options.schema ??
      (isSevenNode ? SEVEN_NODE_BUDGET_PREFLIGHT_SCHEMA : CAMPAIGN_SPEND_PREFLIGHT_SCHEMA),
  };
}

/**
 * Builds the frozen whole-topology price, VM-hour, VM-creation, provider-lifetime,
 * and cleanup preflight plan solely from the canonical ordered campaign manifest.
 * Never invents or drifts from `manifest.runs`.
 * @param {Object} options
 * @return {Object}
 */
function buildCampaignSpendPreflight(options = {}) {
  const manifest = options.manifest;
  const manifestDigest = validateCanonicalManifestInput(manifest);
  const manifestSummary = summarizeManifestRuns(manifest);
  const topologyCounts = resolveTopologyCounts(manifest.targets, options);
  const resolved = resolvePreflightInputs(options, manifest, manifestSummary, topologyCounts);
  const {
    targets, stageId, executionTarget, clusterPrefix, campaignAllocationId, project, zone,
    machineType, machineSpec, bootDiskSizeGb, bootDiskType, priceTable, phaseBreakdown,
    vmProvisioningMode, maxAttempts, schema,
  } = resolved;
  const accounting = computeElapsedAndVmHours({
    manifestSummary, topologyCounts, phaseBreakdown, vmProvisioningMode, maxAttempts,
  });
  const vmMaxRunDurationSeconds =
    options.vmMaxRunDurationSeconds ?? mathCeil(accounting.singleAttemptElapsedSeconds);
  const providerLifetimeFlags = gcpVmLifetimeGcloudArgs(
    vmMaxRunDurationSeconds,
    'VM_MAX_RUN_DURATION_SECONDS',
  );
  const pulumiInstanceArgs = gcpVmLifetimeInstanceArgs(
    vmMaxRunDurationSeconds,
    'maxRunDurationSeconds',
  );
  const totalBootDiskGb = topologyCounts.totalClusterVmCount * bootDiskSizeGb;
  const totalDataDiskGb = topologyCounts.dataNodeVmCount * PERSISTENT_DATA_DISK_SIZE_GB;
  const totalSsdGb = totalBootDiskGb + totalDataDiskGb;
  const singleAttemptCost = computeConservativeCostBreakdown({
    vmHours: accounting.singleAttemptClusterVmHours,
    elapsedSeconds: accounting.singleAttemptElapsedSeconds,
    measuredRunCount: manifestSummary.measuredRunCount,
    totalSsdGb,
    priceTable,
  });
  const totalCost = computeConservativeCostBreakdown({
    vmHours: accounting.totalClusterVmHours,
    elapsedSeconds: accounting.totalElapsedSeconds,
    measuredRunCount: manifestSummary.measuredRunCount * maxAttempts,
    totalSsdGb,
    priceTable,
  });
  const arms = Object.fromEntries(
    arrayMap(targets, (targetId) => [
      targetId,
      buildArmTopologySummary(
        targetId,
        topologyCounts.dataNodeVmCount,
        topologyCounts.dedicatedLoadGeneratorVmCount,
        machineSpec,
      ),
    ]),
  );
  const vmNames = arrayMap(
    Array.from({length: topologyCounts.totalClusterVmCount}, (_unused, idx) => idx + 1),
    (index) => `${clusterPrefix}-${index}`,
  );
  const body = {
    schema, campaignId: manifest.campaignId, campaignAllocationId, manifestDigest,
    stageId, executionTarget, project,
    authorizationStatus: 'planning-only-requires-explicit-operator-approval',
    region: priceTable.region, zone, machineType, targets,
    candidate: normalizeCandidateIdentity(options.candidate), priceTable, manifestSummary,
    topology: {
      clusterPrefix, totalClusterVmCount: topologyCounts.totalClusterVmCount,
      dataNodeVmCount: topologyCounts.dataNodeVmCount,
      dedicatedLoadGeneratorVmCount: topologyCounts.dedicatedLoadGeneratorVmCount,
      bootDiskSizeGb, bootDiskType, replicationFactor: REPLICATION_FACTOR, vmNames, arms,
    },
    phaseBreakdown,
    retryPolicy: {
      automaticBillableRetries: 0, autoRetrySpendingPermitted: false,
      nightlyCloudPermitted: false, maxAttempts,
    },
    vmHourAccounting: {...accounting, armCount: targets.length},
    costEstimate: {
      currency: priceTable.currency, estimateOnly: true, isBilledCost: false,
      costBasis: 'conservative-planning-upper-bound-estimate',
      singleAttemptExpectedComputeUsd: singleAttemptCost.expectedComputeUsd,
      singleAttemptConservativeUpperBoundUsd: singleAttemptCost.conservativeUpperBoundTotalUsd,
      ...totalCost,
      note: 'Conservative planning upper-bound estimate derived from canonical manifest and ' +
        'dated regional price table; not billed cost evidence.',
    },
    quotaRequirements: {
      requiredVmCount: topologyCounts.totalClusterVmCount,
      requiredVcpus: topologyCounts.totalClusterVmCount * machineSpec.vcpus,
      requiredMemoryGib: topologyCounts.totalClusterVmCount * machineSpec.memoryGib,
      requiredSsdGb: totalSsdGb,
    },
    providerLifetimeContract: {
      ownerQuestId: 'gcp-bounded-vm-lifetime',
      ownerModule: 'test/distributed/harness/gcp-vm-lifetime.js',
      vmMaxRunDurationSeconds, providerLifetimeFlags, pulumiInstanceArgs,
      requireEffectiveTerminationReadback: true, requireBootDiskAutoDeleteReadback: true,
    },
    teardownPlan: {
      entrypoint: 'docs/benchmarks/cloud/provision-gcp.sh --teardown',
      env: {
        CLUSTER_VM_COUNT: String(topologyCounts.totalClusterVmCount), CLUSTER_PREFIX: clusterPrefix,
      },
      expectedDeletedVms: vmNames, expectedDeletedFirewallRule: `${clusterPrefix}-internal`,
      projectScopedPrefixOnly: true, unrelatedDeletionForbidden: true,
    },
  };
  const planDigest = sha256Canonical(body);
  return deepFreeze({...body, planDigest});
}

function buildSevenNodeCampaignBudgetPreflight(options = {}) {
  return buildCampaignSpendPreflight({
    ...options,
    dataNodeVmCount: SEVEN_NODE_DATA_VM_COUNT,
    dedicatedLoadGeneratorVmCount: DEDICATED_LOAD_GENERATOR_VM_COUNT,
    schema: SEVEN_NODE_BUDGET_PREFLIGHT_SCHEMA,
  });
}

function isPositiveFiniteRate(value) {
  return numberIsFinite(value) && value > 0;
}

function isNonNegativeFinite(value) {
  return numberIsFinite(value) && value >= 0;
}

function hasValidPriceTableHeader(price, expectedZone, expectedMachineType) {
  if (!price || typeof price !== 'object') return false;
  if (!nonEmptyString(price.currency) || !nonEmptyString(price.priceTableDate)) return false;
  if (!nonEmptyString(price.region) || !nonEmptyString(price.zone) ||
      !nonEmptyString(price.machineType)) return false;
  if (!stringStartsWith(price.zone, `${price.region}-`)) return false;
  if (expectedZone !== null && price.zone !== expectedZone) return false;
  return expectedMachineType === null || price.machineType === expectedMachineType;
}

function hasValidPriceTable(price, expectedZone = null, expectedMachineType = null) {
  if (!hasValidPriceTableHeader(price, expectedZone, expectedMachineType)) return false;
  return isPositiveFiniteRate(price.computeUsdPerVmHour) &&
    isPositiveFiniteRate(price.pdSsdUsdPerGbMonth) &&
    isNonNegativeFinite(price.networkEgressUsdPerGb) &&
    isNonNegativeFinite(price.networkEgressUpperBoundGbPerArm) &&
    isNonNegativeFinite(price.iopsAndSnapshotOverheadAllowanceUsdPerArm);
}

function meetsSingleQuota(available, required) {
  return numberIsSafeInteger(available) && available >= required;
}

function hasSufficientQuota(quota, req) {
  if (!quota || typeof quota !== 'object' || !req) return false;
  return meetsSingleQuota(quota.availableCpus, req.requiredVcpus) &&
    meetsSingleQuota(quota.availableInstances, req.requiredVmCount) &&
    meetsSingleQuota(quota.availableSsdGb, req.requiredSsdGb);
}

function refuseSpend(refusalCode, reason, planDigest = null, manifestDigest = null) {
  return objectFreeze({
    admitted: false,
    refusalCode,
    reason,
    planDigest,
    manifestDigest,
  });
}

function checkProviderExpiryAdmission(lifetimeSeconds, planDigest, manifestDigest) {
  try {
    gcpVmLifetimeGcloudArgs(lifetimeSeconds, 'VM_MAX_RUN_DURATION_SECONDS');
    return null;
  } catch (error) {
    return refuseSpend(
      SEVEN_NODE_BUDGET_REFUSAL.MISSING_PROVIDER_EXPIRY,
      error.message,
      planDigest,
      manifestDigest,
    );
  }
}

function hasAutomaticBillableRetryRequest(plan, approval) {
  return Boolean(
    plan?.phaseBreakdown?.reservedRetryAllowanceSeconds > 0 ||
    plan?.retryPolicy?.automaticBillableRetries > 0 ||
    approval?.allowAutomaticBillableRetries === true,
  );
}

function isApprovedByNamedOperator(approval) {
  return Boolean(
    approval && typeof approval === 'object' && approval.approved === true &&
      nonEmptyString(approval.approvedBy),
  );
}

function isApprovalTimestampActive(approval, nowMs) {
  const expiresAtMs = typeof approval?.expiresAt === 'string' ? dateParse(approval.expiresAt) : NaN;
  return numberIsFinite(expiresAtMs) && nowMs < expiresAtMs;
}

function extractRecomputationOptions(manifest, plan) {
  const topology = plan.topology ?? {};
  const vmAccounting = plan.vmHourAccounting ?? {};
  const retryPolicy = plan.retryPolicy ?? {};
  const lifetime = plan.providerLifetimeContract ?? {};
  return {
    manifest,
    stageId: plan.stageId,
    executionTarget: plan.executionTarget,
    project: plan.project,
    zone: plan.zone,
    machineType: plan.machineType,
    bootDiskSizeGb: topology.bootDiskSizeGb,
    bootDiskType: topology.bootDiskType,
    clusterPrefix: topology.clusterPrefix,
    campaignAllocationId: plan.campaignAllocationId,
    candidate: plan.candidate,
    priceTable: plan.priceTable,
    phaseBreakdown: plan.phaseBreakdown,
    vmProvisioningMode: vmAccounting.vmProvisioningMode,
    maxAttempts: retryPolicy.maxAttempts,
    dataNodeVmCount: topology.dataNodeVmCount,
    dedicatedLoadGeneratorVmCount: topology.dedicatedLoadGeneratorVmCount,
    vmMaxRunDurationSeconds: lifetime.vmMaxRunDurationSeconds,
    schema: plan.schema,
  };
}

function validatePlanDigestAndInputs(manifest, plan) {
  const declaredPlanDigest = typeof plan?.planDigest === 'string' ? plan.planDigest : null;
  if (!manifest || typeof manifest !== 'object' || !plan || typeof plan !== 'object') {
    return {
      refusal: refuseSpend(
        SEVEN_NODE_BUDGET_REFUSAL.MISSING_MANIFEST_OR_PLAN,
        'Both canonical manifest and preflight plan are required for spend admission',
        declaredPlanDigest,
      ),
    };
  }
  let manifestDigest;
  try {
    manifestDigest = validateCanonicalManifestInput(manifest);
  } catch (error) {
    return {
      refusal: refuseSpend(
        SEVEN_NODE_BUDGET_REFUSAL.MANIFEST_DIGEST_MISMATCH,
        error.message,
        declaredPlanDigest,
      ),
    };
  }
  if (!hasValidPriceTable(plan.priceTable, plan.zone ?? null, plan.machineType ?? null)) {
    return {
      refusal: refuseSpend(
        SEVEN_NODE_BUDGET_REFUSAL.MISSING_PRICE_OR_QUOTA_INPUT,
        'Dated regional price table is missing, invalid, or misaligned with zone/machineType',
        declaredPlanDigest,
        manifestDigest,
      ),
    };
  }
  return {declaredPlanDigest, manifestDigest};
}

function recomputeAndVerifyAuthoritativePlan(manifest, plan) {
  const checked = validatePlanDigestAndInputs(manifest, plan);
  if (checked.refusal) return checked;
  const {declaredPlanDigest, manifestDigest} = checked;
  const computedBodyDigest = computePlanBodyDigest(plan);
  if (!declaredPlanDigest || declaredPlanDigest !== computedBodyDigest) {
    return {
      refusal: refuseSpend(
        SEVEN_NODE_BUDGET_REFUSAL.PLAN_DIGEST_MISMATCH,
        `Plan body digest ${computedBodyDigest} does not match declared planDigest ${declaredPlanDigest}`,
        computedBodyDigest,
        manifestDigest,
      ),
    };
  }
  let recomputedPlan;
  try {
    recomputedPlan = buildCampaignSpendPreflight(extractRecomputationOptions(manifest, plan));
  } catch (error) {
    return {
      refusal: refuseSpend(
        SEVEN_NODE_BUDGET_REFUSAL.PLAN_INTEGRITY_MISMATCH,
        `Could not recompute authoritative plan from manifest: ${error.message}`,
        declaredPlanDigest,
        manifestDigest,
      ),
    };
  }
  if (recomputedPlan.planDigest !== declaredPlanDigest) {
    return {
      refusal: refuseSpend(
        SEVEN_NODE_BUDGET_REFUSAL.PLAN_INTEGRITY_MISMATCH,
        `Authoritative recomputed plan digest ${recomputedPlan.planDigest} differs from submitted ${declaredPlanDigest}`,
        recomputedPlan.planDigest,
        manifestDigest,
      ),
    };
  }
  return {recomputedPlan, manifestDigest};
}

function refuseForPlan(plan, code, reason) {
  return refuseSpend(code, reason, plan.planDigest, plan.manifestDigest);
}

function checkProjectAndAccountBinding(recomputedPlan, approval, runtimeContext) {
  const effectiveProject = runtimeContext.project ?? recomputedPlan.project;
  const projectMismatch = !nonEmptyString(effectiveProject) ||
    approval.project !== effectiveProject ||
    (recomputedPlan.project !== null && recomputedPlan.project !== effectiveProject);
  if (projectMismatch) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.PROJECT_MISMATCH,
      `Approval project (${approval.project}) does not match active project (${effectiveProject})`);
  }
  const activeAccount = runtimeContext.account;
  if (!nonEmptyString(activeAccount) || approval.account !== activeAccount) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.ACCOUNT_MISMATCH,
      `Approval account (${approval.account}) does not match active gcloud account (${activeAccount})`);
  }
  return null;
}

function checkRuntimeVmAndLifetimeSpec(recomputedPlan, runtimeContext) {
  const mustProvide = runtimeContext.requireVmCreateSpec === true;
  const plannedVms = recomputedPlan.topology.totalClusterVmCount;
  if (mustProvide || runtimeContext.vmCount !== undefined) {
    const actualVms = Number(runtimeContext.vmCount);
    if (!numberIsSafeInteger(actualVms) || actualVms !== plannedVms) {
      return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.PLAN_INTEGRITY_MISMATCH,
        `Runtime vmCount (${runtimeContext.vmCount}) does not match planned (${plannedVms})`);
    }
  }
  const plannedLifetime = recomputedPlan.providerLifetimeContract.vmMaxRunDurationSeconds;
  if (mustProvide || runtimeContext.vmMaxRunDurationSeconds !== undefined) {
    const actualLifetime = Number(runtimeContext.vmMaxRunDurationSeconds);
    if (!numberIsSafeInteger(actualLifetime) || actualLifetime !== plannedLifetime) {
      return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_LIFETIME,
        `Runtime vmMaxRunDurationSeconds (${runtimeContext.vmMaxRunDurationSeconds}) ` +
          `does not match planned lifetime (${plannedLifetime})`);
    }
  }
  return null;
}

function checkRuntimeMachineAndDiskSpec(recomputedPlan, runtimeContext) {
  const mustProvide = runtimeContext.requireVmCreateSpec === true;
  if (mustProvide || runtimeContext.machineType !== undefined) {
    if (runtimeContext.machineType !== recomputedPlan.machineType) {
      return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.PLAN_INTEGRITY_MISMATCH,
        `Runtime machineType (${runtimeContext.machineType}) does not match planned ` +
          `(${recomputedPlan.machineType})`);
    }
  }
  const rawDiskSize = runtimeContext.bootDiskSizeGb ?? runtimeContext.bootDiskSize;
  if (mustProvide || rawDiskSize !== undefined) {
    const parsedGb = parseBootDiskSizeGb(rawDiskSize);
    if (parsedGb !== recomputedPlan.topology.bootDiskSizeGb) {
      return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.PLAN_INTEGRITY_MISMATCH,
        `Runtime bootDiskSize (${rawDiskSize}) does not match planned ` +
          `(${recomputedPlan.topology.bootDiskSizeGb}GB)`);
    }
  }
  if (mustProvide || runtimeContext.bootDiskType !== undefined) {
    if (runtimeContext.bootDiskType !== recomputedPlan.topology.bootDiskType) {
      return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.PLAN_INTEGRITY_MISMATCH,
        `Runtime bootDiskType (${runtimeContext.bootDiskType}) does not match planned ` +
          `(${recomputedPlan.topology.bootDiskType})`);
    }
  }
  return null;
}

function checkRuntimeAndApprovalBinding(recomputedPlan, approval, runtimeContext = {}) {
  const projectOrAccount = checkProjectAndAccountBinding(recomputedPlan, approval, runtimeContext);
  if (projectOrAccount) return projectOrAccount;
  const effectiveZone = runtimeContext.zone ?? recomputedPlan.zone;
  if (!nonEmptyString(effectiveZone) || approval.zone !== effectiveZone ||
      recomputedPlan.zone !== effectiveZone) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.ZONE_MISMATCH,
      `Approval zone (${approval.zone}) does not match planned/active zone (${effectiveZone})`);
  }
  const vmOrLifetime = checkRuntimeVmAndLifetimeSpec(recomputedPlan, runtimeContext);
  if (vmOrLifetime) return vmOrLifetime;
  const machineOrDisk = checkRuntimeMachineAndDiskSpec(recomputedPlan, runtimeContext);
  if (machineOrDisk) return machineOrDisk;
  return checkStageAllocationAndCandidateBinding(recomputedPlan, approval, runtimeContext);
}

function checkAllocationIdentityBinding(recomputedPlan, approval, runtimeContext) {
  const effectiveAllocation = runtimeContext.campaignAllocationId ??
    recomputedPlan.campaignAllocationId;
  const effectivePrefix = runtimeContext.clusterPrefix ?? recomputedPlan.topology.clusterPrefix;
  const valid = nonEmptyString(effectiveAllocation) && nonEmptyString(effectivePrefix) &&
    approval.campaignAllocationId === effectiveAllocation &&
    approval.clusterPrefix === effectivePrefix &&
    recomputedPlan.campaignAllocationId === effectiveAllocation &&
    recomputedPlan.topology.clusterPrefix === effectivePrefix;
  if (!valid) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.ALLOCATION_IDENTITY_MISMATCH,
      `Approval allocation (${approval.campaignAllocationId}/${approval.clusterPrefix}) ` +
        `does not match (${effectiveAllocation}/${effectivePrefix})`);
  }
  return null;
}

function checkStageAllocationAndCandidateBinding(recomputedPlan, approval, runtimeContext = {}) {
  const effectiveStage = runtimeContext.stageId ?? recomputedPlan.stageId;
  if (!nonEmptyString(effectiveStage) || approval.stageId !== effectiveStage ||
      recomputedPlan.stageId !== effectiveStage) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.STAGE_MISMATCH,
      `Approval stageId (${approval.stageId}) does not match stage (${effectiveStage})`);
  }
  const allocationRefusal = checkAllocationIdentityBinding(
    recomputedPlan, approval, runtimeContext,
  );
  if (allocationRefusal) return allocationRefusal;
  return checkCandidateIdentityBinding(recomputedPlan, approval, runtimeContext);
}

function checkCandidateIdentityBinding(recomputedPlan, approval, runtimeContext = {}) {
  const expected = normalizeCandidateIdentity(runtimeContext.candidate ?? recomputedPlan.candidate);
  const approved = normalizeCandidateIdentity(approval.candidate);
  const planCand = recomputedPlan.candidate;
  const complete = Boolean(
    expected.productCommitSha && expected.harnessCommitSha && expected.artifactIdentity,
  );
  const matches = complete &&
    approved.productCommitSha === expected.productCommitSha &&
    approved.harnessCommitSha === expected.harnessCommitSha &&
    approved.artifactIdentity === expected.artifactIdentity &&
    planCand.productCommitSha === expected.productCommitSha &&
    planCand.harnessCommitSha === expected.harnessCommitSha &&
    planCand.artifactIdentity === expected.artifactIdentity;
  if (!matches) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.CANDIDATE_IDENTITY_MISMATCH,
      'Approval candidate identity (productCommitSha, harnessCommitSha, artifactIdentity) ' +
        'is missing or does not match the planned/active candidate');
  }
  return null;
}

function checkOperatorApprovalIdentity(approval, planDigest, manifestDigest, nowMs) {
  const refuse = (code, msg) => refuseSpend(code, msg, planDigest, manifestDigest);
  if (!isApprovedByNamedOperator(approval)) {
    return refuse(SEVEN_NODE_BUDGET_REFUSAL.MISSING_OPERATOR_APPROVAL,
      'Explicit operator spend approval is required before any GCP resource creation');
  }
  if (approval.approvedPlanDigest !== planDigest) {
    return refuse(SEVEN_NODE_BUDGET_REFUSAL.PLAN_DIGEST_MISMATCH,
      `Approved plan digest ${approval.approvedPlanDigest} does not match frozen plan ${planDigest}`);
  }
  if (approval.manifestDigest !== manifestDigest) {
    return refuse(SEVEN_NODE_BUDGET_REFUSAL.MANIFEST_DIGEST_MISMATCH,
      `Approved manifestDigest ${approval.manifestDigest} does not match ${manifestDigest}`);
  }
  if (!isApprovalTimestampActive(approval, nowMs)) {
    return refuse(SEVEN_NODE_BUDGET_REFUSAL.APPROVAL_EXPIRED,
      'Operator spend approval has expired or is missing a valid expiresAt timestamp');
  }
  return null;
}

function isExceedingFiniteLimit(actual, limit) {
  return !numberIsFinite(limit) || actual > limit;
}

function checkApprovedBudgetCaps(recomputedPlan, approval) {
  const upperUsd = recomputedPlan.costEstimate.conservativeUpperBoundTotalUsd;
  if (isExceedingFiniteLimit(upperUsd, approval.approvedMaxUsd)) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_USD,
      `Conservative upper-bound estimate USD ${upperUsd} exceeds approved envelope USD ` +
        `${approval.approvedMaxUsd}`);
  }
  const totalVmHours = recomputedPlan.vmHourAccounting.totalClusterVmHours;
  if (isExceedingFiniteLimit(totalVmHours, approval.approvedMaxVmHours)) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_VM_HOURS,
      `Planned ${totalVmHours} VM-hours exceed approved ${approval.approvedMaxVmHours} VM-hours`);
  }
  const lifetimeSeconds = recomputedPlan.providerLifetimeContract.vmMaxRunDurationSeconds;
  if (!meetsSingleQuota(approval.approvedMaxLifetimeSeconds, lifetimeSeconds)) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_LIFETIME,
      `VM maxRunDurationSeconds (${lifetimeSeconds}) exceeds approved lifetime ` +
        `(${approval.approvedMaxLifetimeSeconds})`);
  }
  const plannedAttempts = recomputedPlan.retryPolicy.maxAttempts;
  if (!meetsSingleQuota(approval.approvedMaxAttempts, plannedAttempts)) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_ATTEMPTS,
      `Planned maxAttempts (${plannedAttempts}) exceeds approved maxAttempts ` +
        `(${approval.approvedMaxAttempts})`);
  }
  return null;
}

function evaluateCampaignSpendAdmission({
  manifest, plan, approval, quota, runtimeContext = {}, nowMs = Date.now(),
}) {
  const verified = recomputeAndVerifyAuthoritativePlan(manifest, plan);
  if (verified.refusal) return verified.refusal;
  const {recomputedPlan, manifestDigest} = verified;
  const planDigest = recomputedPlan.planDigest;
  if (!hasSufficientQuota(quota, recomputedPlan.quotaRequirements)) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.MISSING_PRICE_OR_QUOTA_INPUT,
      'Required regional CPU/VM/SSD quota is missing or insufficient for the planned topology');
  }
  const lifetimeSeconds = recomputedPlan.providerLifetimeContract.vmMaxRunDurationSeconds;
  const expiryRefusal = checkProviderExpiryAdmission(lifetimeSeconds, planDigest, manifestDigest);
  if (expiryRefusal) return expiryRefusal;
  if (hasAutomaticBillableRetryRequest(recomputedPlan, approval)) {
    return refuseForPlan(recomputedPlan, SEVEN_NODE_BUDGET_REFUSAL.AUTO_RETRY_SPENDING_FORBIDDEN,
      'Automatic billable retries are forbidden; every failed cloud attempt must stop and tear down');
  }
  const identityRefusal = checkOperatorApprovalIdentity(
    approval, planDigest, manifestDigest, nowMs,
  );
  if (identityRefusal) return identityRefusal;
  const bindingRefusal = checkRuntimeAndApprovalBinding(
    recomputedPlan, approval, runtimeContext,
  );
  if (bindingRefusal) return bindingRefusal;
  const budgetRefusal = checkApprovedBudgetCaps(recomputedPlan, approval);
  if (budgetRefusal) return budgetRefusal;
  return objectFreeze({
    admitted: true, refusalCode: null, reason: 'admitted', planDigest, manifestDigest,
    recomputedPlan, costEstimateBasis: recomputedPlan.costEstimate.costBasis, isBilledCost: false,
  });
}

function sleepSyncMs(ms) {
  Atomics.wait(LOCK_SLEEP_ARRAY, 0, 0, ms);
}

function isProcessAlive(pid) {
  if (!numberIsSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function tryBreakStaleLock(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (numberIsSafeInteger(parsed?.pid) && !isProcessAlive(parsed.pid)) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch {
    // Lock file disappeared or is mid-write; retry normally.
  }
  return false;
}

function acquireExclusiveLock(lockPath) {
  const deadline = Date.now() + LOCK_WAIT_MAX_MS;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({pid: process.pid, startedAt: new Date().toISOString()}));
      fs.closeSync(fd);
      return;
    } catch (error) {
      if (error?.code !== 'EEXIST' || Date.now() >= deadline) {
        throw new Error(`could not acquire spend ledger lock ${lockPath}: ${error.message}`);
      }
      if (!tryBreakStaleLock(lockPath)) sleepSyncMs(LOCK_WAIT_STEP_MS);
    }
  }
}

function emptySpendLedger() {
  return {schema: SPEND_LEDGER_SCHEMA, plans: {}, allocations: {}, approvals: {}, prefixes: {},
    reservations: {}};
}

function readCampaignSpendLedger(ledgerPath) {
  if (!nonEmptyString(ledgerPath) || !fs.existsSync(ledgerPath)) return emptySpendLedger();
  const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  if (!parsed || parsed.schema !== SPEND_LEDGER_SCHEMA) {
    throw new Error(`corrupt or unknown spend ledger schema in ${ledgerPath}`);
  }
  parsed.plans = parsed.plans ?? {};
  parsed.allocations = parsed.allocations ?? {};
  parsed.approvals = parsed.approvals ?? {};
  parsed.prefixes = parsed.prefixes ?? {};
  parsed.reservations = parsed.reservations ?? {};
  return parsed;
}

function writeSpendLedgerAtomic(ledgerPath, ledger) {
  const tmpPath = path.join(path.dirname(ledgerPath),
    `.spend-ledger.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, ledgerPath);
}

function withSpendLedgerLock(ledgerPath, fn) {
  fs.mkdirSync(path.dirname(ledgerPath), {recursive: true});
  const lockPath = `${ledgerPath}.lock`;
  acquireExclusiveLock(lockPath);
  try {
    const ledger = readCampaignSpendLedger(ledgerPath);
    const result = fn(ledger);
    if (result?.persist) writeSpendLedgerAtomic(ledgerPath, ledger);
    return result?.value;
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Lock file already removed.
    }
  }
}

function checkLedgerBucket(scopeLabel, entry, approval, recomputedPlan) {
  const {planDigest, manifestDigest} = recomputedPlan;
  if (!entry) return null;
  if (entry.activeReservationIds.length > 0) {
    return refuseSpend(SEVEN_NODE_BUDGET_REFUSAL.CONCURRENT_OR_DUPLICATE_RESERVATION,
      `${scopeLabel} already has active un-reconciled reservation ` +
        `(${entry.activeReservationIds.join(', ')})`, planDigest, manifestDigest);
  }
  if (entry.attemptsUsed + 1 > approval.approvedMaxAttempts) {
    return refuseSpend(SEVEN_NODE_BUDGET_REFUSAL.APPROVAL_ATTEMPTS_EXHAUSTED,
      `${scopeLabel} attempts exhausted (${entry.attemptsUsed}/${approval.approvedMaxAttempts})`,
      planDigest, manifestDigest);
  }
  const nextVmHours = roundVmHours(
    entry.reservedVmHours + recomputedPlan.vmHourAccounting.singleAttemptClusterVmHours,
  );
  if (nextVmHours > approval.approvedMaxVmHours) {
    return refuseSpend(SEVEN_NODE_BUDGET_REFUSAL.APPROVAL_VM_HOURS_EXHAUSTED,
      `${scopeLabel} aggregate VM-hours (${nextVmHours}) exceed cap ${approval.approvedMaxVmHours}`,
      planDigest, manifestDigest);
  }
  const attemptUsd = recomputedPlan.costEstimate.singleAttemptConservativeUpperBoundUsd;
  const nextUsd = roundUsd(entry.reservedConservativeUsd + attemptUsd);
  if (nextUsd > approval.approvedMaxUsd) {
    return refuseSpend(SEVEN_NODE_BUDGET_REFUSAL.APPROVAL_USD_EXHAUSTED,
      `${scopeLabel} aggregate USD (${nextUsd}) exceed cap ${approval.approvedMaxUsd}`,
      planDigest, manifestDigest);
  }
  return null;
}

function checkLedgerCapacityAndPrefix(ledger, {approvalKey, approval, recomputedPlan}) {
  const {planDigest, manifestDigest, campaignAllocationId: allocationId} = recomputedPlan;
  const clusterPrefix = recomputedPlan.topology.clusterPrefix;
  const prefixEntry = ledger.prefixes[clusterPrefix];
  if (prefixEntry && (prefixEntry.active === true ||
      prefixEntry.campaignAllocationId !== allocationId)) {
    return refuseSpend(SEVEN_NODE_BUDGET_REFUSAL.CLUSTER_PREFIX_IN_USE,
      `Cluster prefix ${clusterPrefix} is active or owned by ${prefixEntry.campaignAllocationId}`,
      planDigest, manifestDigest);
  }
  const scopes = [
    [`Plan ${planDigest}`, ledger.plans[planDigest]],
    [`Allocation ${allocationId}`, ledger.allocations[allocationId]],
    [`Approval ${approvalKey}`, ledger.approvals[approvalKey]],
  ];
  for (const [label, bucket] of scopes) {
    const refusal = checkLedgerBucket(label, bucket, approval, recomputedPlan);
    if (refusal) return refusal;
  }
  return null;
}

function debitLedgerBucket(map, key, {recomputedPlan, approval, reservationId, vmHours, usd}) {
  const entry = map[key] ?? {
    key, planDigest: recomputedPlan.planDigest, manifestDigest: recomputedPlan.manifestDigest,
    approvedMaxAttempts: approval.approvedMaxAttempts,
    approvedMaxVmHours: approval.approvedMaxVmHours, approvedMaxUsd: approval.approvedMaxUsd,
    attemptsUsed: 0, activeReservationIds: [], reservedVmHours: 0, reservedConservativeUsd: 0,
  };
  entry.attemptsUsed += 1;
  entry.reservedVmHours = roundVmHours(entry.reservedVmHours + vmHours);
  entry.reservedConservativeUsd = roundUsd(entry.reservedConservativeUsd + usd);
  entry.activeReservationIds.push(reservationId);
  map[key] = entry;
  return entry;
}

function releaseLedgerBucket(map, key, reservationId) {
  const entry = map?.[key];
  if (!entry) return;
  entry.activeReservationIds = arrayFilter(
    entry.activeReservationIds, (id) => id !== reservationId,
  );
}

function reserveCampaignSpendAllocation({
  ledgerPath, manifest, plan, approval, quota,
  runtimeContext = {}, invocationId = null, nowMs = Date.now(),
}) {
  if (!nonEmptyString(ledgerPath)) {
    return refuseSpend(SEVEN_NODE_BUDGET_REFUSAL.LEDGER_PATH_REQUIRED,
      'An explicit spend reservation ledger path is required before any GCP resource creation',
      typeof plan?.planDigest === 'string' ? plan.planDigest : null);
  }
  const decision = evaluateCampaignSpendAdmission({
    manifest, plan, approval, quota, runtimeContext, nowMs,
  });
  if (!decision.admitted) return decision;
  const recomputedPlan = decision.recomputedPlan;
  const approvalKey = nonEmptyString(approval.approvalId) ?
    stringTrim(approval.approvalId) : recomputedPlan.planDigest;
  return withSpendLedgerLock(ledgerPath, (ledger) => {
    const refusal = checkLedgerCapacityAndPrefix(ledger, {approvalKey, approval, recomputedPlan});
    if (refusal) return {persist: false, value: refusal};
    const priorAttempts = mathMax(
      ledger.plans[recomputedPlan.planDigest]?.attemptsUsed ?? 0,
      ledger.allocations[recomputedPlan.campaignAllocationId]?.attemptsUsed ?? 0,
      ledger.approvals[approvalKey]?.attemptsUsed ?? 0,
    );
    const attemptNumber = priorAttempts + 1;
    const reservationId = invocationId ??
      `${recomputedPlan.campaignAllocationId}#a${attemptNumber}-${randomBytes(4).toString('hex')}`;
    const vmHours = recomputedPlan.vmHourAccounting.singleAttemptClusterVmHours;
    const usd = recomputedPlan.costEstimate.singleAttemptConservativeUpperBoundUsd;
    const debit = {recomputedPlan, approval, reservationId, vmHours, usd};
    const planEntry = debitLedgerBucket(ledger.plans, recomputedPlan.planDigest, debit);
    debitLedgerBucket(ledger.allocations, recomputedPlan.campaignAllocationId, debit);
    debitLedgerBucket(ledger.approvals, approvalKey, debit);
    const clusterPrefix = recomputedPlan.topology.clusterPrefix;
    const nowIso = new Date(nowMs).toISOString();
    ledger.prefixes[clusterPrefix] = {
      clusterPrefix, campaignAllocationId: recomputedPlan.campaignAllocationId, approvalKey,
      planDigest: recomputedPlan.planDigest, active: true,
      lastReservationId: reservationId, updatedAt: nowIso,
    };
    const reservation = {
      reservationId, approvalKey, attemptNumber, campaignId: recomputedPlan.campaignId,
      campaignAllocationId: recomputedPlan.campaignAllocationId, clusterPrefix,
      project: runtimeContext.project ?? recomputedPlan.project, account: runtimeContext.account,
      zone: runtimeContext.zone ?? recomputedPlan.zone, planDigest: recomputedPlan.planDigest,
      manifestDigest: recomputedPlan.manifestDigest, reservedVmHours: vmHours,
      reservedConservativeUsd: usd, state: 'reserved', reservedAt: nowIso,
      reconciledAt: null, cleanupVerified: false, note: null,
    };
    ledger.reservations[reservationId] = reservation;
    return {
      persist: true,
      value: deepFreeze({
        ...decision, reservation,
        ledgerTotals: {
          attemptsUsed: planEntry.attemptsUsed,
          approvedMaxAttempts: approval.approvedMaxAttempts,
          reservedVmHours: planEntry.reservedVmHours,
          approvedMaxVmHours: approval.approvedMaxVmHours,
          reservedConservativeUsd: planEntry.reservedConservativeUsd,
          approvedMaxUsd: approval.approvedMaxUsd,
        },
      }),
    };
  });
}

function reconcileCampaignSpendAllocation({
  ledgerPath, reservationId = null, clusterPrefix = null, outcome = 'torn-down',
  actualElapsedSeconds = null, cleanupVerified = true, note = null, nowMs = Date.now(),
}) {
  if (!nonEmptyString(ledgerPath)) {
    throw new Error('reconcileCampaignSpendAllocation requires ledgerPath');
  }
  return withSpendLedgerLock(ledgerPath, (ledger) => {
    const resolvedId = reservationId ??
      (nonEmptyString(clusterPrefix) ? ledger.prefixes[clusterPrefix]?.lastReservationId : null);
    if (!resolvedId || !ledger.reservations[resolvedId]) {
      return {
        persist: false,
        value: objectFreeze({reconciled: false, reservationId: resolvedId ?? null}),
      };
    }
    const rec = ledger.reservations[resolvedId];
    rec.state = outcome;
    rec.reconciledAt = new Date(nowMs).toISOString();
    rec.cleanupVerified = cleanupVerified === true;
    rec.actualElapsedSeconds = numberIsFinite(actualElapsedSeconds) ? actualElapsedSeconds : null;
    rec.note = note;
    releaseLedgerBucket(ledger.plans, rec.planDigest, resolvedId);
    releaseLedgerBucket(ledger.allocations, rec.campaignAllocationId, resolvedId);
    releaseLedgerBucket(ledger.approvals, rec.approvalKey, resolvedId);
    const prefixEntry = ledger.prefixes[rec.clusterPrefix];
    if (prefixEntry && rec.cleanupVerified) {
      prefixEntry.active = false;
      prefixEntry.updatedAt = rec.reconciledAt;
    }
    return {persist: true, value: deepFreeze({reconciled: true, reservation: rec})};
  });
}

function verifyProjectScopedClusterCleanup({
  clusterPrefix = DEFAULT_CLUSTER_PREFIX,
  vmCount = SEVEN_NODE_DATA_VM_COUNT + DEDICATED_LOAD_GENERATOR_VM_COUNT,
  instancesBefore = [], instancesAfter = [], disksAfter = [],
  firewallRulesBefore = [], firewallRulesAfter = [],
}) {
  const campaignVmSet = new Set(
    arrayMap(Array.from({length: vmCount}, (_unused, idx) => idx + 1), (n) => `${clusterPrefix}-${n}`),
  );
  const campaignFirewallRule = `${clusterPrefix}-internal`;
  const isCampaignDisk = (diskName) => arrayReduce([...campaignVmSet],
    (acc, vmName) => acc || diskName === vmName || stringStartsWith(diskName, `${vmName}-`), false);
  const remainingVms = arrayFilter(instancesAfter, (name) => campaignVmSet.has(name));
  const remainingDisks = arrayFilter(disksAfter, isCampaignDisk);
  const remainingFirewallRules = arrayFilter(firewallRulesAfter, (n) => n === campaignFirewallRule);
  const unrelatedVmsBefore = arrayFilter(instancesBefore, (name) => !campaignVmSet.has(name));
  const unrelatedFwBefore = arrayFilter(firewallRulesBefore, (n) => n !== campaignFirewallRule);
  const unrelatedResourcesPreserved =
    arrayEvery(unrelatedVmsBefore, (name) => arrayIncludes(instancesAfter, name)) &&
    arrayEvery(unrelatedFwBefore, (name) => arrayIncludes(firewallRulesAfter, name));
  const remainingCampaignResources = [
    ...arrayMap(remainingVms, (name) => `vm:${name}`),
    ...arrayMap(remainingDisks, (name) => `disk:${name}`),
    ...arrayMap(remainingFirewallRules, (name) => `firewall:${name}`),
  ];
  return objectFreeze({
    complete: remainingCampaignResources.length === 0 && unrelatedResourcesPreserved,
    mayStillBeBilled: remainingCampaignResources.length > 0,
    unrelatedResourcesPreserved,
    remainingCampaignResources: objectFreeze(remainingCampaignResources),
  });
}

export {
  COMPARATIVE_SCENARIO_B_SEVEN_NODE_PILOT_PROFILE,
  DEFAULT_US_CENTRAL1_PRICE_TABLE,
  SEVEN_NODE_BUDGET_REFUSAL,
  VM_PROVISIONING_MODE,
  buildCampaignSpendPreflight,
  buildSevenNodeCampaignBudgetPreflight,
  canonicalJson,
  evaluateCampaignSpendAdmission,
  evaluateCampaignSpendAdmission as evaluateSevenNodeCampaignSpendAdmission,
  readCampaignSpendLedger,
  reconcileCampaignSpendAllocation,
  reserveCampaignSpendAllocation,
  verifyProjectScopedClusterCleanup,
};
