/**
 * Single authoritative owner for Scenario B seven-data-node RF=3 campaign
 * resource budgeting, dated regional pricing, VM-hour accounting, provider
 * lifetime consumption (`gcp-vm-lifetime.js`), fail-closed operator spend
 * admission, and project-scoped partial-creation / teardown verification.
 *
 * Consumes existing canonical owners (`scenario-b-configuration-registry.js`,
 * `gcp-vm-lifetime.js`, `docs/benchmarks/cloud/provision-gcp.sh`) without
 * creating a competing provisioner, scheduler, or cleanup daemon.
 */
import {createHash} from 'node:crypto';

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
const mathRound = Math.round;

const SEVEN_NODE_BUDGET_PREFLIGHT_SCHEMA =
  'lagrange-scenario-b-seven-node-budget-preflight/v1';

const SEVEN_NODE_CAMPAIGN_STAGE = objectFreeze({
  P1_LAGRANGE_PREFLIGHT: 'P1-lagrange-7node-preflight',
  P2_PAIRED_PILOT: 'P2-lagrange-vs-tidb-7node-paired-pilot',
});

const SEVEN_NODE_BUDGET_REFUSAL = objectFreeze({
  MISSING_OPERATOR_APPROVAL: 'refused_missing_operator_approval',
  PLAN_DIGEST_MISMATCH: 'refused_plan_digest_mismatch',
  APPROVAL_EXPIRED: 'refused_approval_expired',
  OVER_BUDGET_USD: 'refused_over_budget_usd',
  OVER_BUDGET_VM_HOURS: 'refused_over_budget_vm_hours',
  OVER_BUDGET_LIFETIME: 'refused_over_budget_lifetime',
  MISSING_PRICE_OR_QUOTA_INPUT: 'refused_missing_price_or_quota_input',
  AUTO_RETRY_SPENDING_FORBIDDEN: 'refused_auto_retry_spending_forbidden',
  MISSING_PROVIDER_EXPIRY: 'refused_missing_provider_expiry',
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
const VCPU_PER_VM = 4;
const MEMORY_GIB_PER_VM = 16;
const DATA_NODE_VM_COUNT = 7;
const DEDICATED_LOAD_GENERATOR_VM_COUNT = 1;
const TOTAL_CLUSTER_VM_COUNT = DATA_NODE_VM_COUNT + DEDICATED_LOAD_GENERATOR_VM_COUNT;
const REPLICATION_FACTOR = 3;
const BOOT_DISK_SIZE_GB = 50;
const PERSISTENT_DATA_DISK_SIZE_GB = 100;
const HOURS_PER_MONTH = 730;
const SECONDS_PER_HOUR = 3600;
const CENTS_MULTIPLIER = 100;
const CONTINGENCY_MULTIPLIER = 1.15;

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

const P1_PHASE_BREAKDOWN = objectFreeze({
  provisioningSeconds: 300,
  formationSeconds: 300,
  datasetLoadSeconds: 600,
  warmupSeconds: 300,
  measurementSeconds: 1200,
  drainSeconds: 300,
  teardownSeconds: 600,
  reservedRetryAllowanceSeconds: 0,
});

const P2_PHASE_BREAKDOWN = objectFreeze({
  provisioningSeconds: 600,
  formationSeconds: 600,
  datasetLoadSeconds: 1200,
  warmupSeconds: 600,
  measurementSeconds: 3000,
  drainSeconds: 600,
  teardownSeconds: 600,
  reservedRetryAllowanceSeconds: 0,
});

function roundUsd(amount) {
  return mathRound(amount * CENTS_MULTIPLIER) / CENTS_MULTIPLIER;
}

function canonicalJson(value) {
  if (arrayIsArray(value)) return `[${arrayMap(value, canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = objectKeys(value).sort();
    return `{${arrayMap(keys, (k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of objectKeys(value)) deepFreeze(value[key]);
    objectFreeze(value);
  }
  return value;
}

function sumPhaseSeconds(phaseBreakdown) {
  return (
    phaseBreakdown.provisioningSeconds +
    phaseBreakdown.formationSeconds +
    phaseBreakdown.datasetLoadSeconds +
    phaseBreakdown.warmupSeconds +
    phaseBreakdown.measurementSeconds +
    phaseBreakdown.drainSeconds +
    phaseBreakdown.teardownSeconds +
    phaseBreakdown.reservedRetryAllowanceSeconds
  );
}

function buildArmTopologySummary(targetId) {
  const cfg = getScenarioBConfiguration(targetId);
  const nativeView = cfg.resourceAccounting.views[COMPARISON_VIEW.ARCHITECTURE_NATIVE];
  const matchedView = cfg.resourceAccounting.views[COMPARISON_VIEW.MATCHED_TOTAL_BUDGET];
  const isLagrange7 = targetId === SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3;
  const matchedProductVms = isLagrange7 ? DATA_NODE_VM_COUNT : DATA_NODE_VM_COUNT;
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
    productVmCount: isLagrange7 ? DATA_NODE_VM_COUNT : nativeView.totalProductContainers,
    architectureNativeProductVmCount: nativeView.totalProductContainers,
    matchedBudgetProductVmCount: matchedProductVms,
    dedicatedLoadGeneratorVmCount: DEDICATED_LOAD_GENERATOR_VM_COUNT,
    totalClusterVmCount: TOTAL_CLUSTER_VM_COUNT,
    allocatedVcpuProduct: matchedProductVms * VCPU_PER_VM,
    allocatedMemoryGibProduct: matchedProductVms * MEMORY_GIB_PER_VM,
    allocatedVcpuWholeCluster: TOTAL_CLUSTER_VM_COUNT * VCPU_PER_VM,
    allocatedMemoryGibWholeCluster: TOTAL_CLUSTER_VM_COUNT * MEMORY_GIB_PER_VM,
    accountingViews: objectFreeze({
      [COMPARISON_VIEW.ARCHITECTURE_NATIVE]: nativeView,
      [COMPARISON_VIEW.MATCHED_TOTAL_BUDGET]: objectFreeze({
        ...matchedView,
        matchedVmCount: matchedProductVms,
        totalVcpu: matchedProductVms * VCPU_PER_VM,
        totalMemoryGb: matchedProductVms * MEMORY_GIB_PER_VM,
        totalDiskCapacityGb: matchedProductVms * PERSISTENT_DATA_DISK_SIZE_GB,
      }),
    }),
  });
}

function resolveStageDefaults(stageId, targetsOption) {
  const isP1 = stageId === SEVEN_NODE_CAMPAIGN_STAGE.P1_LAGRANGE_PREFLIGHT ||
    (arrayIsArray(targetsOption) && targetsOption.length === 1 &&
      targetsOption[0] === SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3 &&
      stageId !== SEVEN_NODE_CAMPAIGN_STAGE.P2_PAIRED_PILOT);
  if (isP1) {
    return {
      resolvedStageId: SEVEN_NODE_CAMPAIGN_STAGE.P1_LAGRANGE_PREFLIGHT,
      targets: [SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3],
      pairedRepetitions: 1,
      phaseBreakdown: P1_PHASE_BREAKDOWN,
      proposedEnvelopeMaxUsd: 5.0,
    };
  }
  return {
    resolvedStageId: SEVEN_NODE_CAMPAIGN_STAGE.P2_PAIRED_PILOT,
    targets: arrayIsArray(targetsOption) && targetsOption.length > 0 ?
      [...targetsOption] :
      [SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3, SCENARIO_B_TARGET_ID.TIDB_TIKV],
    pairedRepetitions: 3,
    phaseBreakdown: P2_PHASE_BREAKDOWN,
    proposedEnvelopeMaxUsd: 25.0,
  };
}

/**
 * Builds the frozen whole-topology price, VM-hour, provider-lifetime and
 * cleanup preflight plan for a 7-node Scenario B campaign.
 * @param {Object} [options]
 * @return {Object}
 */
function buildSevenNodeCampaignBudgetPreflight(options = {}) {
  const {
    campaignId = 'scenario-b-7node-preflight',
    stageId,
    targets: rawTargets,
    executionTarget = 'gcp',
    clusterPrefix = DEFAULT_CLUSTER_PREFIX,
    priceTable = DEFAULT_FINLAND_PRICE_TABLE,
  } = options;
  const {
    resolvedStageId,
    targets,
    pairedRepetitions,
    phaseBreakdown,
    proposedEnvelopeMaxUsd,
  } = resolveStageDefaults(stageId, rawTargets);

  const armCount = targets.length;
  const totalArmRuns = pairedRepetitions * armCount;
  const perArmElapsedSeconds = sumPhaseSeconds(phaseBreakdown);
  const perArmElapsedHours = perArmElapsedSeconds / SECONDS_PER_HOUR;
  const perArmVmHours = TOTAL_CLUSTER_VM_COUNT * perArmElapsedHours;
  const totalClusterVmHours = totalArmRuns * perArmVmHours;
  const vmMaxRunDurationSeconds = options.vmMaxRunDurationSeconds ?? perArmElapsedSeconds;

  const gcloudArgs = gcpVmLifetimeGcloudArgs(
    vmMaxRunDurationSeconds,
    'VM_MAX_RUN_DURATION_SECONDS',
  );
  const pulumiInstanceArgs = gcpVmLifetimeInstanceArgs(
    vmMaxRunDurationSeconds,
    'maxRunDurationSeconds',
  );

  const perArmExpectedComputeUsd = roundUsd(perArmVmHours * priceTable.computeUsdPerVmHour);
  const expectedComputeUsd = roundUsd(totalClusterVmHours * priceTable.computeUsdPerVmHour);

  const totalBootDiskGb = TOTAL_CLUSTER_VM_COUNT * BOOT_DISK_SIZE_GB;
  const totalDataDiskGb = DATA_NODE_VM_COUNT * PERSISTENT_DATA_DISK_SIZE_GB;
  const totalSsdGb = totalBootDiskGb + totalDataDiskGb;
  const totalElapsedCampaignHours = totalArmRuns * perArmElapsedHours;
  const proratedDiskUsd = roundUsd(
    totalSsdGb * (totalElapsedCampaignHours / HOURS_PER_MONTH) * priceTable.pdSsdUsdPerGbMonth,
  );
  const networkEgressUpperBoundUsd = roundUsd(
    totalArmRuns * priceTable.networkEgressUpperBoundGbPerArm * priceTable.networkEgressUsdPerGb,
  );
  const extraRoleAndIopsOverheadUsd = roundUsd(
    totalArmRuns * priceTable.iopsAndSnapshotOverheadAllowanceUsdPerArm,
  );
  const diskAndNetworkUpperBoundUsd = roundUsd(
    proratedDiskUsd + networkEgressUpperBoundUsd + extraRoleAndIopsOverheadUsd,
  );
  const expectedTotalUsd = roundUsd(expectedComputeUsd + proratedDiskUsd);
  const conservativeUpperBoundTotalUsd = roundUsd(
    (expectedComputeUsd + diskAndNetworkUpperBoundUsd) * CONTINGENCY_MULTIPLIER,
  );

  const arms = Object.fromEntries(
    arrayMap(targets, (targetId) => [targetId, buildArmTopologySummary(targetId)]),
  );
  const vmNames = arrayMap(
    [1, 2, 3, 4, 5, 6, 7, 8],
    (index) => `${clusterPrefix}-${index}`,
  );

  const body = {
    schema: SEVEN_NODE_BUDGET_PREFLIGHT_SCHEMA,
    campaignId,
    stageId: resolvedStageId,
    executionTarget,
    authorizationStatus: 'planning-only-requires-explicit-operator-approval',
    region: priceTable.region,
    zone: priceTable.zone,
    machineType: priceTable.machineType,
    targets,
    priceTable,
    topology: {
      clusterPrefix,
      totalClusterVmCount: TOTAL_CLUSTER_VM_COUNT,
      dataNodeVmCount: DATA_NODE_VM_COUNT,
      dedicatedLoadGeneratorVmCount: DEDICATED_LOAD_GENERATOR_VM_COUNT,
      replicationFactor: REPLICATION_FACTOR,
      vmNames,
      arms,
    },
    phaseBreakdown,
    retryPolicy: {
      automaticBillableRetries: 0,
      autoRetrySpendingPermitted: false,
      nightlyCloudPermitted: false,
    },
    vmHourAccounting: {
      pairedRepetitions,
      armCount,
      totalArmRuns,
      perArmElapsedSeconds,
      perArmVmHours,
      totalClusterVmHours,
    },
    costEstimate: {
      currency: priceTable.currency,
      perArmExpectedComputeUsd,
      expectedComputeUsd,
      proratedDiskUsd,
      networkEgressUpperBoundUsd,
      extraRoleAndIopsOverheadUsd,
      diskAndNetworkUpperBoundUsd,
      expectedTotalUsd,
      conservativeUpperBoundTotalUsd,
      proposedEnvelopeMaxUsd,
      note:
        'Planning price model and whole-topology conservative upper bound; not billing evidence.',
    },
    quotaRequirements: {
      requiredVmCount: TOTAL_CLUSTER_VM_COUNT,
      requiredVcpus: TOTAL_CLUSTER_VM_COUNT * VCPU_PER_VM,
      requiredMemoryGib: TOTAL_CLUSTER_VM_COUNT * MEMORY_GIB_PER_VM,
      requiredSsdGb: totalSsdGb,
    },
    providerLifetimeContract: {
      ownerQuestId: 'gcp-bounded-vm-lifetime',
      ownerModule: 'test/distributed/harness/gcp-vm-lifetime.js',
      vmMaxRunDurationSeconds,
      gcloudArgs,
      pulumiInstanceArgs,
      requireEffectiveTerminationReadback: true,
      requireBootDiskAutoDeleteReadback: true,
    },
    teardownPlan: {
      entrypoint: 'docs/benchmarks/cloud/provision-gcp.sh --teardown',
      env: {
        CLUSTER_VM_COUNT: String(TOTAL_CLUSTER_VM_COUNT),
        CLUSTER_PREFIX: clusterPrefix,
      },
      expectedDeletedVms: vmNames,
      expectedDeletedFirewallRule: `${clusterPrefix}-internal`,
      projectScopedPrefixOnly: true,
      unrelatedDeletionForbidden: true,
    },
  };
  const planDigest = `sha256:${createHash('sha256').update(canonicalJson(body)).digest('hex')}`;
  return deepFreeze({...body, planDigest});
}

function isPositiveFiniteRate(value) {
  return numberIsFinite(value) && value > 0;
}

function hasValidPriceTable(price) {
  if (!price || typeof price !== 'object') return false;
  if (typeof price.currency !== 'string' || stringTrim(price.currency) === '') return false;
  return isPositiveFiniteRate(price.computeUsdPerVmHour) &&
    isPositiveFiniteRate(price.pdSsdUsdPerGbMonth);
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

function hasValidPriceAndQuota(plan, quota) {
  return hasValidPriceTable(plan?.priceTable) &&
    hasSufficientQuota(quota, plan?.quotaRequirements);
}

function refuseSpend(refusalCode, reason, planDigest = null) {
  return objectFreeze({
    admitted: false,
    refusalCode,
    reason,
    planDigest,
  });
}

function checkProviderExpiryAdmission(lifetimeSeconds, planDigest) {
  try {
    gcpVmLifetimeGcloudArgs(lifetimeSeconds, 'VM_MAX_RUN_DURATION_SECONDS');
    return null;
  } catch (error) {
    return refuseSpend(
      SEVEN_NODE_BUDGET_REFUSAL.MISSING_PROVIDER_EXPIRY,
      error.message,
      planDigest,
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
  if (!approval || typeof approval !== 'object' || approval.approved !== true) return false;
  return typeof approval.approvedBy === 'string' && stringTrim(approval.approvedBy) !== '';
}

function isApprovalTimestampActive(approval, nowMs) {
  const expiresAtMs = typeof approval?.expiresAt === 'string' ? dateParse(approval.expiresAt) : NaN;
  return numberIsFinite(expiresAtMs) && nowMs < expiresAtMs;
}

function checkOperatorApprovalIdentity(approval, planDigest, nowMs) {
  if (!isApprovedByNamedOperator(approval)) {
    return refuseSpend(
      SEVEN_NODE_BUDGET_REFUSAL.MISSING_OPERATOR_APPROVAL,
      'Explicit operator spend approval is required before any GCP resource creation',
      planDigest,
    );
  }
  if (approval.approvedPlanDigest !== planDigest) {
    return refuseSpend(
      SEVEN_NODE_BUDGET_REFUSAL.PLAN_DIGEST_MISMATCH,
      `Approved plan digest ${approval.approvedPlanDigest} does not match frozen plan ${planDigest}`,
      planDigest,
    );
  }
  if (!isApprovalTimestampActive(approval, nowMs)) {
    return refuseSpend(
      SEVEN_NODE_BUDGET_REFUSAL.APPROVAL_EXPIRED,
      'Operator spend approval has expired or is missing a valid expiresAt timestamp',
      planDigest,
    );
  }
  return null;
}

function isExceedingFiniteLimit(actual, limit) {
  return !numberIsFinite(limit) || actual > limit;
}

function checkApprovedBudgetCaps(plan, approval, lifetimeSeconds, planDigest) {
  const upperUsd = plan.costEstimate.conservativeUpperBoundTotalUsd;
  if (isExceedingFiniteLimit(upperUsd, approval.approvedMaxUsd)) {
    return refuseSpend(
      SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_USD,
      `Conservative upper-bound cost USD ${upperUsd} exceeds approved envelope USD ${approval.approvedMaxUsd}`,
      planDigest,
    );
  }
  const totalVmHours = plan.vmHourAccounting.totalClusterVmHours;
  if (isExceedingFiniteLimit(totalVmHours, approval.approvedMaxVmHours)) {
    return refuseSpend(
      SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_VM_HOURS,
      `Planned ${totalVmHours} VM-hours exceed approved ${approval.approvedMaxVmHours} VM-hours`,
      planDigest,
    );
  }
  if (!meetsSingleQuota(approval.approvedMaxLifetimeSeconds, lifetimeSeconds)) {
    return refuseSpend(
      SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_LIFETIME,
      `VM maxRunDurationSeconds (${lifetimeSeconds}) exceeds approved lifetime ` +
        `(${approval.approvedMaxLifetimeSeconds})`,
      planDigest,
    );
  }
  return null;
}

/**
 * Fail-closed admission guard checked before any GCP VM creation or billable
 * cloud campaign step can proceed.
 * @param {{plan: Object, approval: Object|null, quota: Object|null, nowMs?: number}} input
 * @return {{admitted: boolean, refusalCode: string|null, reason: string, planDigest: string|null}}
 */
function evaluateSevenNodeCampaignSpendAdmission({plan, approval, quota, nowMs = Date.now()}) {
  const planDigest = typeof plan?.planDigest === 'string' ? plan.planDigest : null;
  if (!hasValidPriceAndQuota(plan, quota)) {
    return refuseSpend(
      SEVEN_NODE_BUDGET_REFUSAL.MISSING_PRICE_OR_QUOTA_INPUT,
      'Dated regional price table, currency, or required regional CPU/VM/SSD quota is missing ' +
        'or insufficient for the 8-VM topology',
      planDigest,
    );
  }
  const lifetimeSeconds = plan?.providerLifetimeContract?.vmMaxRunDurationSeconds;
  const expiryRefusal = checkProviderExpiryAdmission(lifetimeSeconds, planDigest);
  if (expiryRefusal) return expiryRefusal;
  if (hasAutomaticBillableRetryRequest(plan, approval)) {
    return refuseSpend(
      SEVEN_NODE_BUDGET_REFUSAL.AUTO_RETRY_SPENDING_FORBIDDEN,
      'Automatic billable retries are forbidden; every failed cloud attempt must stop and tear down',
      planDigest,
    );
  }
  const identityRefusal = checkOperatorApprovalIdentity(approval, planDigest, nowMs);
  if (identityRefusal) return identityRefusal;
  const budgetRefusal = checkApprovedBudgetCaps(plan, approval, lifetimeSeconds, planDigest);
  if (budgetRefusal) return budgetRefusal;
  return objectFreeze({
    admitted: true,
    refusalCode: null,
    reason: 'admitted',
    planDigest,
  });
}

/**
 * Verifies project-scoped closure of all campaign VMs, boot/persistent disks,
 * and the internal firewall rule after full or partial creation while confirming
 * that unrelated project resources were preserved.
 * @param {Object} input
 * @return {Object}
 */
function verifyProjectScopedClusterCleanup({
  clusterPrefix = DEFAULT_CLUSTER_PREFIX,
  vmCount = TOTAL_CLUSTER_VM_COUNT,
  instancesBefore = [],
  instancesAfter = [],
  disksAfter = [],
  firewallRulesBefore = [],
  firewallRulesAfter = [],
}) {
  const campaignVmSet = new Set(
    arrayMap(Array.from({length: vmCount}, (_unused, idx) => idx + 1), (n) => `${clusterPrefix}-${n}`),
  );
  const campaignFirewallRule = `${clusterPrefix}-internal`;
  const isCampaignDisk = (diskName) =>
    arrayReduce(
      [...campaignVmSet],
      (acc, vmName) => acc || diskName === vmName || stringStartsWith(diskName, `${vmName}-`),
      false,
    );

  const remainingVms = arrayFilter(instancesAfter, (name) => campaignVmSet.has(name));
  const remainingDisks = arrayFilter(disksAfter, isCampaignDisk);
  const remainingFirewallRules = arrayFilter(
    firewallRulesAfter,
    (name) => name === campaignFirewallRule,
  );

  const unrelatedVmsBefore = arrayFilter(instancesBefore, (name) => !campaignVmSet.has(name));
  const unrelatedFwBefore = arrayFilter(
    firewallRulesBefore,
    (name) => name !== campaignFirewallRule,
  );
  const unrelatedResourcesPreserved =
    arrayEvery(unrelatedVmsBefore, (name) => arrayIncludes(instancesAfter, name)) &&
    arrayEvery(unrelatedFwBefore, (name) => arrayIncludes(firewallRulesAfter, name));

  const remainingCampaignResources = [
    ...arrayMap(remainingVms, (name) => `vm:${name}`),
    ...arrayMap(remainingDisks, (name) => `disk:${name}`),
    ...arrayMap(remainingFirewallRules, (name) => `firewall:${name}`),
  ];
  const complete = remainingCampaignResources.length === 0 && unrelatedResourcesPreserved;
  return objectFreeze({
    complete,
    mayStillBeBilled: remainingCampaignResources.length > 0,
    unrelatedResourcesPreserved,
    remainingCampaignResources: objectFreeze(remainingCampaignResources),
  });
}

export {
  COMPARATIVE_SCENARIO_B_SEVEN_NODE_PILOT_PROFILE,
  DEFAULT_FINLAND_PRICE_TABLE,
  SEVEN_NODE_BUDGET_PREFLIGHT_SCHEMA,
  SEVEN_NODE_BUDGET_REFUSAL,
  SEVEN_NODE_CAMPAIGN_STAGE,
  buildSevenNodeCampaignBudgetPreflight,
  evaluateSevenNodeCampaignSpendAdmission,
  verifyProjectScopedClusterCleanup,
};
