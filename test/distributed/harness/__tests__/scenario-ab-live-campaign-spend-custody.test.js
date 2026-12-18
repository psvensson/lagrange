/**
 * Comprehensive verification for Wave 1C:
 * - Manifest-derived run/deployment/VM-creation/cost accounting (Scenario A & B,
 *   3-node/4-VM, 5-node/6-VM, 7-node/8-VM, explicit repetitions 2x2x4=16,
 *   fresh vs retained deployments, maxAttempts headroom).
 * - Recompute-before-trust spend admission & fail-closed approval binding
 *   (mutated plan with unchanged digest, forged digest, wrong project/account/
 *   zone/stage/allocation/candidate, expired/exhausted approval).
 * - File-locked atomic spend reservation & reconciliation ledger (concurrent
 *   multi-process race, repeated/restarted invocation, prefix reuse refusal,
 *   unconditional cleanup/teardown even with expired/missing approval).
 * - Partial creation failure scoped cleanup & post-create readback verification
 *   in `provision-gcp.sh`, plus `GCPProvisioner` / `gcp-run-orchestration.js`
 *   and `run-comparative-benchmarks.mjs` fail-closed enforcement.
 * - Pre-spend SLO-eligible sustainable-throughput admission (`lower_bound`,
 *   `bounded_ceiling`, `no_eligible_rate` with observed metrics preserved),
 *   cohort/campaign coexistence (`newestAttemptedCohort` vs
 *   `lastCompleteComparableCohort`, cross-arm comparability, J13 preserved),
 *   and non-auto-invalidating `supersedePriorCampaignRuns`.
 * - A1 shifted-by-one transaction identity fix on reused PG connections.
 */
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  ADMISSION_REASON,
  CAPACITY_BOUND_KIND,
  CLAIM_CELL_STATUS,
  CLAIM_KIND,
  admitClaim,
  admitClaimCohorts,
  checkRunSet,
  verifyCrossArmCohortComparability,
} from '../benchmark-claim-admission.js';
import {
  createBenchmarkConnectionRegistry,
  createBenchmarkOutcomeAdapter,
  createTrackedPgClientFactory,
} from '../benchmark-oltp-attempt-capture.js';
import {FAILURE_CLASS, OPERATION_OUTCOME} from '../benchmark-operation-outcome.js';
import {
  COMPARATIVE_CAPACITY_PROFILE,
  COMPARATIVE_RESEARCH_PROFILE,
  COMPARATIVE_SCENARIO_B_CAPACITY_PROFILE,
  COMPARATIVE_SCENARIO_B_SEVEN_NODE_PILOT_PROFILE,
  COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
  COMPARATIVE_SMOKE_PROFILE,
  VM_PROVISIONING_MODE,
  buildCampaignSpendPreflight,
  buildComparativeCampaignManifest,
  buildSevenNodeCampaignBudgetPreflight,
  evaluateCampaignSpendAdmission,
  readCampaignSpendLedger,
  reconcileCampaignSpendAllocation,
  researchProfileWithSession,
  reserveCampaignSpendAllocation,
} from '../comparative-benchmark-campaign-manifest.js';
import {
  buildFixtureHeader,
  buildFixtureRun,
  sealFixtureRun,
  setFixtureRequestOutcome,
} from '../comparative-benchmark-fixtures.js';
import {writeFixtureRoot} from '../comparative-benchmark-publication-fixtures.js';
import {supersedePriorCampaignRuns} from '../comparative-benchmark-record-owner.js';
import {GCPProvisioner} from '../gcp-provisioner.js';
import {
  provisionGcpDockerHosts,
  teardownGcpProvisioner,
} from '../../gcp-run-orchestration.js';
import {deriveRunMetrics} from '../raw-observation-metrics.js';
import {deriveAdmittedMeasurementsFromRawObservations} from '../raw-observation-store.js';
import {
  DEFAULT_US_CENTRAL1_PRICE_TABLE,
  SEVEN_NODE_BUDGET_REFUSAL,
  canonicalJson,
  listTrackedCampaignResources,
  recordCampaignSpendResources,
} from '../scenario-b-seven-node-budget-preflight.js';
import {
  buildStrictGcloudMockScript,
  seedGcloudState,
} from './gcp-gcloud-mock-fixture.js';
import {createHash} from 'node:crypto';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySome = Function.call.bind(Array.prototype.some);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringToUpperCase = Function.call.bind(String.prototype.toUpperCase);
const stringTrim = Function.call.bind(String.prototype.trim);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PROVISION_SCRIPT = path.join(ROOT, 'docs/benchmarks/cloud/provision-gcp.sh');
const ADMISSION_CLI = path.join(ROOT, 'docs/benchmarks/cloud/gcp-spend-admission.mjs');
const RUNNER_SCRIPT = path.join(ROOT, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs');
const BASH = stringTrim(spawnSync('sh', ['-c', 'command -v bash'], {encoding: 'utf8'}).stdout);

const CANDIDATE = Object.freeze({
  productCommitSha: '1'.repeat(40),
  harnessCommitSha: '2'.repeat(40),
  artifactIdentity: `psvensson/lagrange@sha256:${'3'.repeat(64)}`,
});
const ACTIVE_ACCOUNT = 'bench-operator@example.iam.gserviceaccount.com';
const VALID_QUOTA = Object.freeze({
  availableCpus: 128,
  availableInstances: 32,
  availableSsdGb: 4096,
});
const BASE_NOW_MS = Date.parse('2026-11-30T18:00:00Z');

const FUTURE_EXPIRES_AT = new Date(Date.now() + 3600_000).toISOString();
const PAST_EXPIRES_AT = new Date(Date.now() - 60_000).toISOString();

const DEFAULT_BUNDLE_OPTIONS = Object.freeze({
  project: 'bench-project',
  account: ACTIVE_ACCOUNT,
  zone: 'europe-north1-a',
  machineType: 'e2-standard-4',
  bootDiskSizeGb: 50,
  bootDiskType: 'pd-ssd',
  clusterPrefix: 'lagrange-ab-01',
  campaignAllocationId: 'alloc-ab-01',
  candidate: CANDIDATE,
  maxAttempts: 1,
  priceTable: undefined,
  vmMaxRunDurationSeconds: undefined,
  expiresAt: FUTURE_EXPIRES_AT,
});

function buildApprovalBundle(options) {
  const {
    manifest, project, account, zone, machineType, bootDiskSizeGb, bootDiskType,
    clusterPrefix, campaignAllocationId, candidate, maxAttempts, priceTable,
    vmMaxRunDurationSeconds, expiresAt,
  } = {...DEFAULT_BUNDLE_OPTIONS, ...options};
  const plan = buildCampaignSpendPreflight({
    manifest, project, zone, machineType, bootDiskSizeGb, bootDiskType,
    clusterPrefix, campaignAllocationId, candidate, maxAttempts,
    ...(priceTable ? {priceTable} : {}),
    ...(vmMaxRunDurationSeconds ? {vmMaxRunDurationSeconds} : {}),
  });
  const approval = {
    approvalId: `appr-${campaignAllocationId}`,
    approved: true,
    approvedBy: 'operator:peter',
    approvedAt: '2026-11-30T17:00:00Z',
    expiresAt,
    approvedPlanDigest: plan.planDigest,
    manifestDigest: manifest.manifestDigest,
    project,
    account,
    zone: plan.zone,
    stageId: plan.stageId,
    campaignAllocationId: plan.campaignAllocationId,
    clusterPrefix: plan.topology.clusterPrefix,
    candidate,
    approvedMaxUsd: plan.costEstimate.conservativeUpperBoundTotalUsd,
    approvedMaxVmHours: plan.vmHourAccounting.totalClusterVmHours,
    approvedMaxLifetimeSeconds: plan.providerLifetimeContract.vmMaxRunDurationSeconds,
    approvedMaxAttempts: maxAttempts,
    allowAutomaticBillableRetries: false,
  };
  const runtimeContext = {
    project, account, zone: plan.zone, clusterPrefix: plan.topology.clusterPrefix,
    campaignAllocationId: plan.campaignAllocationId, stageId: plan.stageId, candidate,
    machineType: plan.machineType, bootDiskSizeGb: plan.topology.bootDiskSizeGb,
    bootDiskType: plan.topology.bootDiskType, vmCount: plan.topology.totalClusterVmCount,
    vmMaxRunDurationSeconds: plan.providerLifetimeContract.vmMaxRunDurationSeconds,
  };
  return {manifest, plan, approval, runtimeContext};
}

function writeBundleFiles(dir, {manifest, plan, approval, quota = VALID_QUOTA}) {
  const approvalFile = path.join(dir, 'approval.json');
  const planFile = path.join(dir, 'plan.json');
  const manifestFile = path.join(dir, 'manifest.json');
  const quotaFile = path.join(dir, 'quota.json');
  const ledgerFile = path.join(dir, 'ledger.json');
  fs.writeFileSync(approvalFile, JSON.stringify(approval));
  fs.writeFileSync(planFile, JSON.stringify(plan));
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.writeFileSync(quotaFile, JSON.stringify(quota));
  return {approvalFile, planFile, manifestFile, quotaFile, ledgerFile};
}

test('1. manifest-derived run counts, VM creations, topologies, explicit repetitions (2x2x4=16) and dry-run plans', () => {
  // Invalid repetition (not multiple of lcm(2, 2) = 2) fails closed
  assert.throws(
    () => buildComparativeCampaignManifest({
      campaignId: 'camp-bad-reps',
      profile: COMPARATIVE_CAPACITY_PROFILE,
      targets: ['lagrange', 'tidb-tikv'],
      repetitions: 3,
    }),
    /positive multiple of 2/u,
  );

  // Scenario A 2x2x4 = 16 runs on 3-node/4-VM topology
  const scenarioAManifest = buildComparativeCampaignManifest({
    campaignId: 'camp-scen-a-16',
    profile: COMPARATIVE_CAPACITY_PROFILE,
    targets: ['lagrange', 'tidb-tikv'],
    repetitions: 4,
  });
  assert.equal(scenarioAManifest.runs.length, 16);
  const scenarioAPlan = buildCampaignSpendPreflight({
    manifest: scenarioAManifest,
    project: 'bench-project',
    zone: 'us-central1-a',
    priceTable: DEFAULT_US_CENTRAL1_PRICE_TABLE,
    candidate: CANDIDATE,
    maxAttempts: 2,
  });
  assert.equal(scenarioAPlan.topology.dataNodeVmCount, 3);
  assert.equal(scenarioAPlan.topology.dedicatedLoadGeneratorVmCount, 1);
  assert.equal(scenarioAPlan.topology.totalClusterVmCount, 4);
  assert.equal(scenarioAPlan.vmHourAccounting.measuredRunCount, 16);
  assert.equal(scenarioAPlan.vmHourAccounting.deploymentCount, 16);
  assert.equal(scenarioAPlan.vmHourAccounting.vmCreationCount, 4);
  assert.equal(scenarioAPlan.vmHourAccounting.maxTotalVmCreationCount, 8);
  assert.equal(
    scenarioAPlan.vmHourAccounting.totalClusterVmHours,
    scenarioAPlan.vmHourAccounting.singleAttemptClusterVmHours * 2,
  );
  assert.equal(scenarioAPlan.costEstimate.isBilledCost, false);
  assert.equal(scenarioAPlan.costEstimate.estimateOnly, true);

  // Scenario B 7-node/8-VM 2x2x4 = 16 runs
  const scenarioBManifest = buildComparativeCampaignManifest({
    campaignId: 'camp-scen-b-16',
    profile: COMPARATIVE_SCENARIO_B_SEVEN_NODE_PILOT_PROFILE,
    targets: ['lagrange-7node-rf3', 'tidb-tikv'],
    repetitions: 4,
  });
  assert.equal(scenarioBManifest.runs.length, 16);
  const sharedPlan = buildSevenNodeCampaignBudgetPreflight({
    manifest: scenarioBManifest,
    project: 'bench-project',
    candidate: CANDIDATE,
  });
  assert.equal(sharedPlan.topology.dataNodeVmCount, 7);
  assert.equal(sharedPlan.topology.totalClusterVmCount, 8);
  assert.equal(sharedPlan.vmHourAccounting.measuredRunCount, 16);
  assert.equal(sharedPlan.vmHourAccounting.deploymentCount, 16);
  assert.equal(sharedPlan.vmHourAccounting.vmCreationCount, 8);

  // Fresh-cluster-per-deployment separates VM creations from shared-cluster reuse
  const freshVmPlan = buildSevenNodeCampaignBudgetPreflight({
    manifest: scenarioBManifest,
    project: 'bench-project',
    candidate: CANDIDATE,
    vmProvisioningMode: VM_PROVISIONING_MODE.FRESH_CLUSTER_PER_DEPLOYMENT,
  });
  assert.equal(freshVmPlan.vmHourAccounting.vmCreationCount, 16 * 8);
  assert.ok(freshVmPlan.vmHourAccounting.totalClusterVmHours >
    sharedPlan.vmHourAccounting.totalClusterVmHours);

  // Retained-process session: 4 measured runs, 1 container deployment
  const sessionManifest = buildComparativeCampaignManifest({
    campaignId: 'camp-retained-4',
    profile: researchProfileWithSession(COMPARATIVE_RESEARCH_PROFILE, {trials: 4}),
    targets: ['lagrange'],
  });
  const sessionPlan = buildCampaignSpendPreflight({
    manifest: sessionManifest,
    project: 'bench-project',
    candidate: CANDIDATE,
  });
  assert.equal(sessionPlan.vmHourAccounting.measuredRunCount, 4);
  assert.equal(sessionPlan.vmHourAccounting.deploymentCount, 1);
  assert.equal(sessionPlan.vmHourAccounting.retainedRunCount, 3);
  assert.equal(sessionPlan.vmHourAccounting.vmCreationCount, 4);

  // CLI dry-run emits manifest-derived budgetPreflight for BOTH Scenario A and Scenario B
  const dryA = spawnSync(process.execPath, [
    RUNNER_SCRIPT,
    '--execution-target', 'gcp',
    '--profile', 'capacity',
    '--repetitions', '4',
    '--targets', 'lagrange,tidb-tikv',
    '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
    '--dry-run',
  ], {cwd: ROOT, encoding: 'utf8', env: {...process.env, EXECUTION_TARGET: ''}});
  assert.equal(dryA.status, 0, dryA.stderr);
  const parsedA = JSON.parse(dryA.stdout);
  assert.equal(parsedA.manifest.runs.length, 16);
  assert.equal(parsedA.budgetPreflight.manifestDigest, parsedA.manifest.manifestDigest);
  assert.equal(parsedA.budgetPreflight.topology.totalClusterVmCount, 4);
  assert.equal(parsedA.budgetPreflight.vmHourAccounting.measuredRunCount, 16);

  const dryB = spawnSync(process.execPath, [
    RUNNER_SCRIPT,
    '--execution-target', 'gcp',
    '--profile', 'scenario-b-seven-node-pilot',
    '--repetitions', '4',
    '--targets', 'lagrange-7node-rf3,tidb-tikv',
    '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.4,10.0.0.5,10.0.0.6,10.0.0.7,10.0.0.9',
    '--dry-run',
  ], {cwd: ROOT, encoding: 'utf8', env: {...process.env, EXECUTION_TARGET: ''}});
  assert.equal(dryB.status, 0, dryB.stderr);
  const parsedB = JSON.parse(dryB.stdout);
  assert.equal(parsedB.manifest.runs.length, 16);
  assert.equal(parsedB.budgetPreflight.topology.totalClusterVmCount, 8);
  assert.equal(parsedB.budgetPreflight.vmHourAccounting.measuredRunCount, 16);
});

test('2. recompute-before-trust refuses mutated plans (unchanged or forged digest) and mismatched approval bindings', () => {
  const manifest = buildComparativeCampaignManifest({
    campaignId: 'camp-tamper-1',
    profile: COMPARATIVE_SCENARIO_B_CAPACITY_PROFILE,
    targets: ['lagrange-7node-rf3', 'tidb-tikv'],
    repetitions: 2,
  });
  const bundle = buildApprovalBundle({manifest});

  // Positive control
  const ok = evaluateCampaignSpendAdmission({
    ...bundle,
    quota: VALID_QUOTA,
    nowMs: BASE_NOW_MS,
  });
  assert.equal(ok.admitted, true);
  assert.equal(ok.isBilledCost, false);

  // Mutated plan with UNCHANGED planDigest -> refused_plan_digest_mismatch
  const mutatedUnchanged = {
    ...bundle.plan,
    costEstimate: {...bundle.plan.costEstimate, conservativeUpperBoundTotalUsd: 0.01},
  };
  const dec1 = evaluateCampaignSpendAdmission({
    ...bundle,
    plan: mutatedUnchanged,
    quota: VALID_QUOTA,
    nowMs: BASE_NOW_MS,
  });
  assert.equal(dec1.admitted, false);
  assert.equal(dec1.refusalCode, SEVEN_NODE_BUDGET_REFUSAL.PLAN_DIGEST_MISMATCH);

  // Forged self-digest on a doctored VM-hours/USD plan -> refused_plan_integrity_mismatch
  const {planDigest: _drop, ...doctoredBody} = bundle.plan;
  const tamperedBody = {
    ...doctoredBody,
    vmHourAccounting: {...doctoredBody.vmHourAccounting, totalClusterVmHours: 1},
    costEstimate: {...doctoredBody.costEstimate, conservativeUpperBoundTotalUsd: 0.2},
  };
  const forgedDigest =
    `sha256:${createHash('sha256').update(canonicalJson(tamperedBody)).digest('hex')}`;
  const forgedPlan = {...tamperedBody, planDigest: forgedDigest};
  const decForged = evaluateCampaignSpendAdmission({
    ...bundle,
    plan: forgedPlan,
    approval: {...bundle.approval, approvedPlanDigest: forgedDigest},
    quota: VALID_QUOTA,
    nowMs: BASE_NOW_MS,
  });
  assert.equal(decForged.admitted, false);
  assert.equal(decForged.refusalCode, SEVEN_NODE_BUDGET_REFUSAL.PLAN_INTEGRITY_MISMATCH);

  // Wrong project / account / zone / stage / allocation / candidate / expired / attempts
  const bindingFailures = [
    [{runtimeContext: {...bundle.runtimeContext, project: 'other-project'}},
      SEVEN_NODE_BUDGET_REFUSAL.PROJECT_MISMATCH],
    [{runtimeContext: {...bundle.runtimeContext, account: 'wrong@example.com'}},
      SEVEN_NODE_BUDGET_REFUSAL.ACCOUNT_MISMATCH],
    [{runtimeContext: {...bundle.runtimeContext, zone: 'us-east1-b'}},
      SEVEN_NODE_BUDGET_REFUSAL.ZONE_MISMATCH],
    [{runtimeContext: {...bundle.runtimeContext, stageId: 'wrong-stage'}},
      SEVEN_NODE_BUDGET_REFUSAL.STAGE_MISMATCH],
    [{runtimeContext: {...bundle.runtimeContext, clusterPrefix: 'other-prefix'}},
      SEVEN_NODE_BUDGET_REFUSAL.ALLOCATION_IDENTITY_MISMATCH],
    [{runtimeContext: {...bundle.runtimeContext, candidate: {...CANDIDATE, productCommitSha: '9'.repeat(40)}}},
      SEVEN_NODE_BUDGET_REFUSAL.CANDIDATE_IDENTITY_MISMATCH],
    [{nowMs: Date.parse(bundle.approval.expiresAt) + 60_000},
      SEVEN_NODE_BUDGET_REFUSAL.APPROVAL_EXPIRED],
    [{approval: {...bundle.approval, approvedMaxAttempts: 0}},
      SEVEN_NODE_BUDGET_REFUSAL.OVER_BUDGET_ATTEMPTS],
  ];
  for (const [override, expectedCode] of bindingFailures) {
    const decision = evaluateCampaignSpendAdmission({
      ...bundle,
      quota: VALID_QUOTA,
      nowMs: BASE_NOW_MS,
      ...override,
    });
    assert.equal(decision.admitted, false, expectedCode);
    assert.equal(decision.refusalCode, expectedCode);
  }
});

test('3. file-locked spend ledger blocks repeated, concurrent, restarted invocations and prefix reuse while reconciliation stays unconditional', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-ledger-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const manifest = buildComparativeCampaignManifest({
    campaignId: 'camp-ledger-1',
    profile: COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
    targets: ['lagrange-7node-rf3'],
  });
  const bundle = buildApprovalBundle({manifest, maxAttempts: 1});
  const ledgerPath = path.join(dir, 'spend-ledger.json');

  // First reservation succeeds
  const first = reserveCampaignSpendAllocation({
    ledgerPath,
    ...bundle,
    quota: VALID_QUOTA,
    nowMs: BASE_NOW_MS,
  });
  assert.equal(first.admitted, true);
  assert.equal(first.ledgerTotals.attemptsUsed, 1);

  // Concurrent / duplicate reservation while active -> refused
  const dup = reserveCampaignSpendAllocation({
    ledgerPath,
    ...bundle,
    quota: VALID_QUOTA,
    nowMs: BASE_NOW_MS + 1000,
  });
  assert.equal(dup.admitted, false);
  assert.equal(dup.refusalCode, SEVEN_NODE_BUDGET_REFUSAL.CLUSTER_PREFIX_IN_USE);

  // Another allocation trying to steal the same clusterPrefix -> refused
  const otherManifest = buildComparativeCampaignManifest({
    campaignId: 'camp-ledger-other',
    profile: COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
    targets: ['lagrange-7node-rf3'],
  });
  const otherBundle = buildApprovalBundle({
    manifest: otherManifest,
    clusterPrefix: bundle.plan.topology.clusterPrefix,
    campaignAllocationId: 'alloc-other-99',
  });
  const stolen = reserveCampaignSpendAllocation({
    ledgerPath,
    ...otherBundle,
    quota: VALID_QUOTA,
    nowMs: BASE_NOW_MS + 1000,
  });
  assert.equal(stolen.admitted, false);
  assert.equal(stolen.refusalCode, SEVEN_NODE_BUDGET_REFUSAL.CLUSTER_PREFIX_IN_USE);

  // Reconcile with cleanupVerified: false MUST keep activeReservationIds in plans, allocations,
  // approvals, and prefixes so no second attempt can pile onto leaked/unverified VMs.
  const incompleteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-ledger-incomplete-'));
  t.after(() => fs.rmSync(incompleteDir, {recursive: true, force: true}));
  const incompleteLedger = path.join(incompleteDir, 'spend-ledger.json');
  const multiAttemptBundle = buildApprovalBundle({
    manifest,
    clusterPrefix: 'lagrange-inc-01',
    campaignAllocationId: 'alloc-inc-01',
    maxAttempts: 2,
  });
  const incFirst = reserveCampaignSpendAllocation({
    ledgerPath: incompleteLedger, ...multiAttemptBundle, quota: VALID_QUOTA, nowMs: BASE_NOW_MS,
  });
  assert.equal(incFirst.admitted, true);
  assert.deepEqual(incFirst.reservation.resources.instances, [
    'lagrange-inc-01-1', 'lagrange-inc-01-2', 'lagrange-inc-01-3', 'lagrange-inc-01-4',
    'lagrange-inc-01-5', 'lagrange-inc-01-6', 'lagrange-inc-01-7', 'lagrange-inc-01-8',
  ]);
  assert.equal(incFirst.reservation.resources.firewallRule, 'lagrange-inc-01-internal');

  const recRes = recordCampaignSpendResources({
    ledgerPath: incompleteLedger,
    reservationId: incFirst.reservation.reservationId,
    firewallRule: 'lagrange-inc-01-internal',
    instances: ['lagrange-inc-01-1'],
    disks: ['lagrange-inc-01-1', 'lagrange-inc-01-1-data'],
    nowMs: BASE_NOW_MS + 5000,
  });
  assert.equal(recRes.recorded, true);
  const tracked = listTrackedCampaignResources({
    ledgerPath: incompleteLedger,
    clusterPrefix: 'lagrange-inc-01',
  });
  assert.equal(tracked.found, true);
  assert.ok(arrayIncludes(tracked.disks, 'lagrange-inc-01-1-data'));

  const incReconciled = reconcileCampaignSpendAllocation({
    ledgerPath: incompleteLedger,
    reservationId: incFirst.reservation.reservationId,
    outcome: 'cleanup-incomplete',
    cleanupVerified: false,
    actualElapsedSeconds: 42,
    note: 'sticky VM remaining',
    nowMs: BASE_NOW_MS + 42_000,
  });
  assert.equal(incReconciled.reconciled, true);
  assert.equal(incReconciled.reservation.actualElapsedSeconds, 42);
  const afterInc = readCampaignSpendLedger(incompleteLedger);
  assert.deepEqual(
    afterInc.plans[multiAttemptBundle.plan.planDigest].activeReservationIds,
    [incFirst.reservation.reservationId],
  );
  assert.deepEqual(
    afterInc.allocations[multiAttemptBundle.plan.campaignAllocationId].activeReservationIds,
    [incFirst.reservation.reservationId],
  );
  assert.deepEqual(
    afterInc.approvals[multiAttemptBundle.approval.approvalId].activeReservationIds,
    [incFirst.reservation.reservationId],
  );
  assert.equal(afterInc.prefixes['lagrange-inc-01'].active, true);

  // Even a new clusterPrefix sharing the same approvalId is blocked while cleanup is unverified.
  const pileOnBundle = buildApprovalBundle({
    manifest,
    clusterPrefix: 'lagrange-inc-02',
    campaignAllocationId: 'alloc-inc-02',
    maxAttempts: 2,
  });
  const pileOn = reserveCampaignSpendAllocation({
    ledgerPath: incompleteLedger,
    ...pileOnBundle,
    approval: {...pileOnBundle.approval, approvalId: multiAttemptBundle.approval.approvalId},
    quota: VALID_QUOTA,
    nowMs: BASE_NOW_MS + 50_000,
  });
  assert.equal(pileOn.admitted, false);
  assert.equal(pileOn.refusalCode, SEVEN_NODE_BUDGET_REFUSAL.CONCURRENT_OR_DUPLICATE_RESERVATION);

  // Once retry teardown verifies cleanup (and omits explicit elapsed seconds), elapsed is derived
  // and all holds are released.
  const retryCleared = reconcileCampaignSpendAllocation({
    ledgerPath: incompleteLedger,
    reservationId: incFirst.reservation.reservationId,
    outcome: 'torn-down',
    cleanupVerified: true,
    nowMs: BASE_NOW_MS + 90_000,
  });
  assert.equal(retryCleared.reservation.actualElapsedSeconds, 90);
  const afterCleared = readCampaignSpendLedger(incompleteLedger);
  assert.deepEqual(afterCleared.plans[multiAttemptBundle.plan.planDigest].activeReservationIds, []);
  assert.deepEqual(
    afterCleared.approvals[multiAttemptBundle.approval.approvalId].activeReservationIds, [],
  );
  assert.equal(afterCleared.prefixes['lagrange-inc-01'].active, false);

  // Reconcile even AFTER approval has expired (unconditional cleanup!)
  const reconciled = reconcileCampaignSpendAllocation({
    ledgerPath,
    reservationId: first.reservation.reservationId,
    outcome: 'torn-down',
    cleanupVerified: true,
    nowMs: Date.parse('2030-01-01T00:00:00Z'),
  });
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.reservation.cleanupVerified, true);

  // Re-running the same 1-attempt approval AFTER teardown -> refused (attempts exhausted!)
  const second = reserveCampaignSpendAllocation({
    ledgerPath,
    ...bundle,
    quota: VALID_QUOTA,
    nowMs: BASE_NOW_MS + 2000,
  });
  assert.equal(second.admitted, false);
  assert.equal(second.refusalCode, SEVEN_NODE_BUDGET_REFUSAL.APPROVAL_ATTEMPTS_EXHAUSTED);

  // Finding 3: mutating or deleting approvalId on an exhausted plan/allocation NEVER resets caps!
  const mutatedId = reserveCampaignSpendAllocation({
    ledgerPath, ...bundle,
    approval: {...bundle.approval, approvalId: 'appr-forged-new-id'},
    quota: VALID_QUOTA, nowMs: BASE_NOW_MS + 3000,
  });
  assert.equal(mutatedId.admitted, false);
  assert.equal(mutatedId.refusalCode, SEVEN_NODE_BUDGET_REFUSAL.APPROVAL_ATTEMPTS_EXHAUSTED);
  const deletedIdApproval = {...bundle.approval};
  delete deletedIdApproval.approvalId;
  const deletedId = reserveCampaignSpendAllocation({
    ledgerPath, ...bundle, approval: deletedIdApproval,
    quota: VALID_QUOTA, nowMs: BASE_NOW_MS + 4000,
  });
  assert.equal(deletedId.admitted, false);
  assert.equal(deletedId.refusalCode, SEVEN_NODE_BUDGET_REFUSAL.APPROVAL_ATTEMPTS_EXHAUSTED);

  // Finding 8: stale .lock from a dead PID is automatically broken without wedging the ledger!
  const staleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-ledger-stale-'));
  t.after(() => fs.rmSync(staleDir, {recursive: true, force: true}));
  const staleLedger = path.join(staleDir, 'spend-ledger.json');
  fs.writeFileSync(`${staleLedger}.lock`, JSON.stringify({pid: 99999999, startedAt: '2026-01-01T00:00:00Z'}));
  const staleRes = reserveCampaignSpendAllocation({
    ledgerPath: staleLedger, ...bundle, quota: VALID_QUOTA, nowMs: BASE_NOW_MS,
  });
  assert.equal(staleRes.admitted, true);

  // Finding 1 & 8: mismatched machineType/disk/vmCount refuses BEFORE reserving (zero attempt burn!)
  const preBurnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-ledger-noburn-'));
  t.after(() => fs.rmSync(preBurnDir, {recursive: true, force: true}));
  const preBurnLedger = path.join(preBurnDir, 'spend-ledger.json');
  const badMachine = reserveCampaignSpendAllocation({
    ledgerPath: preBurnLedger, ...bundle,
    runtimeContext: {...bundle.runtimeContext, requireVmCreateSpec: true, machineType: 'c2-standard-16'},
    quota: VALID_QUOTA, nowMs: BASE_NOW_MS,
  });
  assert.equal(badMachine.admitted, false);
  assert.equal(badMachine.refusalCode, SEVEN_NODE_BUDGET_REFUSAL.PLAN_INTEGRITY_MISMATCH);
  const badDisk = reserveCampaignSpendAllocation({
    ledgerPath: preBurnLedger, ...bundle,
    runtimeContext: {...bundle.runtimeContext, requireVmCreateSpec: true, bootDiskSizeGb: 500},
    quota: VALID_QUOTA, nowMs: BASE_NOW_MS,
  });
  assert.equal(badDisk.admitted, false);
  assert.equal(readCampaignSpendLedger(preBurnLedger).plans[bundle.plan.planDigest], undefined);

  // Concurrent multi-process race on gcp-spend-admission.mjs: EXACTLY ONE succeeds (real wall clock, no --now-ms!)
  const raceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-ledger-race-'));
  t.after(() => fs.rmSync(raceDir, {recursive: true, force: true}));
  const raceBundle = buildApprovalBundle({
    manifest,
    clusterPrefix: 'lagrange-race-01',
    campaignAllocationId: 'alloc-race-01',
    maxAttempts: 1,
    expiresAt: FUTURE_EXPIRES_AT,
  });
  const files = writeBundleFiles(raceDir, raceBundle);
  // Finding 2: --now-ms is rejected as an unknown argument!
  const rejectedClock = spawnSync(process.execPath, [
    ADMISSION_CLI, '--admit', '--now-ms', String(BASE_NOW_MS),
  ], {encoding: 'utf8'});
  assert.equal(rejectedClock.status, 2);
  assert.match(rejectedClock.stderr, /unknown or incomplete argument --now-ms/u);

  const spawnAdmit = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [
      ADMISSION_CLI, '--admit',
      '--approval-file', files.approvalFile, '--plan-file', files.planFile,
      '--manifest-file', files.manifestFile, '--quota-file', files.quotaFile,
      '--ledger-file', files.ledgerFile,
      '--project', raceBundle.runtimeContext.project, '--account', raceBundle.runtimeContext.account,
      '--zone', raceBundle.runtimeContext.zone, '--cluster-prefix', raceBundle.runtimeContext.clusterPrefix,
      '--machine-type', raceBundle.plan.machineType,
      '--boot-disk-size', `${raceBundle.plan.topology.bootDiskSizeGb}GB`,
      '--boot-disk-type', raceBundle.plan.topology.bootDiskType,
      '--vm-count', String(raceBundle.plan.topology.totalClusterVmCount),
      '--vm-max-run-duration-seconds',
      String(raceBundle.plan.providerLifetimeContract.vmMaxRunDurationSeconds),
    ], {encoding: 'utf8'});
    child.on('close', (code) => resolve(code));
  });
  const codes = await Promise.all([spawnAdmit(), spawnAdmit(), spawnAdmit()]);
  assert.equal(arrayFilter(codes, (c) => c === 0).length, 1, `codes=${JSON.stringify(codes)}`);
  assert.equal(arrayFilter(codes, (c) => c === 2).length, 2, `codes=${JSON.stringify(codes)}`);
  const finalLedger = readCampaignSpendLedger(files.ledgerFile);
  assert.equal(finalLedger.plans[raceBundle.plan.planDigest].attemptsUsed, 1);
  assert.equal(finalLedger.allocations[raceBundle.plan.campaignAllocationId].attemptsUsed, 1);
});

test('3b. gcp-spend-admission.mjs --reconcile enforces strict --cleanup-verified, fails closed ' +
  'on missing --reservation-id, and stale replay preserves newer prefix hold and never downgrades ' +
  'verified custody', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-reconcile-strict-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const ledgerPath = path.join(dir, 'spend-ledger.json');
  const manifest = buildComparativeCampaignManifest({
    campaignId: 'camp-reconcile-strict',
    profile: COMPARATIVE_SMOKE_PROFILE,
    targets: ['lagrange'],
  });
  const sharedPrefix = 'lagrange-shared-reconcile';
  const bundle1 = buildApprovalBundle({
    manifest,
    clusterPrefix: sharedPrefix,
    campaignAllocationId: 'alloc-reconcile-1',
    maxAttempts: 2,
    expiresAt: FUTURE_EXPIRES_AT,
  });
  bundle1.approval = {
    ...bundle1.approval,
    approvedMaxUsd: bundle1.approval.approvedMaxUsd * 3,
    approvedMaxVmHours: bundle1.approval.approvedMaxVmHours * 3,
  };
  const r1 = reserveCampaignSpendAllocation({
    ledgerPath, ...bundle1, quota: VALID_QUOTA, nowMs: BASE_NOW_MS,
  });
  assert.equal(r1.admitted, true);
  const r1Id = r1.reservation.reservationId;

  // F1: strict --cleanup-verified validation (only exact "true" or "false" accepted).
  for (const badArgs of [
    ['--cleanup-verified', 'bogus'],
    ['--cleanup-verified', 'FALSE'],
    [],
  ]) {
    const res = spawnSync(process.execPath, [
      ADMISSION_CLI, '--reconcile',
      '--ledger-file', ledgerPath,
      '--reservation-id', r1Id,
      ...badArgs,
    ], {encoding: 'utf8'});
    assert.equal(res.status, 2,
      `expected usage exit 2 for ${JSON.stringify(badArgs)}: ${res.stderr}`);
    assert.match(res.stderr, /--cleanup-verified must be explicitly "true" or "false"/u);
  }

  // F1: explicit --reservation-id that does not exist must exit non-zero (1).
  const missingRes = spawnSync(process.execPath, [
    ADMISSION_CLI, '--reconcile',
    '--ledger-file', ledgerPath,
    '--reservation-id', 'does-not-exist',
    '--cleanup-verified', 'true',
  ], {encoding: 'utf8'});
  assert.equal(missingRes.status, 1, missingRes.stderr);
  assert.match(missingRes.stderr, /could not reconcile spend reservation does-not-exist/u);

  // Cleanly verify R1, then verify stale cleanupVerified=false replay cannot downgrade R1.
  const r1Done = reconcileCampaignSpendAllocation({
    ledgerPath, reservationId: r1Id, outcome: 'torn-down', cleanupVerified: true,
    nowMs: BASE_NOW_MS + 1000,
  });
  assert.equal(r1Done.reconciled, true);
  assert.equal(readCampaignSpendLedger(ledgerPath).prefixes[sharedPrefix].active, false);

  const downgradeAttempt = reconcileCampaignSpendAllocation({
    ledgerPath, reservationId: r1Id, outcome: 'cleanup-incomplete', cleanupVerified: false,
    nowMs: BASE_NOW_MS + 1500,
  });
  assert.equal(downgradeAttempt.reconciled, false);
  assert.equal(downgradeAttempt.reason, 'already_verified_immutable');
  assert.equal(readCampaignSpendLedger(ledgerPath).reservations[r1Id].cleanupVerified, true);

  const downgradeCli = spawnSync(process.execPath, [
    ADMISSION_CLI, '--reconcile',
    '--ledger-file', ledgerPath,
    '--reservation-id', r1Id,
    '--outcome', 'cleanup-incomplete',
    '--cleanup-verified', 'false',
  ], {encoding: 'utf8'});
  assert.equal(downgradeCli.status, 1, downgradeCli.stderr);
  assert.match(downgradeCli.stderr, /already_verified_immutable/u);

  // F2: R2 takes over sharedPrefix; stale verified replay for R1 MUST NOT clear R2's hold.
  const r2 = reserveCampaignSpendAllocation({
    ledgerPath, ...bundle1, quota: VALID_QUOTA, nowMs: BASE_NOW_MS + 2000,
  });
  assert.equal(r2.admitted, true, r2.reason);
  const r2Id = r2.reservation.reservationId;
  assert.equal(readCampaignSpendLedger(ledgerPath).prefixes[sharedPrefix].active, true);
  assert.equal(readCampaignSpendLedger(ledgerPath).prefixes[sharedPrefix].lastReservationId, r2Id);

  const staleReplay = reconcileCampaignSpendAllocation({
    ledgerPath, reservationId: r1Id, outcome: 'torn-down', cleanupVerified: true,
    nowMs: BASE_NOW_MS + 3000,
  });
  assert.equal(staleReplay.reconciled, true);
  const afterReplay = readCampaignSpendLedger(ledgerPath);
  assert.equal(afterReplay.prefixes[sharedPrefix].active, true,
    'stale R1 replay must not clobber R2 active prefix hold');
  assert.equal(afterReplay.prefixes[sharedPrefix].lastReservationId, r2Id);
});

const PARTIAL_CREATE_GCLOUD = buildStrictGcloudMockScript({account: ACTIVE_ACCOUNT});

test('4. provision-gcp.sh partial-create & readback-failure trigger scoped cleanup preserving unrelated resources; expired approval never blocks --teardown', (t) => {
  const manifest = buildComparativeCampaignManifest({
    campaignId: 'camp-partial-1',
    profile: COMPARATIVE_SMOKE_PROFILE,
    targets: ['lagrange'],
  });
  const runScenario = ({
    flags = [], extraArgs = [], extraEnv = {}, seedInstances = [], seedFw = {},
    expiresAt = FUTURE_EXPIRES_AT,
  }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provision-partial-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const bin = path.join(dir, 'bin');
    const state = path.join(dir, 'state');
    fs.mkdirSync(bin, {recursive: true});
    seedGcloudState(state, {instances: seedInstances, firewall: seedFw, flags});
    fs.writeFileSync(path.join(bin, 'gcloud'), PARTIAL_CREATE_GCLOUD, {mode: 0o755});
    const key = path.join(dir, 'bench.pub');
    fs.writeFileSync(key, 'ssh-ed25519 AAAAC3Nza bench@controller\n');
    const bundle = buildApprovalBundle({
      manifest, project: 'bench-project', zone: 'europe-north1-a',
      clusterPrefix: 'lagrange-part', campaignAllocationId: 'alloc-part-1',
      vmMaxRunDurationSeconds: 3600, expiresAt,
    });
    const files = writeBundleFiles(dir, bundle);
    const res = spawnSync(BASH, [PROVISION_SCRIPT, ...extraArgs], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`, HOME: dir, GCLOUD_STATE: state,
        PROJECT_ID: 'bench-project', ZONE: 'europe-north1-a',
        CLUSTER_PREFIX: 'lagrange-part', CLUSTER_VM_COUNT: '4',
        SSH_USER: 'bench', SSH_PUBLIC_KEY_FILE: key, VM_MAX_RUN_DURATION_SECONDS: '3600',
        GCP_SPEND_APPROVAL_FILE: files.approvalFile, GCP_SPEND_PLAN_FILE: files.planFile,
        GCP_SPEND_MANIFEST_FILE: files.manifestFile, GCP_SPEND_QUOTA_FILE: files.quotaFile,
        GCP_SPEND_LEDGER_FILE: files.ledgerFile, ...extraEnv,
      },
    });
    return {
      status: res.status, stdout: res.stdout, stderr: res.stderr,
      instances: fs.readdirSync(path.join(state, 'instances')).sort(),
      firewall: fs.readdirSync(path.join(state, 'firewall')).sort(),
      ledger: readCampaignSpendLedger(files.ledgerFile),
      calls: fs.existsSync(path.join(state, 'log')) ?
        stringSplit(stringTrim(fs.readFileSync(path.join(state, 'log'), 'utf8')), '\n') : [],
    };
  };

  // Partial creation failure: firewall created, VMs 1-2 created, VM 3 fails -> scoped cleanup deletes ONLY lagrange-part-*
  const partial = runScenario({
    flags: ['fail-create-after-2'],
    seedInstances: ['unrelated-prod-vm-1'],
    seedFw: {'unrelated-prod-fw': 'keep'},
  });
  assert.notEqual(partial.status, 0);
  assert.deepEqual(partial.instances, ['unrelated-prod-vm-1']);
  assert.deepEqual(partial.firewall, ['unrelated-prod-fw']);
  assert.equal(partial.ledger.prefixes['lagrange-part'].active, false);

  // Bad post-create readback (STOP + autoDelete=false) -> fails & cleans up created VMs and firewall!
  const badReadback = runScenario({
    flags: ['bad-readback'],
    seedInstances: ['unrelated-prod-vm-1'],
    seedFw: {'unrelated-prod-fw': 'keep'},
  });
  assert.notEqual(badReadback.status, 0);
  assert.match(badReadback.stderr, /readback/u);
  assert.deepEqual(badReadback.instances, ['unrelated-prod-vm-1']);
  assert.deepEqual(badReadback.firewall, ['unrelated-prod-fw']);

  // Single-describe-per-VM batched readback + backward-compatible single-instance --verify-readback
  const okCreate = runScenario({});
  assert.equal(okCreate.status, 0, okCreate.stderr);
  const descCalls = arrayFilter(okCreate.calls, (c) => /^gcloud compute instances describe /u.test(c));
  assert.equal(descCalls.length, 4);
  const singleJson = JSON.stringify({name: 'lagrange-part-1', disks: [{boot: true, autoDelete: true}],
    scheduling: {maxRunDuration: {seconds: '3600'}, instanceTerminationAction: 'DELETE'}});
  const verifySingle = (expected) => spawnSync(process.execPath, [ADMISSION_CLI, '--verify-readback',
    '--expected-max-run-duration-seconds', '3600', '--expected-instance', expected,
    '--readback-json', singleJson], {encoding: 'utf8'});
  const singleOk = verifySingle('lagrange-part-1');
  assert.equal(singleOk.status, 0, singleOk.stderr);
  assert.equal(JSON.parse(singleOk.stdout).verified, true);
  const singleBad = verifySingle('lagrange-part-2');
  assert.ok(singleBad.status === 1 && /readback instance name/u.test(singleBad.stderr));

  // Finding 1 & 9: mismatched MACHINE_TYPE or invalid CLUSTER_PREFIX refused BEFORE any gcloud call (zero attempt burn!)
  const wrongMachine = runScenario({extraEnv: {MACHINE_TYPE: 'c2-standard-16'}});
  assert.equal(wrongMachine.status, 2);
  assert.match(wrongMachine.stderr, /refused_plan_integrity_mismatch/u);
  assert.equal(arraySome(wrongMachine.calls, (c) => / create /u.test(c)), false);
  assert.deepEqual(wrongMachine.ledger.reservations, {});

  const badPrefix = runScenario({extraEnv: {CLUSTER_PREFIX: 'BAD_PREFIX!'}});
  assert.equal(badPrefix.status, 2);
  assert.match(badPrefix.stderr, /CLUSTER_PREFIX must match/u);
  assert.equal(badPrefix.calls.length, 0);

  // Expired approval (real wall clock, no clock override!) refuses create BEFORE any firewall/instance create call
  const expired = runScenario({expiresAt: PAST_EXPIRES_AT});
  assert.equal(expired.status, 2);
  assert.match(expired.stderr, /refused_approval_expired/u);
  assert.equal(arraySome(expired.calls, (c) => / create /u.test(c)), false);

  // Expired / missing approval NEVER blocks --teardown
  const teardown = runScenario({
    extraArgs: ['--teardown'],
    extraEnv: {
      GCP_SPEND_APPROVAL_FILE: '/nonexistent/expired-approval.json',
      VM_MAX_RUN_DURATION_SECONDS: '',
    },
    seedInstances: ['lagrange-part-1', 'lagrange-part-4', 'unrelated-prod-vm-1'],
    seedFw: {'lagrange-part-internal': 'rule', 'unrelated-prod-fw': 'keep'},
  });
  assert.equal(teardown.status, 0, teardown.stderr);
  assert.deepEqual(teardown.instances, ['unrelated-prod-vm-1']);
  assert.deepEqual(teardown.firewall, ['unrelated-prod-fw']);
});

test('5. GCPProvisioner and gcp-run-orchestration require spend custody and surface destroy closure failures unconditionally', async () => {
  const prevAuth = process.env.LAGRANGE_AUTHORIZE_CLOUD_PROJECT;
  process.env.LAGRANGE_AUTHORIZE_CLOUD_PROJECT = 'bench-project';
  try {
    await assert.rejects(
      () => provisionGcpDockerHosts({
        gcp: {project: 'bench-project', maxRunDurationSeconds: 3600},
      }, false),
      /refused_missing_operator_approval/u,
    );
  } finally {
    if (prevAuth === undefined) delete process.env.LAGRANGE_AUTHORIZE_CLOUD_PROJECT;
    else process.env.LAGRANGE_AUTHORIZE_CLOUD_PROJECT = prevAuth;
  }

  // teardownGcpProvisioner surfaces destroy failure instead of silently swallowing
  const provisioner = new GCPProvisioner({
    project: 'bench-project',
    maxRunDurationSeconds: 3600,
  });
  provisioner._stack = {
    async destroy() {
      throw new Error('simulated GCP delete API timeout');
    },
  };
  await assert.rejects(
    () => teardownGcpProvisioner(provisioner, false),
    (err) => err.closureIncomplete === true && err.mayStillBeBilled === true &&
      /simulated GCP delete API timeout/u.test(err.message),
  );
});

function buildSloCapacityRun({
  campaignId,
  targetId = 'lagrange',
  offeredRatePerSec,
  repetition,
  latencyMs = 10,
  queueDelayMs = 0,
  drainOverrunMs = 10,
  errorCount = 0,
  slo = {p99Ms: 100, maxErrorRate: 0.01},
}) {
  const run = buildFixtureRun({
    campaignId,
    targetId,
    subkind: 'main',
    offeredRatePerSec,
    repetition,
    latencyMs,
    requestCount: 120,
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
  run.observations.window.drainOverrunMs = drainOverrunMs;
  run.observations.window.drainMs = run.observations.window.scheduledMs + drainOverrunMs;
  return sealFixtureRun(run);
}

test('6. SLO-eligible sustainable throughput (lower_bound, bounded_ceiling, no_eligible_rate) + queueDelay/errorRate metrics', () => {
  const claim = {
    claimKey: 'lagrange/scenarioA/main',
    claimKind: CLAIM_KIND.THROUGHPUT,
    targetId: 'lagrange',
    scenario: 'scenarioA',
    subkind: 'main',
    minDistinctHosts: 3,
    forensicReceiptIds: [],
  };
  const header = buildFixtureHeader({campaignId: 'camp-slo', targetIds: ['lagrange']});
  const file = 'data/tidb-comparison/raw-observations.ndjson';

  // Case A: lower_bound (both rates 20 & 50 pass SLO + bounded queue/drain)
  const lowerRuns = [
    buildSloCapacityRun({campaignId: 'camp-slo', offeredRatePerSec: 20, repetition: 1, latencyMs: 25, queueDelayMs: 5}),
    buildSloCapacityRun({campaignId: 'camp-slo', offeredRatePerSec: 20, repetition: 2, latencyMs: 30, queueDelayMs: 6}),
    buildSloCapacityRun({campaignId: 'camp-slo', offeredRatePerSec: 50, repetition: 1, latencyMs: 45, queueDelayMs: 10}),
    buildSloCapacityRun({campaignId: 'camp-slo', offeredRatePerSec: 50, repetition: 2, latencyMs: 50, queueDelayMs: 12}),
  ];
  const sampleMetrics = deriveRunMetrics(lowerRuns[0]);
  assert.equal(sampleMetrics.errorRate, 0);
  assert.equal(sampleMetrics.queueDelayMs.p99, 5);
  assert.equal(sampleMetrics.throughput.offeredPerSec, 20);
  assert.ok(sampleMetrics.achievedToOfferedRatio > 0);
  const lowerCell = admitClaim({
    claim,
    runs: arrayMap(lowerRuns, (run) => ({file, run})),
    campaignHeaders: new Map([['camp-slo', header]]),
  });
  assert.equal(lowerCell.status, CLAIM_CELL_STATUS.VALID_OBSERVED);
  assert.equal(lowerCell.metrics.capacity.capacityBoundKind, CAPACITY_BOUND_KIND.LOWER_BOUND);
  assert.equal(lowerCell.metrics.capacity.sloEligible.offeredRatePerSec, 50);

  // Case B: bounded_ceiling (rate 20 passes, rate 50 exceeds p99 SLO)
  const ceilingRuns = [
    buildSloCapacityRun({campaignId: 'camp-slo', offeredRatePerSec: 20, repetition: 1, latencyMs: 25}),
    buildSloCapacityRun({campaignId: 'camp-slo', offeredRatePerSec: 20, repetition: 2, latencyMs: 30}),
    buildSloCapacityRun({campaignId: 'camp-slo', offeredRatePerSec: 50, repetition: 1, latencyMs: 250}),
    buildSloCapacityRun({campaignId: 'camp-slo', offeredRatePerSec: 50, repetition: 2, latencyMs: 260}),
  ];
  const ceilingCell = admitClaim({
    claim,
    runs: arrayMap(ceilingRuns, (run) => ({file, run})),
    campaignHeaders: new Map([['camp-slo', header]]),
  });
  assert.equal(ceilingCell.status, CLAIM_CELL_STATUS.VALID_OBSERVED);
  assert.equal(ceilingCell.metrics.capacity.capacityBoundKind, CAPACITY_BOUND_KIND.BOUNDED_CEILING);
  assert.equal(ceilingCell.metrics.capacity.sloEligible.offeredRatePerSec, 20);
  assert.equal(ceilingCell.metrics.capacity.sloEvaluation.firstFailingHigherRatePerSec, 50);

  // Case C: no_eligible_rate (all tested rates miss SLO; observed metrics stay visible!)
  const noEligibleRuns = [
    buildSloCapacityRun({campaignId: 'camp-slo', offeredRatePerSec: 20, repetition: 1, latencyMs: 180, errorCount: 6}),
    buildSloCapacityRun({campaignId: 'camp-slo', offeredRatePerSec: 20, repetition: 2, latencyMs: 190, errorCount: 6}),
  ];
  const noEligibleCell = admitClaim({
    claim,
    runs: arrayMap(noEligibleRuns, (run) => ({file, run})),
    campaignHeaders: new Map([['camp-slo', header]]),
  });
  assert.equal(noEligibleCell.status, CLAIM_CELL_STATUS.VALID_OBSERVED);
  assert.equal(
    noEligibleCell.metrics.capacity.capacityBoundKind,
    CAPACITY_BOUND_KIND.NO_ELIGIBLE_RATE,
  );
  assert.equal(noEligibleCell.metrics.capacity.sloEligible, null);
  assert.equal(noEligibleCell.metrics.runs[0].latencyMs.p99, 180);
  assert.equal(noEligibleCell.metrics.runs[0].errorRate, 0.05);
});

test('7. cohort coexistence preserves valid older campaigns, exposes newestAttempted vs lastCompleteComparable, checks cross-arm comparability, preserves J13, and stops auto-supersession', (t) => {
  const claim = {
    claimKey: 'lagrange/scenarioA/main',
    claimKind: CLAIM_KIND.THROUGHPUT,
    targetId: 'lagrange',
    scenario: 'scenarioA',
    subkind: 'main',
    minDistinctHosts: 3,
    forensicReceiptIds: [],
  };
  const file = 'data/tidb-comparison/raw-observations.ndjson';
  const h1 = {...buildFixtureHeader({campaignId: 'camp-01', targetIds: ['lagrange', 'tidb-tikv']}),
    startedAt: '2026-11-28T10:00:00.000Z'};
  const h2 = {...buildFixtureHeader({campaignId: 'camp-02', targetIds: ['lagrange', 'tidb-tikv']}),
    startedAt: '2026-11-29T10:00:00.000Z'};
  const h3 = {...buildFixtureHeader({campaignId: 'camp-03-partial', targetIds: ['lagrange', 'tidb-tikv']}),
    startedAt: '2026-11-30T10:00:00.000Z'};

  // Camp 1: faster latency (10ms), complete across both arms
  const camp1All = [
    buildSloCapacityRun({campaignId: 'camp-01', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1, latencyMs: 10}),
    buildSloCapacityRun({campaignId: 'camp-01', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 2, latencyMs: 10}),
    buildSloCapacityRun({campaignId: 'camp-01', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1, latencyMs: 12}),
    buildSloCapacityRun({campaignId: 'camp-01', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 2, latencyMs: 12}),
  ];
  // Camp 2: slower latency (40ms) but newer and complete across both arms (never cherry-pick fastest!)
  const camp2All = [
    buildSloCapacityRun({campaignId: 'camp-02', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1, latencyMs: 40}),
    buildSloCapacityRun({campaignId: 'camp-02', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 2, latencyMs: 40}),
    buildSloCapacityRun({campaignId: 'camp-02', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1, latencyMs: 42}),
    buildSloCapacityRun({campaignId: 'camp-02', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 2, latencyMs: 42}),
  ];
  // Camp 3: newest attempted, partial (only 1 rep on lagrange, missing tidb-tikv arm!)
  const camp3All = [
    buildSloCapacityRun({campaignId: 'camp-03-partial', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1, latencyMs: 5}),
  ];

  const allEntries = arrayMap([...camp1All, ...camp2All, ...camp3All], (run) => ({file, run}));
  const headers = new Map([['camp-01', h1], ['camp-02', h2], ['camp-03-partial', h3]]);

  const coexisting = admitClaimCohorts({
    claim,
    runs: allEntries,
    campaignHeaders: headers,
    allCampaignRuns: allEntries,
  });
  assert.equal(coexisting.cohorts.length, 3);
  assert.equal(coexisting.cohorts[0].cell.status, CLAIM_CELL_STATUS.VALID_OBSERVED);
  assert.equal(coexisting.cohorts[1].cell.status, CLAIM_CELL_STATUS.VALID_OBSERVED);
  // Newest attempted is camp-03-partial (never hidden!)
  assert.equal(coexisting.newestAttemptedCohort.campaignId, 'camp-03-partial');
  assert.equal(coexisting.newestAttemptedCohort.completeComparable, false);
  // Last complete comparable is camp-02 (chronologically newest complete, NOT camp-01 even though camp-01 had lower latency!)
  assert.equal(coexisting.lastCompleteComparableCohort.campaignId, 'camp-02');
  assert.equal(coexisting.lastCompleteComparableCohort.cell.metrics.runs[0].latencyMs.p99, 40);

  // Cross-arm comparability detects missing arm or rate mismatch
  const compOk = verifyCrossArmCohortComparability({
    campaignId: 'camp-02',
    runs: allEntries,
    expectedTargets: ['lagrange', 'tidb-tikv'],
  });
  assert.equal(compOk.comparable, true);
  const compMissingArm = verifyCrossArmCohortComparability({
    campaignId: 'camp-03-partial',
    runs: allEntries,
    expectedTargets: ['lagrange', 'tidb-tikv'],
  });
  assert.equal(compMissingArm.comparable, false);
  assert.ok(arrayIncludes(compMissingArm.reasons, 'arm_membership_mismatch'));

  // J13 preserved: mixed campaigns inside a single cohort selection STILL fire MIXED_CAMPAIGN
  const mixedSetReasons = checkRunSet([
    {file, run: camp1All[0]},
    {file, run: camp2All[0]},
  ]);
  assert.ok(arrayIncludes(mixedSetReasons, ADMISSION_REASON.MIXED_CAMPAIGN));

  // Finding 4: production raw-observation-store path preserves coexisting campaigns without MIXED_CAMPAIGN
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'supersede-coexist-'));
  t.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));
  writeFixtureRoot(tmpRoot, {rawRecords: [h1, ...camp1All, h2, ...camp2All, h3, ...camp3All]});
  const admitted = deriveAdmittedMeasurementsFromRawObservations(tmpRoot);
  const lagrangeCell = arrayFind(admitted.cells, (c) => c.claimKey === 'lagrange/scenarioA/main');
  assert.equal(lagrangeCell.status, CLAIM_CELL_STATUS.VALID_OBSERVED);
  assert.equal(lagrangeCell.cohorts.length, 3);
  assert.equal(lagrangeCell.newestAttemptedCohort.campaignId, 'camp-03-partial');
  assert.equal(lagrangeCell.lastCompleteComparableCohort.campaignId, 'camp-02');

  // Finding 5: verifyCrossArmCohortComparability rejects single-arm, dirty 2nd run, failed arm, smoke, and invalidated runs
  const singleArmNoHeader = verifyCrossArmCohortComparability({
    campaignId: 'camp-03-partial', runs: allEntries,
  });
  assert.equal(singleArmNoHeader.comparable, false);
  assert.ok(arrayIncludes(singleArmNoHeader.reasons, 'insufficient_arms_for_comparison'));

  const dirtyRun2 = buildSloCapacityRun({
    campaignId: 'camp-dirty', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 2,
  });
  dirtyRun2.identity.harness.checkoutDirty = true;
  const dirtyComp = verifyCrossArmCohortComparability({
    campaignId: 'camp-dirty',
    runs: [
      buildSloCapacityRun({campaignId: 'camp-dirty', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1}),
      dirtyRun2,
      buildSloCapacityRun({campaignId: 'camp-dirty', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1}),
      buildSloCapacityRun({campaignId: 'camp-dirty', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 2}),
    ],
  });
  assert.equal(dirtyComp.comparable, false);
  assert.ok(arrayIncludes(dirtyComp.reasons, 'profile_or_identity_mismatch'));

  const failedArmRun = buildSloCapacityRun({
    campaignId: 'camp-fail-arm', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1,
  });
  failedArmRun.observations.runStatus = 'setup_failed';
  const failedArmComp = verifyCrossArmCohortComparability({
    campaignId: 'camp-fail-arm',
    runs: [
      buildSloCapacityRun({campaignId: 'camp-fail-arm', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1}),
      failedArmRun,
    ],
  });
  assert.equal(failedArmComp.comparable, false);
  assert.ok(arrayIncludes(failedArmComp.reasons, 'arm_run_not_completed'));

  const smokeRunA = buildFixtureRun({campaignId: 'camp-smoke', targetId: 'lagrange', subkind: 'smoke', repetition: 1});
  const smokeRunB = buildFixtureRun({campaignId: 'camp-smoke', targetId: 'tidb-tikv', subkind: 'smoke', repetition: 1});
  const smokeComp = verifyCrossArmCohortComparability({
    campaignId: 'camp-smoke', runs: [smokeRunA, smokeRunB],
  });
  assert.equal(smokeComp.comparable, false);
  assert.ok(arrayIncludes(smokeComp.reasons, 'non_comparable_profile_class'));

  const invComp = verifyCrossArmCohortComparability({
    campaignId: 'camp-02', runs: allEntries,
    invalidatedRunIds: [camp2All[2].runId, camp2All[3].runId],
  });
  assert.equal(invComp.comparable, false);
  assert.ok(arrayIncludes(invComp.reasons, 'insufficient_arms_for_comparison'));

  // B1 regression: mixed-host paired campaign (lagrange 3-host + pg-single-primary 1-host,
  // with requiredVersion/requiredRevision on lagrange claim) passes completeComparable=true!
  const hMixed = buildFixtureHeader({
    campaignId: 'camp-mixed-hosts', targetIds: ['lagrange', 'pg-single-primary'],
    startedAt: '2026-11-30T15:00:00Z',
  });
  const mixedLagrange = [
    buildSloCapacityRun({campaignId: 'camp-mixed-hosts', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1}),
    buildSloCapacityRun({campaignId: 'camp-mixed-hosts', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 2}),
  ];
  const mixedPg = [
    buildSloCapacityRun({campaignId: 'camp-mixed-hosts', targetId: 'pg-single-primary', offeredRatePerSec: 20, repetition: 1}),
    buildSloCapacityRun({campaignId: 'camp-mixed-hosts', targetId: 'pg-single-primary', offeredRatePerSec: 20, repetition: 2}),
  ];
  const mixedEntries = arrayMap([...mixedLagrange, ...mixedPg], (run) => ({file, run}));
  const mixedClaim = {
    ...claim,
    requiredVersion: mixedLagrange[0].identity.products[0].version,
    requiredRevision: mixedLagrange[0].identity.products[0].gitCommit,
  };
  const mixedCohorts = admitClaimCohorts({
    claim: mixedClaim,
    runs: mixedEntries,
    campaignHeaders: new Map([['camp-mixed-hosts', hMixed]]),
    allCampaignRuns: mixedEntries,
  });
  assert.equal(mixedCohorts.cohorts.length, 1);
  assert.equal(mixedCohorts.cohorts[0].completeComparable, true);
  assert.equal(mixedCohorts.cohorts[0].crossArmComparability.comparable, true);

  // B1 regression: comparator arm with INSUFFICIENT_SAMPLES (only 1 rep) fails comparability!
  const hInsuff = buildFixtureHeader({
    campaignId: 'camp-insuff-arm', targetIds: ['lagrange', 'pg-single-primary'],
    startedAt: '2026-11-30T16:00:00Z',
  });
  const insuffEntries = arrayMap([
    buildSloCapacityRun({campaignId: 'camp-insuff-arm', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1}),
    buildSloCapacityRun({campaignId: 'camp-insuff-arm', targetId: 'pg-single-primary', offeredRatePerSec: 20, repetition: 1}),
  ], (run) => ({file, run}));
  const insuffCohorts = admitClaimCohorts({
    claim,
    runs: insuffEntries,
    campaignHeaders: new Map([['camp-insuff-arm', hInsuff]]),
    allCampaignRuns: insuffEntries,
  });
  assert.equal(insuffCohorts.cohorts[0].completeComparable, false);
  assert.equal(insuffCohorts.cohorts[0].crossArmComparability.comparable, false);
  assert.ok(arrayIncludes(
    insuffCohorts.cohorts[0].crossArmComparability.reasons,
    'comparator_arm_not_admitted',
  ));

  // supersedePriorCampaignRuns no longer auto-invalidates valid older campaigns
  const autoResult = supersedePriorCampaignRuns(tmpRoot, 'camp-02');
  assert.equal(autoResult.skippedReason, 'auto_supersession_disabled');
  assert.deepEqual(autoResult.supersededRunIds, []);
  const explicitResult = supersedePriorCampaignRuns(tmpRoot, 'camp-02', {
    explicit: true,
    targetRunIds: [camp1All[0].runId],
    note: 'explicitly replaced invalid run',
  });
  assert.deepEqual(explicitResult.supersededRunIds, [camp1All[0].runId]);
});

test('7b. R17 Scenario B cross-arm comparability admits semanticGate: null with verified scenarioBVerification and refuses failed/unverified or spoofed Scenario A runs', () => {
  const buildScenarioBArmRun = ({
    campaignId, targetId, repetition, verificationStatus, subkind = 'fan-out',
  }) => {
    const run = buildSloCapacityRun({
      campaignId, targetId, offeredRatePerSec: 20, repetition, latencyMs: 18,
    });
    run.scenario = 'scenarioB';
    run.subkind = subkind;
    run.correctness = {
      semanticGate: null,
      scenarioBVerification: verificationStatus === null ? null : {status: verificationStatus},
    };
    return sealFixtureRun(run);
  };

  // Paired Scenario B capacity cohort with semanticGate: null + verified scenarioBVerification
  const verifiedRuns = [
    buildScenarioBArmRun({
      campaignId: 'camp-sb-ok', targetId: 'lagrange', repetition: 1, verificationStatus: 'verified',
    }),
    buildScenarioBArmRun({
      campaignId: 'camp-sb-ok', targetId: 'lagrange', repetition: 2, verificationStatus: 'verified',
    }),
    buildScenarioBArmRun({
      campaignId: 'camp-sb-ok', targetId: 'tidb-tikv', repetition: 1,
      verificationStatus: 'verified',
    }),
    buildScenarioBArmRun({
      campaignId: 'camp-sb-ok', targetId: 'tidb-tikv', repetition: 2,
      verificationStatus: 'verified',
    }),
  ];
  const compOk = verifyCrossArmCohortComparability({
    campaignId: 'camp-sb-ok',
    runs: verifiedRuns,
    expectedTargets: ['lagrange', 'tidb-tikv'],
  });
  assert.equal(compOk.comparable, true);
  assert.deepEqual(compOk.reasons, []);

  // Failed scenarioBVerification on one arm is refused fail-closed
  const failedRuns = [
    buildScenarioBArmRun({
      campaignId: 'camp-sb-fail', targetId: 'lagrange', repetition: 1,
      verificationStatus: 'verified',
    }),
    buildScenarioBArmRun({
      campaignId: 'camp-sb-fail', targetId: 'tidb-tikv', repetition: 1,
      verificationStatus: 'failed',
    }),
  ];
  const compFailed = verifyCrossArmCohortComparability({
    campaignId: 'camp-sb-fail',
    runs: failedRuns,
    expectedTargets: ['lagrange', 'tidb-tikv'],
  });
  assert.equal(compFailed.comparable, false);
  assert.ok(arrayIncludes(compFailed.reasons, 'arm_scenario_b_verification_not_verified'));

  // Missing scenarioBVerification on a Scenario B run is also refused
  const missingVerComp = verifyCrossArmCohortComparability({
    campaignId: 'camp-sb-missing',
    runs: [
      buildScenarioBArmRun({
        campaignId: 'camp-sb-missing', targetId: 'lagrange', repetition: 1,
        verificationStatus: 'verified',
      }),
      buildScenarioBArmRun({
        campaignId: 'camp-sb-missing', targetId: 'tidb-tikv', repetition: 1,
        verificationStatus: null,
      }),
    ],
  });
  assert.equal(missingVerComp.comparable, false);
  assert.ok(arrayIncludes(missingVerComp.reasons, 'arm_scenario_b_verification_not_verified'));

  // Scenario A run cannot bypass semanticGate by attaching scenarioBVerification
  const spoofedScenarioA = buildSloCapacityRun({
    campaignId: 'camp-sa-spoof', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1,
  });
  spoofedScenarioA.correctness = {
    semanticGate: null,
    scenarioBVerification: {status: 'verified'},
  };
  const spoofedComp = verifyCrossArmCohortComparability({
    campaignId: 'camp-sa-spoof',
    runs: [
      buildSloCapacityRun({
        campaignId: 'camp-sa-spoof', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1,
      }),
      sealFixtureRun(spoofedScenarioA),
    ],
  });
  assert.equal(spoofedComp.comparable, false);
  assert.ok(arrayIncludes(spoofedComp.reasons, 'arm_semantic_gate_not_passed'));

  // Adversarial (a): missing/empty scenario + spoofed scenarioBVerification -> refused
  for (const invalidScenario of [undefined, null, '', 'scenarioC']) {
    const missingScenarioRun = buildScenarioBArmRun({
      campaignId: 'camp-missing-scen', targetId: 'tidb-tikv', repetition: 1,
      verificationStatus: 'verified',
    });
    if (invalidScenario === undefined) delete missingScenarioRun.scenario;
    else missingScenarioRun.scenario = invalidScenario;
    const missingScenarioComp = verifyCrossArmCohortComparability({
      campaignId: 'camp-missing-scen',
      runs: [
        buildScenarioBArmRun({
          campaignId: 'camp-missing-scen', targetId: 'lagrange', repetition: 1,
          verificationStatus: 'verified',
        }),
        missingScenarioRun,
      ],
    });
    assert.equal(missingScenarioComp.comparable, false, String(invalidScenario));
    assert.ok(
      arrayIncludes(missingScenarioComp.reasons, 'arm_scenario_invalid'),
      String(invalidScenario),
    );
  }

  // Adversarial (b): scenario: 'scenarioA' + subkind: 'scenarioB' + spoofed scenarioBVerification
  const spoofedSubkindRun = buildSloCapacityRun({
    campaignId: 'camp-sa-subkind-b', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1,
  });
  spoofedSubkindRun.scenario = 'scenarioA';
  spoofedSubkindRun.subkind = 'scenarioB';
  spoofedSubkindRun.correctness = {
    semanticGate: null,
    scenarioBVerification: {status: 'verified'},
  };
  const spoofedSubkindComp = verifyCrossArmCohortComparability({
    campaignId: 'camp-sa-subkind-b',
    runs: [
      buildSloCapacityRun({
        campaignId: 'camp-sa-subkind-b', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1,
      }),
      sealFixtureRun(spoofedSubkindRun),
    ],
  });
  assert.equal(spoofedSubkindComp.comparable, false);
  assert.ok(arrayIncludes(spoofedSubkindComp.reasons, 'arm_semantic_gate_not_passed'));

  // Adversarial (c): scenario: 'scenarioB' + scenarioBVerification: null + spoofed semanticGate
  const spoofedGateRun = buildSloCapacityRun({
    campaignId: 'camp-sb-gate-spoof', targetId: 'tidb-tikv', offeredRatePerSec: 20, repetition: 1,
  });
  spoofedGateRun.scenario = 'scenarioB';
  spoofedGateRun.subkind = 'fan-out';
  spoofedGateRun.correctness = {
    semanticGate: {status: 'passed'},
    scenarioBVerification: null,
  };
  const spoofedGateComp = verifyCrossArmCohortComparability({
    campaignId: 'camp-sb-gate-spoof',
    runs: [
      buildScenarioBArmRun({
        campaignId: 'camp-sb-gate-spoof', targetId: 'lagrange', repetition: 1,
        verificationStatus: 'verified',
      }),
      sealFixtureRun(spoofedGateRun),
    ],
  });
  assert.equal(spoofedGateComp.comparable, false);
  assert.ok(arrayIncludes(spoofedGateComp.reasons, 'arm_scenario_b_verification_not_verified'));

  // Adversarial (d): mixed scenarioA + scenarioB arms (both valid individually) -> refused
  const mixedScenarioArmA = buildSloCapacityRun({
    campaignId: 'camp-mixed-ab', targetId: 'lagrange', offeredRatePerSec: 20, repetition: 1,
  });
  const mixedScenarioArmB = buildScenarioBArmRun({
    campaignId: 'camp-mixed-ab', targetId: 'tidb-tikv', repetition: 1,
    verificationStatus: 'verified',
  });
  mixedScenarioArmB.plan.manifestDigest = mixedScenarioArmA.plan.manifestDigest;
  const mixedScenarioComp = verifyCrossArmCohortComparability({
    campaignId: 'camp-mixed-ab',
    runs: [mixedScenarioArmA, mixedScenarioArmB],
    expectedTargets: ['lagrange', 'tidb-tikv'],
  });
  assert.equal(mixedScenarioComp.comparable, false);
  assert.ok(arrayIncludes(mixedScenarioComp.reasons, 'profile_or_identity_mismatch'));
});

test('8. A1 shifted-by-one transaction identity fix captures exact tx-1, tx-2, tx-3, tx-4 on one reused PG connection', async () => {
  const registry = createBenchmarkConnectionRegistry();
  let nextTxSeq = 0;
  let socketEmitter = null;
  const fakePgFactory = () => {
    const emitter = new EventEmitter();
    socketEmitter = emitter;
    return {
      processID: 4242,
      connection: emitter,
      async connect() {
        emitter.emit('parameterStatus', {
          parameterName: 'lagrange.session_id',
          parameterValue: 'sess-reused-1',
        });
      },
      async query(sql) {
        const upper = stringToUpperCase(stringTrim(String(sql)));
        if (stringStartsWith(upper, 'BEGIN') || stringStartsWith(upper, 'START TRANSACTION')) {
          nextTxSeq += 1;
          const txId = `tx-${nextTxSeq}`;
          // Emit parameterStatus via setImmediate to simulate TCP socket callback outside ALS
          await new Promise((resolve) => {
            setImmediate(() => {
              emitter.emit('parameterStatus', {
                parameterName: 'lagrange.transaction_id',
                parameterValue: txId,
              });
              resolve();
            });
          });
          return {command: 'BEGIN', rowCount: 0, rows: []};
        }
        if (upper === 'SELECT FAIL' || upper === 'COMMIT FAIL') {
          throw Object.assign(new Error('serialization failure'), {code: '40001'});
        }
        return {command: upper, rowCount: 1, rows: [{ok: 1}]};
      },
      async end() {},
    };
  };

  const createClient = createTrackedPgClientFactory(fakePgFactory, registry);
  const client = createClient({host: '10.0.0.1', port: 5432});
  await client.connect();
  assert.ok(socketEmitter);

  const adapter = createBenchmarkOutcomeAdapter({
    async executeTransaction(op) {
      await client.query(op.useStartTransaction ? 'START TRANSACTION' : 'BEGIN');
      if (op.fail) await client.query('SELECT FAIL');
      await client.query('SELECT 1');
      await client.query(op.failCommit ? 'COMMIT FAIL' : 'COMMIT');
      return {ok: true};
    },
  }, registry);

  const r1 = await adapter.executeTransaction({id: 1});
  const r2 = await adapter.executeTransaction({id: 2});
  const r3 = await adapter.executeTransaction({id: 3, useStartTransaction: true});
  assert.equal(r1.attemptEvidence.transactionId, 'tx-1');
  assert.equal(r2.attemptEvidence.transactionId, 'tx-2');
  assert.equal(r3.attemptEvidence.transactionId, 'tx-3');
  assert.equal(r1.attemptEvidence.sessionId, 'sess-reused-1');
  assert.equal(r2.attemptEvidence.sessionId, 'sess-reused-1');
  assert.equal(r3.attemptEvidence.sessionId, 'sess-reused-1');

  // Failed statement (tx-4) and failed COMMIT (tx-5) never bleed into tx-6!
  let failedErr = null;
  try {
    await adapter.executeTransaction({id: 4, fail: true});
  } catch (err) {
    failedErr = err;
  }
  assert.ok(failedErr);
  assert.equal(failedErr.benchmarkAttemptEvidence.transactionId, 'tx-4');
  let commitErr = null;
  try {
    await adapter.executeTransaction({id: 5, useStartTransaction: true, failCommit: true});
  } catch (err) {
    commitErr = err;
  }
  assert.ok(commitErr);
  assert.equal(commitErr.benchmarkAttemptEvidence.transactionId, 'tx-5');
  const r6 = await adapter.executeTransaction({id: 6, useStartTransaction: true});
  assert.equal(r6.attemptEvidence.transactionId, 'tx-6');
});
