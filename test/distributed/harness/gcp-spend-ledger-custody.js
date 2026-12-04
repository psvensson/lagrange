/**
 * Atomic file-locked GCP spend reservation ledger, tracked resource custody,
 * unconditional reconciliation, and project-scoped cleanup verification.
 *
 * Consumed and re-exported by `scenario-b-seven-node-budget-preflight.js` and
 * invoked via `docs/benchmarks/cloud/gcp-spend-admission.mjs`.
 */
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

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

const arrayReduce = Function.call.bind(Array.prototype.reduce);
const mathMax = Math.max;
const mathRound = Math.round;

const SPEND_LEDGER_SCHEMA = 'lagrange-gcp-spend-ledger/v1';
const DEFAULT_CLUSTER_PREFIX = 'lagrange-bench';
const DEFAULT_SEVEN_NODE_TOTAL_VMS = 8;
const CENTS_MULTIPLIER = 100;
const VM_HOUR_PRECISION = 10000;
const MS_PER_SECOND = 1000;
const LOCK_WAIT_STEP_MS = 10;
const LOCK_WAIT_MAX_MS = 5000;
const LOCK_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function roundUsd(amount) {
  return mathRound(amount * CENTS_MULTIPLIER) / CENTS_MULTIPLIER;
}

function roundVmHours(hours) {
  return mathRound(hours * VM_HOUR_PRECISION) / VM_HOUR_PRECISION;
}

function nonEmptyString(value) {
  return typeof value === 'string' && stringTrim(value) !== '';
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of objectKeys(value)) deepFreeze(value[key]);
    objectFreeze(value);
  }
  return value;
}

function uniqueSortedStrings(items) {
  const seen = new Set();
  for (const item of items ?? []) {
    if (nonEmptyString(item)) seen.add(stringTrim(item));
  }
  return [...seen].sort();
}

function buildPlannedClusterResources({project, zone, clusterPrefix, vmNames, vmCount}) {
  const instances = arrayIsArray(vmNames) && vmNames.length > 0 ?
    uniqueSortedStrings(vmNames) :
    uniqueSortedStrings(
      arrayMap(
        Array.from({length: vmCount ?? 0}, (_unused, idx) => idx + 1),
        (n) => `${clusterPrefix}-${n}`,
      ),
    );
  return {
    project: nonEmptyString(project) ? stringTrim(project) : null,
    zone: nonEmptyString(zone) ? stringTrim(zone) : null,
    firewallRule: `${clusterPrefix}-internal`,
    instances,
    disks: [...instances],
    observedInstances: [],
    observedDisks: [],
    observedFirewallRule: null,
    observedAt: null,
  };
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
      fs.writeFileSync(
        fd,
        JSON.stringify({pid: process.pid, startedAt: new Date().toISOString()}),
      );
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
  return {
    schema: SPEND_LEDGER_SCHEMA,
    plans: {},
    allocations: {},
    approvals: {},
    prefixes: {},
    reservations: {},
  };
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
  const tmpPath = path.join(
    path.dirname(ledgerPath),
    `.spend-ledger.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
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

function refuseSpend(refusalCode, reason, planDigest = null, manifestDigest = null) {
  return objectFreeze({
    admitted: false,
    refusalCode,
    reason,
    planDigest,
    manifestDigest,
  });
}

function checkLedgerBucket(scopeLabel, entry, approval, recomputedPlan, refusalCodes) {
  const {planDigest, manifestDigest} = recomputedPlan;
  if (!entry) return null;
  if (entry.activeReservationIds.length > 0) {
    return refuseSpend(
      refusalCodes.CONCURRENT_OR_DUPLICATE_RESERVATION,
      `${scopeLabel} already has active un-reconciled reservation ` +
        `(${entry.activeReservationIds.join(', ')})`,
      planDigest,
      manifestDigest,
    );
  }
  if (entry.attemptsUsed + 1 > approval.approvedMaxAttempts) {
    return refuseSpend(
      refusalCodes.APPROVAL_ATTEMPTS_EXHAUSTED,
      `${scopeLabel} attempts exhausted (${entry.attemptsUsed}/${approval.approvedMaxAttempts})`,
      planDigest,
      manifestDigest,
    );
  }
  const nextVmHours = roundVmHours(
    entry.reservedVmHours + recomputedPlan.vmHourAccounting.singleAttemptClusterVmHours,
  );
  if (nextVmHours > approval.approvedMaxVmHours) {
    return refuseSpend(
      refusalCodes.APPROVAL_VM_HOURS_EXHAUSTED,
      `${scopeLabel} aggregate VM-hours (${nextVmHours}) exceed cap ${approval.approvedMaxVmHours}`,
      planDigest,
      manifestDigest,
    );
  }
  const attemptUsd = recomputedPlan.costEstimate.singleAttemptConservativeUpperBoundUsd;
  const nextUsd = roundUsd(entry.reservedConservativeUsd + attemptUsd);
  if (nextUsd > approval.approvedMaxUsd) {
    return refuseSpend(
      refusalCodes.APPROVAL_USD_EXHAUSTED,
      `${scopeLabel} aggregate USD (${nextUsd}) exceed cap ${approval.approvedMaxUsd}`,
      planDigest,
      manifestDigest,
    );
  }
  return null;
}

function checkLedgerCapacityAndPrefix(
  ledger, {approvalKey, approval, recomputedPlan, refusalCodes},
) {
  const {planDigest, manifestDigest, campaignAllocationId: allocationId} = recomputedPlan;
  const clusterPrefix = recomputedPlan.topology.clusterPrefix;
  const prefixEntry = ledger.prefixes[clusterPrefix];
  if (prefixEntry && (prefixEntry.active === true ||
      prefixEntry.campaignAllocationId !== allocationId)) {
    return refuseSpend(
      refusalCodes.CLUSTER_PREFIX_IN_USE,
      `Cluster prefix ${clusterPrefix} is active or owned by ${prefixEntry.campaignAllocationId}`,
      planDigest,
      manifestDigest,
    );
  }
  const scopes = [
    [`Plan ${planDigest}`, ledger.plans[planDigest]],
    [`Allocation ${allocationId}`, ledger.allocations[allocationId]],
    [`Approval ${approvalKey}`, ledger.approvals[approvalKey]],
  ];
  for (const [label, bucket] of scopes) {
    const refusal = checkLedgerBucket(label, bucket, approval, recomputedPlan, refusalCodes);
    if (refusal) return refusal;
  }
  return null;
}

function debitLedgerBucket(map, key, {recomputedPlan, approval, reservationId, vmHours, usd}) {
  const entry = map[key] ?? {
    key,
    planDigest: recomputedPlan.planDigest,
    manifestDigest: recomputedPlan.manifestDigest,
    approvedMaxAttempts: approval.approvedMaxAttempts,
    approvedMaxVmHours: approval.approvedMaxVmHours,
    approvedMaxUsd: approval.approvedMaxUsd,
    attemptsUsed: 0,
    activeReservationIds: [],
    reservedVmHours: 0,
    reservedConservativeUsd: 0,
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
    entry.activeReservationIds,
    (id) => id !== reservationId,
  );
}

function resolveReservationId(ledger, reservationId, clusterPrefix) {
  if (nonEmptyString(reservationId)) return stringTrim(reservationId);
  if (nonEmptyString(clusterPrefix)) {
    return ledger.prefixes[stringTrim(clusterPrefix)]?.lastReservationId ?? null;
  }
  return null;
}

function computeElapsedSeconds(reservedAt, nowMs, explicitSeconds) {
  if (numberIsFinite(explicitSeconds) && explicitSeconds >= 0) return explicitSeconds;
  const reservedMs = typeof reservedAt === 'string' ? dateParse(reservedAt) : NaN;
  if (!numberIsFinite(reservedMs) || !numberIsFinite(nowMs)) return null;
  return mathMax(0, mathRound((nowMs - reservedMs) / MS_PER_SECOND));
}

function buildReservationRecord({
  reservationId,
  approvalKey,
  attemptNumber,
  recomputedPlan,
  runtimeContext,
  vmHours,
  usd,
  nowIso,
}) {
  const clusterPrefix = recomputedPlan.topology.clusterPrefix;
  const project = runtimeContext.project ?? recomputedPlan.project;
  const zone = runtimeContext.zone ?? recomputedPlan.zone;
  const resources = buildPlannedClusterResources({
    project,
    zone,
    clusterPrefix,
    vmNames: recomputedPlan.topology.vmNames,
    vmCount: recomputedPlan.topology.totalClusterVmCount,
  });
  return {
    reservationId,
    approvalKey,
    attemptNumber,
    campaignId: recomputedPlan.campaignId,
    campaignAllocationId: recomputedPlan.campaignAllocationId,
    clusterPrefix,
    project,
    account: runtimeContext.account,
    zone,
    planDigest: recomputedPlan.planDigest,
    manifestDigest: recomputedPlan.manifestDigest,
    reservedVmHours: vmHours,
    reservedConservativeUsd: usd,
    state: 'reserved',
    reservedAt: nowIso,
    reconciledAt: null,
    cleanupVerified: false,
    note: null,
    resources,
  };
}

function nextReservationAttemptNumber(ledger, recomputedPlan, approvalKey) {
  const planAttempts = ledger.plans[recomputedPlan.planDigest]?.attemptsUsed ?? 0;
  const allocAttempts = ledger.allocations[recomputedPlan.campaignAllocationId]?.attemptsUsed ?? 0;
  const approvalAttempts = ledger.approvals[approvalKey]?.attemptsUsed ?? 0;
  return mathMax(planAttempts, allocAttempts, approvalAttempts) + 1;
}

function buildLedgerTotals(planEntry, approval) {
  return {
    attemptsUsed: planEntry.attemptsUsed,
    approvedMaxAttempts: approval.approvedMaxAttempts,
    reservedVmHours: planEntry.reservedVmHours,
    approvedMaxVmHours: approval.approvedMaxVmHours,
    reservedConservativeUsd: planEntry.reservedConservativeUsd,
    approvedMaxUsd: approval.approvedMaxUsd,
  };
}

function commitCampaignSpendReservation({
  ledgerPath,
  decision,
  approval,
  runtimeContext = {},
  invocationId = null,
  nowMs = Date.now(),
  refusalCodes,
}) {
  const recomputedPlan = decision.recomputedPlan;
  const approvalKey = nonEmptyString(approval.approvalId) ?
    stringTrim(approval.approvalId) : recomputedPlan.planDigest;
  return withSpendLedgerLock(ledgerPath, (ledger) => {
    const refusal = checkLedgerCapacityAndPrefix(
      ledger, {approvalKey, approval, recomputedPlan, refusalCodes},
    );
    if (refusal) return {persist: false, value: refusal};
    const attemptNumber = nextReservationAttemptNumber(ledger, recomputedPlan, approvalKey);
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
      clusterPrefix,
      campaignAllocationId: recomputedPlan.campaignAllocationId,
      approvalKey,
      planDigest: recomputedPlan.planDigest,
      active: true,
      lastReservationId: reservationId,
      updatedAt: nowIso,
    };
    const reservation = buildReservationRecord({
      reservationId,
      approvalKey,
      attemptNumber,
      recomputedPlan,
      runtimeContext,
      vmHours,
      usd,
      nowIso,
    });
    ledger.reservations[reservationId] = reservation;
    return {
      persist: true,
      value: deepFreeze({
        ...decision,
        reservation,
        ledgerTotals: buildLedgerTotals(planEntry, approval),
      }),
    };
  });
}

function ensureReservationResources(rec) {
  if (rec.resources && typeof rec.resources === 'object') return rec.resources;
  rec.resources = buildPlannedClusterResources({
    project: rec.project,
    zone: rec.zone,
    clusterPrefix: rec.clusterPrefix,
    vmNames: [],
    vmCount: 0,
  });
  return rec.resources;
}

function recordCampaignSpendResources({
  ledgerPath,
  reservationId = null,
  clusterPrefix = null,
  firewallRule = null,
  instances = [],
  disks = [],
  nowMs = Date.now(),
}) {
  if (!nonEmptyString(ledgerPath)) {
    throw new Error('recordCampaignSpendResources requires ledgerPath');
  }
  return withSpendLedgerLock(ledgerPath, (ledger) => {
    const resolvedId = resolveReservationId(ledger, reservationId, clusterPrefix);
    if (!resolvedId || !ledger.reservations[resolvedId]) {
      return {
        persist: false,
        value: objectFreeze({recorded: false, reservationId: resolvedId ?? null}),
      };
    }
    const rec = ledger.reservations[resolvedId];
    const resources = ensureReservationResources(rec);
    const addedInstances = uniqueSortedStrings(instances);
    const addedDisks = uniqueSortedStrings(disks);
    resources.instances = uniqueSortedStrings([...(resources.instances ?? []), ...addedInstances]);
    resources.observedInstances = uniqueSortedStrings([
      ...(resources.observedInstances ?? []),
      ...addedInstances,
    ]);
    resources.disks = uniqueSortedStrings([...(resources.disks ?? []), ...addedDisks]);
    resources.observedDisks = uniqueSortedStrings([
      ...(resources.observedDisks ?? []),
      ...addedDisks,
    ]);
    if (nonEmptyString(firewallRule)) {
      const rule = stringTrim(firewallRule);
      resources.firewallRule = rule;
      resources.observedFirewallRule = rule;
    }
    resources.observedAt = new Date(nowMs).toISOString();
    return {
      persist: true,
      value: deepFreeze({
        recorded: true,
        reservationId: resolvedId,
        resources,
      }),
    };
  });
}

function collectMatchingReservations(ledger, reservationId, clusterPrefix) {
  if (nonEmptyString(reservationId)) {
    const rec = ledger.reservations[stringTrim(reservationId)];
    return rec ? [rec] : [];
  }
  if (!nonEmptyString(clusterPrefix)) return [];
  const trimmedPrefix = stringTrim(clusterPrefix);
  const matched = [];
  const seen = new Set();
  const lastId = ledger.prefixes[trimmedPrefix]?.lastReservationId;
  if (lastId && ledger.reservations[lastId]) {
    matched.push(ledger.reservations[lastId]);
    seen.add(lastId);
  }
  for (const id of objectKeys(ledger.reservations)) {
    if (seen.has(id)) continue;
    const rec = ledger.reservations[id];
    if (rec?.clusterPrefix === trimmedPrefix && rec.cleanupVerified !== true) {
      matched.push(rec);
      seen.add(id);
    }
  }
  return matched;
}

function emptyTrackedResourcesResult() {
  return deepFreeze({
    found: false,
    reservationId: null,
    project: null,
    zone: null,
    firewallRule: null,
    firewallRules: [],
    instances: [],
    disks: [],
    observedInstances: [],
    observedDisks: [],
  });
}

function appendReservationResources(buckets, rec) {
  const res = rec.resources ?? {};
  buckets.instances.push(...(res.instances ?? []), ...(res.observedInstances ?? []));
  buckets.disks.push(...(res.disks ?? []), ...(res.observedDisks ?? []));
  buckets.observedInstances.push(...(res.observedInstances ?? []));
  buckets.observedDisks.push(...(res.observedDisks ?? []));
  if (nonEmptyString(res.firewallRule)) buckets.firewallRules.push(res.firewallRule);
  if (nonEmptyString(res.observedFirewallRule)) {
    buckets.firewallRules.push(res.observedFirewallRule);
  }
  if (nonEmptyString(rec.clusterPrefix)) {
    buckets.firewallRules.push(`${rec.clusterPrefix}-internal`);
  }
}

function aggregateMatchedResources(matched) {
  const primary = matched[0];
  const buckets = {
    instances: [],
    disks: [],
    observedInstances: [],
    observedDisks: [],
    firewallRules: [],
  };
  for (const rec of matched) appendReservationResources(buckets, rec);
  const firewallRules = uniqueSortedStrings(buckets.firewallRules);
  return deepFreeze({
    found: true,
    reservationId: primary.reservationId,
    project: primary.resources?.project ?? primary.project ?? null,
    zone: primary.resources?.zone ?? primary.zone ?? null,
    firewallRule: firewallRules[0] ?? null,
    firewallRules,
    instances: uniqueSortedStrings(buckets.instances),
    disks: uniqueSortedStrings(buckets.disks),
    observedInstances: uniqueSortedStrings(buckets.observedInstances),
    observedDisks: uniqueSortedStrings(buckets.observedDisks),
  });
}

function listTrackedCampaignResources({
  ledgerPath,
  reservationId = null,
  clusterPrefix = null,
}) {
  if (!nonEmptyString(ledgerPath)) {
    throw new Error('listTrackedCampaignResources requires ledgerPath');
  }
  if (!fs.existsSync(ledgerPath)) return emptyTrackedResourcesResult();
  const ledger = readCampaignSpendLedger(ledgerPath);
  const matched = collectMatchingReservations(ledger, reservationId, clusterPrefix);
  if (matched.length === 0) return emptyTrackedResourcesResult();
  return aggregateMatchedResources(matched);
}

function hasOtherUnverifiedReservationForPrefix(ledger, clusterPrefix, excludeId) {
  for (const [id, entry] of Object.entries(ledger.reservations || {})) {
    if (id !== excludeId &&
        entry?.clusterPrefix === clusterPrefix &&
        entry.cleanupVerified !== true) {
      return true;
    }
  }
  return false;
}

function releaseVerifiedPrefixHold(ledger, rec, resolvedId) {
  const prefixEntry = ledger.prefixes[rec.clusterPrefix];
  if (!prefixEntry || prefixEntry.lastReservationId !== resolvedId) return;
  if (hasOtherUnverifiedReservationForPrefix(ledger, rec.clusterPrefix, resolvedId)) return;
  prefixEntry.active = false;
  prefixEntry.updatedAt = rec.reconciledAt;
}

function reconcileCampaignSpendAllocation({
  ledgerPath,
  reservationId = null,
  clusterPrefix = null,
  outcome = 'torn-down',
  actualElapsedSeconds = null,
  cleanupVerified = true,
  note = null,
  nowMs = Date.now(),
}) {
  if (!nonEmptyString(ledgerPath)) {
    throw new Error('reconcileCampaignSpendAllocation requires ledgerPath');
  }
  return withSpendLedgerLock(ledgerPath, (ledger) => {
    const resolvedId = resolveReservationId(ledger, reservationId, clusterPrefix);
    if (!resolvedId || !ledger.reservations[resolvedId]) {
      return {
        persist: false,
        value: objectFreeze({reconciled: false, reservationId: resolvedId ?? null}),
      };
    }
    const rec = ledger.reservations[resolvedId];
    const requestedVerified = cleanupVerified === true;
    const alreadyVerified = rec.cleanupVerified === true;
    if (alreadyVerified && !requestedVerified) {
      return {
        persist: false,
        value: deepFreeze({
          reconciled: false,
          reason: 'already_verified_immutable',
          reservationId: resolvedId,
          reservation: rec,
        }),
      };
    }
    rec.state = outcome;
    rec.reconciledAt = new Date(nowMs).toISOString();
    rec.cleanupVerified = alreadyVerified || requestedVerified;
    rec.actualElapsedSeconds = computeElapsedSeconds(rec.reservedAt, nowMs, actualElapsedSeconds);
    rec.note = note;
    // Only release active reservation holds once cleanup is independently verified.
    // Leaving activeReservationIds intact on cleanupVerified === false blocks any
    // new attempt from piling on top of unverified or leaked cloud VMs.
    if (rec.cleanupVerified) {
      releaseLedgerBucket(ledger.plans, rec.planDigest, resolvedId);
      releaseLedgerBucket(ledger.allocations, rec.campaignAllocationId, resolvedId);
      releaseLedgerBucket(ledger.approvals, rec.approvalKey, resolvedId);
      releaseVerifiedPrefixHold(ledger, rec, resolvedId);
    }
    return {persist: true, value: deepFreeze({reconciled: true, reservation: rec})};
  });
}

function verifyProjectScopedClusterCleanup({
  clusterPrefix = DEFAULT_CLUSTER_PREFIX,
  vmCount = DEFAULT_SEVEN_NODE_TOTAL_VMS,
  instancesBefore = [],
  instancesAfter = [],
  disksAfter = [],
  firewallRulesBefore = [],
  firewallRulesAfter = [],
}) {
  const campaignVmSet = new Set(
    arrayMap(
      Array.from({length: vmCount}, (_unused, idx) => idx + 1),
      (n) => `${clusterPrefix}-${n}`,
    ),
  );
  const campaignFirewallRule = `${clusterPrefix}-internal`;
  const isCampaignDisk = (diskName) => arrayReduce(
    [...campaignVmSet],
    (acc, vmName) => acc || diskName === vmName || stringStartsWith(diskName, `${vmName}-`),
    false,
  );
  const remainingVms = arrayFilter(instancesAfter, (name) => campaignVmSet.has(name));
  const remainingDisks = arrayFilter(disksAfter, isCampaignDisk);
  const remainingFirewallRules = arrayFilter(
    firewallRulesAfter,
    (n) => n === campaignFirewallRule,
  );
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
  SPEND_LEDGER_SCHEMA,
  buildPlannedClusterResources,
  commitCampaignSpendReservation,
  listTrackedCampaignResources,
  readCampaignSpendLedger,
  reconcileCampaignSpendAllocation,
  recordCampaignSpendResources,
  verifyProjectScopedClusterCleanup,
};
