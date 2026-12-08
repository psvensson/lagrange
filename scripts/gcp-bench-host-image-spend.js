// Canonical cost estimation and spend-ledger custody adapter for
// scripts/build-gcp-bench-host-image.js. Consumes the single canonical ledger
// custody owner (`test/distributed/harness/gcp-spend-ledger-custody.js`) and
// refusal vocabulary (`test/distributed/harness/scenario-b-seven-node-budget-preflight.js`).
import {createHash} from 'node:crypto';
import fs from 'node:fs';

import {
  commitCampaignSpendReservation,
  reconcileCampaignSpendAllocation,
  recordCampaignSpendResources,
} from '../test/distributed/harness/gcp-spend-ledger-custody.js';
import {
  SEVEN_NODE_BUDGET_REFUSAL,
  canonicalJson,
} from '../test/distributed/harness/scenario-b-seven-node-budget-preflight.js';
import {C, ERRORS, GCLOUD, IMAGE_FAMILY, PRICING} from './gcp-bench-host-image-constants.js';

const roundScaled = (value, scale) => Math.round(value * scale) / scale;
const ceilUsdCents = (amount) =>
  Math.max(C.minUsdCent, Math.ceil(amount * C.centsScale) / C.centsScale);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const sha256Canonical = (value) =>
  `${C.sha256Prefix}${createHash(C.hashAlg).update(canonicalJson(value)).digest(C.hashEnc)}`;

function requireRate(table, key, kind) {
  if (!Object.hasOwn(table, key)) {
    throw new Error(`No published europe-north1 rate configured for ${kind} ${key}`);
  }
  return table[key];
}

function estimateTemporaryVmCost(spec) {
  const {machineType, bootDiskSizeGb, bootDiskType, maxRunDurationSeconds} = spec;
  const computeUsdPerVmHour = requireRate(
    PRICING.computeUsdPerVmHour, machineType, GCLOUD.machineTypeFlag,
  );
  const diskUsdPerGbMonth = requireRate(
    PRICING.diskUsdPerGbMonth, bootDiskType, GCLOUD.bootDiskTypeEq,
  );
  const hours = maxRunDurationSeconds / C.secondsPerHour;
  const computeUsd = roundScaled(hours * computeUsdPerVmHour, C.usdScale);
  const bootDiskUsd = roundScaled(
    ((bootDiskSizeGb * diskUsdPerGbMonth) / C.hoursPerMonth) * hours, C.usdScale,
  );
  return {
    machineType, bootDiskSizeGb, bootDiskType, maxRunDurationSeconds,
    vmHoursUpperBound: roundScaled(hours, C.hoursScale), computeUsdPerVmHour, diskUsdPerGbMonth,
    computeUsd, bootDiskUsd, subtotalUsd: roundScaled(computeUsd + bootDiskUsd, C.usdScale),
  };
}

function incidentalSubtotalUsd() {
  return roundScaled(
    PRICING.incidentalEgressGb * PRICING.incidentalEgressUsdPerGb +
      PRICING.incidentalOverheadAllowanceUsd,
    C.usdScale,
  );
}

export function buildCostEstimate(cfg) {
  const temporaryBuilderVmAndBootDisk = estimateTemporaryVmCost({
    machineType: cfg.machineType, bootDiskSizeGb: cfg.bootDiskSizeGb,
    bootDiskType: cfg.bootDiskType, maxRunDurationSeconds: cfg.builderMaxRunSeconds,
  });
  const temporaryValidationVmAndBootDisk = estimateTemporaryVmCost({
    machineType: cfg.validatorMachineType, bootDiskSizeGb: cfg.bootDiskSizeGb,
    bootDiskType: cfg.bootDiskType, maxRunDurationSeconds: cfg.validatorMaxRunSeconds,
  });
  const retainedMonthlyUsd = roundScaled(
    PRICING.estimatedCompressedImageSizeGb * PRICING.imageStorageUsdPerGbMonthEu, C.usdScale,
  );
  const incidentalUsd = incidentalSubtotalUsd();
  return {
    currency: PRICING.currency, priceSource: PRICING.priceSource,
    priceTableDate: PRICING.priceTableDate,
    temporaryBuilderVmAndBootDisk, temporaryValidationVmAndBootDisk,
    retainedCustomImageMonthlyStorage: {
      storageLocation: cfg.storageLocation,
      storageUsdPerGbMonth: PRICING.imageStorageUsdPerGbMonthEu,
      estimatedCompressedImageSizeGb: PRICING.estimatedCompressedImageSizeGb,
      monthlyUsd: retainedMonthlyUsd,
    },
    incidentalTransferAndOverheadAllowance: {
      estimatedEgressGb: PRICING.incidentalEgressGb,
      egressUsdPerGb: PRICING.incidentalEgressUsdPerGb,
      overheadAllowanceUsd: PRICING.incidentalOverheadAllowanceUsd,
      subtotalUsd: incidentalUsd,
    },
    oneTimeBuildAndValidateUpperBoundUsd: roundScaled(
      temporaryBuilderVmAndBootDisk.subtotalUsd + temporaryValidationVmAndBootDisk.subtotalUsd +
        incidentalUsd, C.usdScale,
    ),
    retainedMonthlyStorageUsd: retainedMonthlyUsd,
  };
}

export function buildImageOperationSpendPlan(spec) {
  const {operation, project, zone, imageName} = spec;
  const vmCost = estimateTemporaryVmCost(spec);
  const extraUsd = operation === C.spendOpBuild ? incidentalSubtotalUsd() : 0;
  const campaignId = `${C.spendCampaignPrefix}:${imageName}`;
  const campaignAllocationId = `${campaignId}:${operation}`;
  const clusterPrefix = `${imageName}-${operation}`;
  const manifestBody = operation === C.spendOpBuild ? {
    schema: C.spendPlanSchema, operation, project, zone, imageName, imageFamily: IMAGE_FAMILY,
    recipeSha256: spec.recipe.sha256, recipeCommit: spec.recipe.commit,
    sourceImage: spec.sourceImage ?? null, sourceImageFamily: spec.sourceImageFamily,
    sourceImageProject: spec.sourceImageProject, storageLocation: spec.storageLocation,
  } : {
    schema: C.spendPlanSchema, operation, project, zone, imageName, imageFamily: IMAGE_FAMILY,
  };
  const manifestDigest = sha256Canonical(manifestBody);
  const planBody = {
    schema: C.spendPlanSchema, operation, campaignId, campaignAllocationId, manifestDigest,
    project, zone, imageName, machineType: spec.machineType,
    bootDiskSizeGb: spec.bootDiskSizeGb, bootDiskType: spec.bootDiskType,
    maxRunDurationSeconds: spec.maxRunDurationSeconds, clusterPrefix,
    singleAttemptClusterVmHours: vmCost.vmHoursUpperBound,
    singleAttemptConservativeUpperBoundUsd: ceilUsdCents(vmCost.subtotalUsd + extraUsd),
  };
  return {...planBody, planDigest: sha256Canonical(planBody)};
}

function failSpend(code, message) {
  throw new Error(`${code}: ${message}`);
}

function readApprovalJson(approvalPath) {
  if (!isNonEmptyString(approvalPath)) {
    failSpend(SEVEN_NODE_BUDGET_REFUSAL.MISSING_OPERATOR_APPROVAL, ERRORS.spendApprovalRequired);
  }
  const trimmed = approvalPath.trim();
  if (!fs.existsSync(trimmed)) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.MISSING_OPERATOR_APPROVAL,
      `Spend approval file does not exist: ${trimmed}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(trimmed, C.encoding));
  } catch (error) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.MISSING_OPERATOR_APPROVAL,
      `Spend approval JSON invalid (${trimmed}): ${error.message}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.MISSING_OPERATOR_APPROVAL,
      `Spend approval JSON must be an object (${trimmed})`,
    );
  }
  return parsed;
}

function verifyApprovalIdentity(approval, spendPlan, nowMs) {
  if (approval.approved !== true || !isNonEmptyString(approval.approvedBy)) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.MISSING_OPERATOR_APPROVAL,
      ERRORS.spendExplicitApprovalRequired,
    );
  }
  if (approval.allowAutomaticBillableRetries === true) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.AUTO_RETRY_SPENDING_FORBIDDEN,
      ERRORS.spendAutoRetryForbidden,
    );
  }
  if (approval.approvedPlanDigest !== spendPlan.planDigest) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.PLAN_DIGEST_MISMATCH,
      `Approved plan digest ${approval.approvedPlanDigest} != ${spendPlan.planDigest}`,
    );
  }
  if (approval.manifestDigest !== spendPlan.manifestDigest) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.MANIFEST_DIGEST_MISMATCH,
      `Approved manifestDigest ${approval.manifestDigest} != ${spendPlan.manifestDigest}`,
    );
  }
  const expiresAtMs = typeof approval.expiresAt === 'string' ? Date.parse(approval.expiresAt) : NaN;
  if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.APPROVAL_EXPIRED,
      ERRORS.spendApprovalExpired,
    );
  }
}

function verifyApprovalScope(approval, spendPlan) {
  if (approval.project !== spendPlan.project) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.PROJECT_MISMATCH,
      `Approval project (${approval.project}) != active project (${spendPlan.project})`,
    );
  }
  if (approval.zone !== spendPlan.zone) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.ZONE_MISMATCH,
      `Approval zone (${approval.zone}) != active zone (${spendPlan.zone})`,
    );
  }
  const badAlloc = approval.campaignAllocationId !== spendPlan.campaignAllocationId ||
    (approval.clusterPrefix !== undefined && approval.clusterPrefix !== spendPlan.clusterPrefix);
  if (badAlloc) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.ALLOCATION_IDENTITY_MISMATCH,
      `Approval allocation (${approval.campaignAllocationId}) != (${spendPlan.campaignAllocationId})`,
    );
  }
}

function verifyApprovalCaps(approval, spendPlan) {
  if (!Number.isSafeInteger(approval.approvedMaxAttempts) || approval.approvedMaxAttempts < 1) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_ATTEMPTS,
      `Approval approvedMaxAttempts (${approval.approvedMaxAttempts}) must be >= 1`,
    );
  }
  const maxLife = approval.approvedMaxLifetimeSeconds;
  if (!Number.isSafeInteger(maxLife) || maxLife < spendPlan.maxRunDurationSeconds) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_LIFETIME,
      `VM lifetime ${spendPlan.maxRunDurationSeconds}s exceeds approved ${maxLife}s`,
    );
  }
  const maxHours = approval.approvedMaxVmHours;
  if (!Number.isFinite(maxHours) || spendPlan.singleAttemptClusterVmHours > maxHours) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_VM_HOURS,
      `Planned ${spendPlan.singleAttemptClusterVmHours} VM-hours exceed approved ${maxHours}`,
    );
  }
  const maxUsd = approval.approvedMaxUsd;
  if (!Number.isFinite(maxUsd) || spendPlan.singleAttemptConservativeUpperBoundUsd > maxUsd) {
    failSpend(
      SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_USD,
      `Planned USD ${spendPlan.singleAttemptConservativeUpperBoundUsd} exceeds approved ${maxUsd}`,
    );
  }
}

export function loadAndVerifySpendCustody({args, env, spendPlan, nowMs}) {
  const ledgerPath = args.spendLedger || env[C.spendLedgerEnv] || null;
  if (!isNonEmptyString(ledgerPath)) {
    failSpend(SEVEN_NODE_BUDGET_REFUSAL.LEDGER_PATH_REQUIRED, ERRORS.spendLedgerRequired);
  }
  const approvalPath = args.spendApproval || env[C.spendApprovalEnv] || null;
  const approval = readApprovalJson(approvalPath);
  verifyApprovalIdentity(approval, spendPlan, nowMs);
  verifyApprovalScope(approval, spendPlan);
  verifyApprovalCaps(approval, spendPlan);
  return {ledgerPath: ledgerPath.trim(), approval};
}

export function commitImageSpendReservation({
  ledgerPath, approval, spendPlan, instanceName, nowMs,
}) {
  const recomputedPlan = {
    campaignId: spendPlan.campaignId,
    campaignAllocationId: spendPlan.campaignAllocationId,
    project: spendPlan.project,
    zone: spendPlan.zone,
    planDigest: spendPlan.planDigest,
    manifestDigest: spendPlan.manifestDigest,
    topology: {
      clusterPrefix: spendPlan.clusterPrefix,
      vmNames: [instanceName],
      totalClusterVmCount: 1,
    },
    vmHourAccounting: {
      singleAttemptClusterVmHours: spendPlan.singleAttemptClusterVmHours,
    },
    costEstimate: {
      singleAttemptConservativeUpperBoundUsd: spendPlan.singleAttemptConservativeUpperBoundUsd,
    },
  };
  const committed = commitCampaignSpendReservation({
    ledgerPath,
    decision: {
      admitted: true, refusalCode: null, reason: C.spendAdmittedReason,
      planDigest: spendPlan.planDigest, manifestDigest: spendPlan.manifestDigest, recomputedPlan,
    },
    approval,
    runtimeContext: {
      project: spendPlan.project, zone: spendPlan.zone,
      account: isNonEmptyString(approval.account) ? approval.account.trim() : null,
    },
    invocationId: null,
    nowMs,
    refusalCodes: SEVEN_NODE_BUDGET_REFUSAL,
  });
  if (!committed.admitted) failSpend(committed.refusalCode, committed.reason);
  return committed.reservation.reservationId;
}

export function recordImageSpendInstance({ledgerPath, reservationId, instanceName, nowMs}) {
  const recorded = recordCampaignSpendResources({
    ledgerPath, reservationId, instances: [instanceName], disks: [instanceName], nowMs,
  });
  if (!recorded.recorded) {
    throw new Error(`Could not record VM ${instanceName} in spend ledger reservation ${reservationId}`);
  }
}

export function reconcileImageSpendReservation({
  ledgerPath, reservationId, outcome, cleanupVerified, note, nowMs,
}) {
  const reconciled = reconcileCampaignSpendAllocation({
    ledgerPath, reservationId, outcome, cleanupVerified, note, nowMs,
  });
  if (!reconciled.reconciled) {
    throw new Error(
      `Could not reconcile spend ledger reservation ${reservationId}: ` +
      `${reconciled.reason ?? C.spendNotFoundReason}`,
    );
  }
}
