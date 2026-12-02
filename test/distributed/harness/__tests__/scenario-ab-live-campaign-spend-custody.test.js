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
  writeFixtureRoot,
} from '../comparative-benchmark-fixtures.js';
import {supersedePriorCampaignRuns} from '../comparative-benchmark-record-owner.js';
import {GCPProvisioner} from '../gcp-provisioner.js';
import {
  provisionGcpDockerHosts,
  teardownGcpProvisioner,
} from '../../gcp-run-orchestration.js';
import {deriveRunMetrics} from '../raw-observation-metrics.js';
import {
  DEFAULT_US_CENTRAL1_PRICE_TABLE,
  SEVEN_NODE_BUDGET_REFUSAL,
  canonicalJson,
} from '../scenario-b-seven-node-budget-preflight.js';
import {createHash} from 'node:crypto';

const arrayFilter = Function.call.bind(Array.prototype.filter);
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

const DEFAULT_BUNDLE_OPTIONS = Object.freeze({
  project: 'bench-project',
  account: ACTIVE_ACCOUNT,
  zone: 'europe-north1-a',
  clusterPrefix: 'lagrange-ab-01',
  campaignAllocationId: 'alloc-ab-01',
  candidate: CANDIDATE,
  maxAttempts: 1,
  priceTable: undefined,
  vmMaxRunDurationSeconds: undefined,
  expiresAt: '2026-12-02T18:00:00Z',
});

function buildApprovalBundle(options) {
  const {
    manifest, project, account, zone, clusterPrefix, campaignAllocationId,
    candidate, maxAttempts, priceTable, vmMaxRunDurationSeconds, expiresAt,
  } = {...DEFAULT_BUNDLE_OPTIONS, ...options};
  const plan = buildCampaignSpendPreflight({
    manifest,
    project,
    zone,
    clusterPrefix,
    campaignAllocationId,
    candidate,
    maxAttempts,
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
    project,
    account,
    zone: plan.zone,
    clusterPrefix: plan.topology.clusterPrefix,
    campaignAllocationId: plan.campaignAllocationId,
    stageId: plan.stageId,
    candidate,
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
    [{nowMs: Date.parse('2026-12-03T00:00:00Z')},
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

  // Concurrent multi-process race on gcp-spend-admission.mjs: EXACTLY ONE succeeds
  const raceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-ledger-race-'));
  t.after(() => fs.rmSync(raceDir, {recursive: true, force: true}));
  const raceBundle = buildApprovalBundle({
    manifest,
    clusterPrefix: 'lagrange-race-01',
    campaignAllocationId: 'alloc-race-01',
    maxAttempts: 1,
  });
  const files = writeBundleFiles(raceDir, raceBundle);
  const spawnAdmit = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [
      ADMISSION_CLI,
      '--admit',
      '--approval-file', files.approvalFile,
      '--plan-file', files.planFile,
      '--manifest-file', files.manifestFile,
      '--quota-file', files.quotaFile,
      '--ledger-file', files.ledgerFile,
      '--project', raceBundle.runtimeContext.project,
      '--account', raceBundle.runtimeContext.account,
      '--zone', raceBundle.runtimeContext.zone,
      '--cluster-prefix', raceBundle.runtimeContext.clusterPrefix,
      '--vm-count', String(raceBundle.plan.topology.totalClusterVmCount),
      '--vm-max-run-duration-seconds',
      String(raceBundle.plan.providerLifetimeContract.vmMaxRunDurationSeconds),
      '--now-ms', String(BASE_NOW_MS),
    ], {encoding: 'utf8'});
    child.on('close', (code) => resolve(code));
  });
  const codes = await Promise.all([spawnAdmit(), spawnAdmit(), spawnAdmit()]);
  assert.equal(arrayFilter(codes, (c) => c === 0).length, 1, `codes=${JSON.stringify(codes)}`);
  assert.equal(arrayFilter(codes, (c) => c === 2).length, 2, `codes=${JSON.stringify(codes)}`);
  const finalLedger = readCampaignSpendLedger(files.ledgerFile);
  assert.equal(finalLedger.approvals[raceBundle.approval.approvalId].attemptsUsed, 1);
});

const PARTIAL_CREATE_GCLOUD = `#!/bin/sh
S="$GCLOUD_STATE"
echo "gcloud $*" >> "$S/log"
case "$1 $2 $3" in
  "config get-value account")
    echo "${ACTIVE_ACCOUNT}"
    exit 0 ;;
  "compute firewall-rules list")
    ls "$S/firewall" | grep -Fx "\${5#--filter=name=}" 2>/dev/null || ls "$S/firewall" | grep -Fx "lagrange-part-internal" || true
    exit 0 ;;
  "compute firewall-rules create")
    printf 'rule' > "$S/firewall/$4"
    exit 0 ;;
  "compute firewall-rules delete")
    rm -f "$S/firewall/$4"
    exit 0 ;;
  "compute instances create")
    shift 3
    count=0
    for a in "$@"; do
      case "$a" in
        --*) ;;
        *)
          count=$((count + 1))
          if [ -e "$S/fail-create-after-2" ] && [ "$count" -gt 2 ]; then
            echo "ERROR: zonal stockout on $a" >&2
            exit 1
          fi
          printf 'created' > "$S/instances/$a" ;;
      esac
    done
    exit 0 ;;
  "compute instances list")
    filter_re=""
    for a in "$@"; do
      case "$a" in
        --filter=name~*) filter_re="\${a#--filter=name~}" ;;
      esac
    done
    if [ -n "$filter_re" ]; then
      ls "$S/instances" | grep -E "$filter_re" || true
    else
      ls "$S/instances"
    fi
    exit 0 ;;
  "compute instances delete")
    rm -f "$S/instances/$4"
    exit 0 ;;
  "compute instances describe")
    case "$*" in
      *--format=json*)
        if [ -e "$S/bad-readback" ]; then
          printf '{"name":"%s","scheduling":{"maxRunDuration":{"seconds":"3600"},"instanceTerminationAction":"STOP"},"disks":[{"boot":true,"autoDelete":false}]}\n' "$4"
        else
          printf '{"name":"%s","scheduling":{"maxRunDuration":{"seconds":"3600"},"instanceTerminationAction":"DELETE"},"disks":[{"boot":true,"autoDelete":true}]}\n' "$4"
        fi ;;
      *natIP*) echo "34.0.0.\${4##*-}" ;;
      *) echo "10.128.0.\${4##*-}" ;;
    esac
    exit 0 ;;
esac
exit 3
`;

test('4. provision-gcp.sh partial-create & readback-failure trigger scoped cleanup preserving unrelated resources; expired approval never blocks --teardown', (t) => {
  const manifest = buildComparativeCampaignManifest({
    campaignId: 'camp-partial-1',
    profile: COMPARATIVE_SMOKE_PROFILE,
    targets: ['lagrange'],
  });
  const runScenario = ({
    flags = [], extraArgs = [], extraEnv = {}, seedInstances = [], seedFw = {},
  }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provision-partial-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const bin = path.join(dir, 'bin');
    const state = path.join(dir, 'state');
    for (const sub of [bin, state, path.join(state, 'instances'), path.join(state, 'firewall')]) {
      fs.mkdirSync(sub, {recursive: true});
    }
    fs.writeFileSync(path.join(bin, 'gcloud'), PARTIAL_CREATE_GCLOUD, {mode: 0o755});
    for (const flag of flags) fs.writeFileSync(path.join(state, flag), '');
    for (const vm of seedInstances) fs.writeFileSync(path.join(state, 'instances', vm), 'keep');
    for (const [k, v] of Object.entries(seedFw)) fs.writeFileSync(path.join(state, 'firewall', k), v);
    const key = path.join(dir, 'bench.pub');
    fs.writeFileSync(key, 'ssh-ed25519 AAAAC3Nza bench@controller\n');
    const bundle = buildApprovalBundle({
      manifest,
      project: 'bench-project',
      zone: 'europe-north1-a',
      clusterPrefix: 'lagrange-part',
      campaignAllocationId: 'alloc-part-1',
      vmMaxRunDurationSeconds: 3600,
    });
    const files = writeBundleFiles(dir, bundle);
    const res = spawnSync(BASH, [PROVISION_SCRIPT, ...extraArgs], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        GCLOUD_STATE: state,
        PROJECT_ID: 'bench-project',
        ZONE: 'europe-north1-a',
        CLUSTER_PREFIX: 'lagrange-part',
        CLUSTER_VM_COUNT: '4',
        SSH_USER: 'bench',
        SSH_PUBLIC_KEY_FILE: key,
        VM_MAX_RUN_DURATION_SECONDS: '3600',
        GCP_SPEND_APPROVAL_FILE: files.approvalFile,
        GCP_SPEND_PLAN_FILE: files.planFile,
        GCP_SPEND_MANIFEST_FILE: files.manifestFile,
        GCP_SPEND_QUOTA_FILE: files.quotaFile,
        GCP_SPEND_LEDGER_FILE: files.ledgerFile,
        GCP_SPEND_NOW_MS: String(BASE_NOW_MS),
        ...extraEnv,
      },
    });
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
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

  // Expired approval refuses create BEFORE any firewall/instance create call
  const expired = runScenario({
    extraEnv: {GCP_SPEND_NOW_MS: String(Date.parse('2027-01-01T00:00:00Z'))},
  });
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

  // supersedePriorCampaignRuns no longer auto-invalidates valid older campaigns
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'supersede-coexist-'));
  t.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));
  writeFixtureRoot(tmpRoot, {rawRecords: [h1, ...camp1All, h2, ...camp2All]});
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
        if (stringStartsWith(upper, 'BEGIN')) {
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
        if (upper === 'SELECT FAIL') {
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
      await client.query('BEGIN');
      if (op.fail) {
        await client.query('SELECT FAIL');
      }
      await client.query('SELECT 1');
      await client.query('COMMIT');
      return {ok: true};
    },
  }, registry);

  const r1 = await adapter.executeTransaction({id: 1});
  const r2 = await adapter.executeTransaction({id: 2});
  const r3 = await adapter.executeTransaction({id: 3});
  assert.equal(r1.attemptEvidence.transactionId, 'tx-1');
  assert.equal(r2.attemptEvidence.transactionId, 'tx-2');
  assert.equal(r3.attemptEvidence.transactionId, 'tx-3');
  assert.equal(r1.attemptEvidence.sessionId, 'sess-reused-1');
  assert.equal(r2.attemptEvidence.sessionId, 'sess-reused-1');
  assert.equal(r3.attemptEvidence.sessionId, 'sess-reused-1');

  // Even an un-rolled-back failed transaction (tx-4) never bleeds into tx-5!
  let failedErr = null;
  try {
    await adapter.executeTransaction({id: 4, fail: true});
  } catch (err) {
    failedErr = err;
  }
  assert.ok(failedErr);
  assert.equal(failedErr.benchmarkAttemptEvidence.transactionId, 'tx-4');
  const r5 = await adapter.executeTransaction({id: 5});
  assert.equal(r5.attemptEvidence.transactionId, 'tx-5');
});
