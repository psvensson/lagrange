/**
 * Discriminating offline witness for Quest Q4 (scenario-b-budgeted-seven-node-campaign):
 * - R1: Seven-data-node RF=3 primary research baseline identity ('lagrange-7node-rf3'),
 *       matched 7-VM resource accounting, and 7-node deployer without renaming 3-node/5-node.
 * - R2: Whole-topology price, VM-hour, phase-duration, and disk/network upper-bound preflight
 *       plus offline `run-comparative-benchmarks.mjs --dry-run` plan output.
 * - R3: Fail-closed spend admission guard before any provider call (missing approval, mutated
 *       digest, expired approval, over-budget USD/VM-hours/lifetime, insufficient quota, or
 *       auto-retry spending).
 * - R4: Shared `gcp-vm-lifetime.js` provider expiry contract consumed across all 8 VMs
 *       (7 cluster VMs + 1 dedicated client VM) in `provision-gcp.sh` and preflight.
 * - R5: Partial-creation and project-scoped teardown controls closing 8-VM topologies without
 *       touching unrelated project resources and failing closed on lingering resources.
 *
 * Evidence ceiling: all proofs execute offline against recording stand-ins; zero live GCP calls.
 */
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import * as campaignManifest from '../comparative-benchmark-campaign-manifest.js';
import {
  gcpVmLifetimeGcloudArgs,
  gcpVmLifetimeInstanceArgs,
  parseGcpVmMaxRunDurationSeconds,
} from '../gcp-vm-lifetime.js';
import {
  arrayEvery,
  arrayFilter,
  arrayIncludes,
  arrayJoin,
  arrayMap,
  arraySome,
  jsonParse,
  stringIncludes,
  stringSplit,
  stringTrim,
} from '../real-product-captured-intrinsics.js';
import * as clusterDeployers from '../real-product-cluster-deployers.js';
import * as configRegistry from '../scenario-b-configuration-registry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PROVISION_SCRIPT = path.join(ROOT, 'docs/benchmarks/cloud/provision-gcp.sh');
const RUNNER_SCRIPT = path.join(ROOT, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs');
const BASH = stringTrim(spawnSync('sh', ['-c', 'command -v bash'], {encoding: 'utf8'}).stdout);

const DEFAULT_SIX_NODES = arrayMap([1, 2, 3, 4, 5, 6], (n) => `lagrange-bench-${n}`);
const EIGHT_NODES = arrayMap([1, 2, 3, 4, 5, 6, 7, 8], (n) => `lagrange-bench-${n}`);
const TWO_HOURS_SECONDS = 7200;
const TWO_HOURS_TEXT = '7200';
const TWO_HOURS_LIFETIME_ARGS = Object.freeze([
  '--max-run-duration=7200s',
  '--instance-termination-action=DELETE',
  '--boot-disk-auto-delete',
]);
const THREE_HOST_IPS = '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9';
const SEVEN_HOST_IPS =
  '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.4,10.0.0.5,10.0.0.6,10.0.0.7,10.0.0.9';

const GCLOUD_STAND_IN = `#!/bin/sh
S="$GCLOUD_STATE"
echo "gcloud $*" >> "$S/log"
case "$1 $2 $3" in
  "config get-value account")
    echo "bench-operator@example.iam.gserviceaccount.com"
    exit 0 ;;
  "compute instances create")
    shift 3
    printf '%s\\0' "$@" > "$S/create-argv"
    lifetime=""
    for a in "$@"; do
      case "$a" in
        --max-run-duration=*|--termination-time=*|--instance-termination-action=*|--*boot-disk-auto-delete)
          lifetime="$lifetime $a" ;;
      esac
    done
    for a in "$@"; do
      case "$a" in
        --metadata-from-file=startup-script=*) cp "\${a#--metadata-from-file=startup-script=}" "$S/startup-script" ;;
        --*) ;;
        *) printf '%s' "$lifetime" > "$S/instances/$a" ;;
      esac
    done
    exit 0 ;;
  "compute instances list")
    [ -e "$S/fail-list" ] && { echo "ERROR: (gcloud.compute.instances.list) unavailable" >&2; exit 1; }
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
    [ -e "$S/fail-delete-$4" ] && { echo "ERROR: could not delete $4" >&2; exit 1; }
    [ -e "$S/sticky-$4" ] || rm -f "$S/instances/$4"
    exit 0 ;;
  "compute instances describe")
    case "$*" in
      *--format=json*)
        name="$4"
        lifetime="$(cat "$S/instances/$name" 2>/dev/null || true)"
        secs="$(printf '%s\\n' "$lifetime" | tr ' ' '\\n' | sed -n 's/^--max-run-duration=\\([0-9]*\\)s$/\\1/p')"
        action="$(printf '%s\\n' "$lifetime" | tr ' ' '\\n' | sed -n 's/^--instance-termination-action=\\(.*\\)$/\\1/p')"
        auto_del="false"
        case "$lifetime" in
          *--boot-disk-auto-delete*) auto_del="true" ;;
        esac
        printf '{"name":"%s","scheduling":{"maxRunDuration":{"seconds":"%s"},"instanceTerminationAction":"%s"},"disks":[{"boot":true,"autoDelete":%s}]}\n' \
          "$name" "$secs" "$action" "$auto_del" ;;
      *natIP*) echo "34.0.0.\${4##*-}" ;;
      *) echo "10.128.0.\${4##*-}" ;;
    esac
    exit 0 ;;
  "compute firewall-rules list")
    filter_name=""
    for a in "$@"; do
      case "$a" in
        --filter=name=*) filter_name="\${a#--filter=name=}" ;;
      esac
    done
    if [ -n "$filter_name" ]; then
      ls "$S/firewall" | grep -Fx "$filter_name" || true
    else
      ls "$S/firewall"
    fi
    exit 0 ;;
  "compute firewall-rules create")
    name="$4"; shift 4
    printf 'rule' > "$S/firewall/$name"
    exit 0 ;;
  "compute firewall-rules delete")
    [ -e "$S/fail-firewall-delete" ] && { echo "ERROR: could not delete firewall rule" >&2; exit 1; }
    rm -f "$S/firewall/$4"
    exit 0 ;;
esac
echo "gcloud stand-in: unscripted: $*" >&2
exit 3
`;

const TEST_CANDIDATE = Object.freeze({
  productCommitSha: 'a'.repeat(40),
  harnessCommitSha: 'b'.repeat(40),
  artifactIdentity: `psvensson/lagrange@sha256:${'c'.repeat(64)}`,
});

function parsePositiveIntOrDefault(raw, minValue, fallback) {
  const text = String(raw ?? '');
  if (!/^[1-9][0-9]*$/u.test(text)) return fallback;
  const num = Number(text);
  return Number.isSafeInteger(num) && num >= minValue ? num : fallback;
}

function buildSpendCustodyEnv(dir, envOverrides = {}) {
  const project = envOverrides.PROJECT_ID ?? 'bench-project';
  const zone = envOverrides.ZONE ?? 'us-central1-a';
  const clusterPrefix = envOverrides.CLUSTER_PREFIX ?? 'lagrange-bench';
  const vmCount = parsePositiveIntOrDefault(envOverrides.CLUSTER_VM_COUNT, 2, 6);
  const lifetimeSeconds = parsePositiveIntOrDefault(
    envOverrides.VM_MAX_RUN_DURATION_SECONDS, 1, TWO_HOURS_SECONDS,
  );
  const target = vmCount === 8 ? 'lagrange-7node-rf3' : 'lagrange-5node-rf3';
  const manifest = campaignManifest.buildComparativeCampaignManifest({
    campaignId: 'camp-provision-q4',
    profile: campaignManifest.COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
    targets: [target],
  });
  const plan = campaignManifest.buildCampaignSpendPreflight({
    manifest,
    project,
    zone,
    machineType: envOverrides.MACHINE_TYPE ?? 'e2-standard-4',
    bootDiskSize: envOverrides.BOOT_DISK_SIZE ?? '50GB',
    bootDiskType: envOverrides.BOOT_DISK_TYPE ?? 'pd-ssd',
    clusterPrefix,
    campaignAllocationId: `${manifest.campaignId}:${clusterPrefix}`,
    candidate: TEST_CANDIDATE,
    dataNodeVmCount: Math.max(vmCount - 1, target === 'lagrange-7node-rf3' ? 7 : 5),
    dedicatedLoadGeneratorVmCount: 1,
    vmMaxRunDurationSeconds: lifetimeSeconds,
  });
  const approval = {
    approvalId: `appr-${clusterPrefix}`,
    approved: true,
    approvedBy: 'operator:peter',
    approvedAt: '2026-11-30T00:00:00Z',
    expiresAt: '2030-01-01T00:00:00Z',
    approvedPlanDigest: plan.planDigest,
    manifestDigest: manifest.manifestDigest,
    project,
    account: 'bench-operator@example.iam.gserviceaccount.com',
    zone,
    stageId: plan.stageId,
    campaignAllocationId: plan.campaignAllocationId,
    clusterPrefix,
    candidate: TEST_CANDIDATE,
    approvedMaxUsd: plan.costEstimate.conservativeUpperBoundTotalUsd + 5,
    approvedMaxVmHours: plan.vmHourAccounting.totalClusterVmHours + 10,
    approvedMaxLifetimeSeconds: lifetimeSeconds,
    approvedMaxAttempts: 1,
    allowAutomaticBillableRetries: false,
  };
  const quota = {availableCpus: 128, availableInstances: 32, availableSsdGb: 4096};
  const approvalFile = path.join(dir, 'approval.json');
  const planFile = path.join(dir, 'plan.json');
  const manifestFile = path.join(dir, 'manifest.json');
  const quotaFile = path.join(dir, 'quota.json');
  const ledgerFile = path.join(dir, 'spend-ledger.json');
  fs.writeFileSync(approvalFile, JSON.stringify(approval));
  fs.writeFileSync(planFile, JSON.stringify(plan));
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.writeFileSync(quotaFile, JSON.stringify(quota));
  return {
    GCP_SPEND_APPROVAL_FILE: approvalFile,
    GCP_SPEND_PLAN_FILE: planFile,
    GCP_SPEND_MANIFEST_FILE: manifestFile,
    GCP_SPEND_QUOTA_FILE: quotaFile,
    GCP_SPEND_LEDGER_FILE: ledgerFile,
  };
}

function runProvisionGcp({args = [], env = {}, instances = [], firewall = {}, flags = []} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provision-gcp-q4-'));
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  for (const sub of [bin, state, path.join(state, 'instances'), path.join(state, 'firewall')]) {
    fs.mkdirSync(sub, {recursive: true});
  }
  fs.writeFileSync(path.join(bin, 'gcloud'), GCLOUD_STAND_IN, {mode: 0o755});
  for (const name of instances) fs.writeFileSync(path.join(state, 'instances', name), '');
  for (const [name, rule] of Object.entries(firewall)) {
    fs.writeFileSync(path.join(state, 'firewall', name), rule);
  }
  for (const flag of flags) fs.writeFileSync(path.join(state, flag), '');
  const key = path.join(dir, 'bench.pub');
  fs.writeFileSync(key, 'ssh-ed25519 AAAAC3Nza bench@controller\n');
  const spendEnv = args[0] === '--teardown' ? {} : buildSpendCustodyEnv(dir, env);
  const out = path.join(dir, 'out');
  const result = spawnSync(
    BASH,
    ['-c', `"$0" "$@" >> ${JSON.stringify(path.join(state, 'log'))} 2>> ${JSON.stringify(out)}`,
      PROVISION_SCRIPT, ...args],
    {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        GCLOUD_STATE: state,
        PROJECT_ID: 'bench-project',
        SSH_USER: 'bench',
        SSH_PUBLIC_KEY_FILE: key,
        VM_MAX_RUN_DURATION_SECONDS: TWO_HOURS_TEXT,
        ...spendEnv,
        ...env,
      },
    },
  );
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  const present = fs.readdirSync(path.join(state, 'instances')).sort();
  const lines = arrayFilter(stringSplit(read(path.join(state, 'log')), '\n'), Boolean);
  return {
    status: result.status,
    lines,
    stderr: read(out),
    calls: arrayFilter(lines, (line) => /^gcloud /u.test(line)),
    createArgv: arrayFilter(stringSplit(read(path.join(state, 'create-argv')), '\0'), Boolean),
    instances: present,
    lifetimes: arrayMap(present, (name) =>
      arrayFilter(stringSplit(read(path.join(state, 'instances', name)), ' '), Boolean)),
    firewall: fs.readdirSync(path.join(state, 'firewall')).sort(),
  };
}

function runBenchmarkCliDryRun(args) {
  return spawnSync(process.execPath, [RUNNER_SCRIPT, ...args], {
    encoding: 'utf8',
    cwd: ROOT,
    env: {...process.env, EXECUTION_TARGET: ''},
  });
}

test('R1 seven-node RF=3 profile registers a unique target identity and deployer without renaming three-node or five-node configurations', async () => {
  // Healthy positive control on existing 14-configuration registry and 3-node / 5-node identities
  assert.equal(configRegistry.SCENARIO_B_CONFIGURATIONS.length, 14);
  assert.equal(configRegistry.ALL_SCENARIO_B_TARGET_IDS.length, 14);
  const cfg3 = configRegistry.getScenarioBConfiguration('lagrange');
  assert.equal(cfg3.targetId, 'lagrange');
  assert.equal(cfg3.dataHostCount, 3);
  assert.equal(cfg3.minDistinctHosts, 3);
  assert.equal(cfg3.replicationContract.configuredReplicationFactor, 3);
  assert.equal(cfg3.replicationContract.replicationModel, 'raft-partition-quorum-rf3');
  assert.equal(cfg3.adapters.deployerId, 'lagrange-3node-deployer');

  const cfg5 = configRegistry.getScenarioBConfiguration('lagrange-5node-rf3');
  assert.equal(cfg5.targetId, 'lagrange-5node-rf3');
  assert.equal(cfg5.dataHostCount, 5);
  assert.equal(cfg5.minDistinctHosts, 5);
  assert.equal(cfg5.replicationContract.configuredReplicationFactor, 3);
  assert.equal(cfg5.replicationContract.replicationModel, 'raft-partition-quorum-rf3-5node');
  assert.equal(cfg5.adapters.deployerId, 'lagrange-5node-rf3-deployer');

  // Discriminating 7-data-node RF=3 primary research baseline assertions
  assert.equal(configRegistry.SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3, 'lagrange-7node-rf3');
  assert.equal(configRegistry.isKnownScenarioBTargetId('lagrange-7node-rf3'), true);
  const cfg7 = configRegistry.getScenarioBConfiguration('lagrange-7node-rf3');
  assert.equal(cfg7.targetId, 'lagrange-7node-rf3');
  assert.equal(cfg7.configurationId, 'lagrange-7node-rf3');
  assert.equal(cfg7.systemId, 'lagrange');
  assert.equal(cfg7.engineFamily, 'lagrange');
  assert.equal(cfg7.executionMode, 'colocated-compute-service');
  assert.equal(cfg7.dataHostCount, 7);
  assert.equal(cfg7.minDistinctHosts, 7);
  assert.equal(cfg7.topology.nodeCount, 7);
  assert.equal(cfg7.replicationContract.configuredReplicationFactor, 3);
  assert.equal(cfg7.replicationContract.replicationModel, 'raft-partition-quorum-rf3-7node');
  assert.equal(cfg7.replicationContract.quorumDurableCommits, true);
  assert.equal(cfg7.adapters.deployerId, 'lagrange-7node-rf3-deployer');
  assert.equal(cfg7.resourceAccounting.loadGeneratorExcluded, true);
  assert.equal(cfg7.resourceAccounting.views['architecture-native'].totalProductContainers, 7);
  assert.equal(cfg7.resourceAccounting.views['matched-total-budget'].matchedVmCount, 7);

  assert.equal(clusterDeployers.COMPARATIVE_TARGET.LAGRANGE_7NODE_RF3, 'lagrange-7node-rf3');
  assert.equal(clusterDeployers.TARGET_DATA_HOSTS['lagrange-7node-rf3'], 7);

  // 7-node pilot profile builds a distinct counterbalanced manifest from 3-node and 5-node
  const pilotProfile = campaignManifest.COMPARATIVE_SCENARIO_B_SEVEN_NODE_PILOT_PROFILE;
  assert.equal(pilotProfile.id, 'comparative-scenario-b-seven-node-pilot-v1');
  const manifest7 = campaignManifest.buildComparativeCampaignManifest({
    campaignId: 'camp-7node-pilot',
    profile: pilotProfile,
    targets: ['lagrange-7node-rf3', 'tidb-tikv'],
  });
  const manifest5 = campaignManifest.buildComparativeCampaignManifest({
    campaignId: 'camp-7node-pilot',
    profile: pilotProfile,
    targets: ['lagrange-5node-rf3', 'tidb-tikv'],
  });
  assert.notEqual(manifest7.manifestDigest, manifest5.manifestDigest);
  assert.ok(arraySome(manifest7.runs, (r) => r.targetId === 'lagrange-7node-rf3'));
  assert.ok(arraySome(manifest7.runs, (r) => r.targetId === 'tidb-tikv'));

  // 7-node deployer refuses fewer than 7 data hosts
  await assert.rejects(
    () => clusterDeployers.deployComparativeTarget('lagrange-7node-rf3', {
      hosts: ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.5'],
      campaignId: 'camp-7node-short',
      sshRun: async () => 'ok\n',
    }),
    /Lagrange 7-node RF=3 arm needs 7 data hosts, got 5/u,
  );
});

test('R2 whole-topology price and VM-hour preflight plans per-role counts dated regional pricing all lifecycle phases and offline dry-run JSON', () => {
  // Healthy positive control: 3-node dry-run CLI succeeds on existing baseline
  const dry3 = runBenchmarkCliDryRun([
    '--execution-target', 'gcp',
    '--targets', 'lagrange,tidb-tikv',
    '--hosts', THREE_HOST_IPS,
    '--dry-run',
  ]);
  assert.equal(dry3.status, 0, dry3.stderr);
  const parsed3 = jsonParse(dry3.stdout);
  assert.deepEqual(parsed3.manifest.targets, ['lagrange', 'tidb-tikv']);
  assert.equal(parsed3.hosts.length, 4);

  // Discriminating Q4 offline 7-node dry-run CLI and budget preflight assertions
  const dry7 = runBenchmarkCliDryRun([
    '--execution-target', 'gcp',
    '--targets', 'lagrange-7node-rf3,tidb-tikv',
    '--hosts', SEVEN_HOST_IPS,
    '--dry-run',
  ]);
  assert.equal(dry7.status, 0, dry7.stderr);
  const parsed7 = jsonParse(dry7.stdout);
  assert.deepEqual(parsed7.manifest.targets, ['lagrange-7node-rf3', 'tidb-tikv']);
  assert.equal(parsed7.hosts.length, 8);
  assert.equal(
    arrayFilter(parsed7.hosts, (h) => h.role === 'data').length,
    7,
  );
  assert.equal(
    arrayFilter(parsed7.hosts, (h) => h.role === 'client').length,
    1,
  );
  assert.ok(parsed7.budgetPreflight, '7-node dry-run must include budgetPreflight');
  assert.equal(
    parsed7.budgetPreflight.schema,
    'lagrange-scenario-b-seven-node-budget-preflight/v1',
  );
  assert.match(parsed7.budgetPreflight.planDigest, /^sha256:[0-9a-f]{64}$/u);

  // Direct verification of manifest-derived P1 (1 run -> 8 VM-hours) and P2 (16 measured runs)
  assert.equal(typeof campaignManifest.buildSevenNodeCampaignBudgetPreflight, 'function');
  const p1Manifest = campaignManifest.buildComparativeCampaignManifest({
    campaignId: 'camp-p1-preflight',
    profile: campaignManifest.COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
    targets: ['lagrange-7node-rf3'],
  });
  const p1 = campaignManifest.buildSevenNodeCampaignBudgetPreflight({
    manifest: p1Manifest,
    stageId: 'P1-lagrange-7node-preflight',
    project: 'bench-project',
    candidate: TEST_CANDIDATE,
  });
  assert.equal(p1.manifestDigest, p1Manifest.manifestDigest);
  assert.equal(p1.topology.totalClusterVmCount, 8);
  assert.equal(p1.topology.dataNodeVmCount, 7);
  assert.equal(p1.topology.dedicatedLoadGeneratorVmCount, 1);
  assert.equal(p1.topology.replicationFactor, 3);
  assert.equal(p1.vmHourAccounting.measuredRunCount, 1);
  assert.equal(p1.vmHourAccounting.deploymentCount, 1);
  assert.equal(p1.vmHourAccounting.vmCreationCount, 8);
  assert.equal(p1.vmHourAccounting.singleAttemptElapsedSeconds, 3600);
  assert.equal(p1.vmHourAccounting.totalClusterVmHours, 8);
  assert.equal(p1.phaseBreakdown.reservedRetryAllowanceSeconds, 0);
  assert.equal(p1.retryPolicy.automaticBillableRetries, 0);
  assert.equal(p1.costEstimate.expectedComputeUsd, 1.18);
  assert.equal(p1.costEstimate.isBilledCost, false);
  assert.ok(p1.costEstimate.conservativeUpperBoundTotalUsd > p1.costEstimate.expectedComputeUsd);
  assert.ok(p1.costEstimate.conservativeUpperBoundTotalUsd <= 5.0);

  const p2Manifest = campaignManifest.buildComparativeCampaignManifest({
    campaignId: 'camp-p2-paired-pilot',
    profile: campaignManifest.COMPARATIVE_SCENARIO_B_SEVEN_NODE_PILOT_PROFILE,
    targets: ['lagrange-7node-rf3', 'tidb-tikv'],
    repetitions: 4,
  });
  assert.equal(p2Manifest.runs.length, 16);
  const p2 = campaignManifest.buildSevenNodeCampaignBudgetPreflight({
    manifest: p2Manifest,
    stageId: 'P2-lagrange-vs-tidb-7node-paired-pilot',
    project: 'bench-project',
    candidate: TEST_CANDIDATE,
  });
  assert.equal(p2.manifestDigest, p2Manifest.manifestDigest);
  assert.equal(p2.region, 'europe-north1');
  assert.equal(p2.zone, 'europe-north1-a');
  assert.equal(p2.machineType, 'e2-standard-4');
  assert.equal(p2.priceTable.currency, 'USD');
  assert.equal(p2.priceTable.computeUsdPerVmHour, 0.148);
  assert.equal(p2.priceTable.priceTableDate, '2026-11-30');
  assert.equal(p2.vmHourAccounting.measuredRunCount, 16);
  assert.equal(p2.vmHourAccounting.deploymentCount, 16);
  assert.equal(p2.vmHourAccounting.vmCreationCount, 8);
  assert.equal(p2.vmHourAccounting.armCount, 2);
  assert.ok(p2.vmHourAccounting.totalClusterVmHours > 0);
  assert.ok(p2.costEstimate.diskAndNetworkUpperBoundUsd > 0);
  assert.ok(p2.costEstimate.conservativeUpperBoundTotalUsd > p2.costEstimate.expectedComputeUsd);
  for (const phaseKey of [
    'provisioningSeconds',
    'formationSeconds',
    'datasetLoadSeconds',
    'warmupSeconds',
    'measurementSeconds',
    'drainSeconds',
    'teardownSeconds',
  ]) {
    assert.ok(p2.phaseBreakdown[phaseKey] > 0, phaseKey);
  }
  assert.equal(p2.phaseBreakdown.reservedRetryAllowanceSeconds, 0);
  assert.equal(p2.topology.arms['lagrange-7node-rf3'].productVmCount, 7);
  assert.equal(p2.topology.arms['lagrange-7node-rf3'].totalClusterVmCount, 8);
  assert.equal(p2.topology.arms['tidb-tikv'].architectureNativeProductVmCount, 6);
  assert.equal(p2.topology.arms['tidb-tikv'].matchedBudgetProductVmCount, 7);
  assert.equal(p2.topology.arms['tidb-tikv'].totalClusterVmCount, 8);
});

test('R3 spend admission guard fails closed before any provider call on missing approval mutated plan digest expired approval over-budget cost VM-hours lifetime quota or auto-retry spending', () => {
  // Healthy positive control on existing lifetime parser
  assert.equal(
    parseGcpVmMaxRunDurationSeconds(TWO_HOURS_TEXT, 'VM_MAX_RUN_DURATION_SECONDS'),
    TWO_HOURS_SECONDS,
  );
  assert.throws(
    () => parseGcpVmMaxRunDurationSeconds('', 'VM_MAX_RUN_DURATION_SECONDS'),
    /VM_MAX_RUN_DURATION_SECONDS is not set/u,
  );

  // Discriminating Q4 fail-closed spend admission assertions
  assert.equal(typeof campaignManifest.evaluateSevenNodeCampaignSpendAdmission, 'function');
  const manifest = campaignManifest.buildComparativeCampaignManifest({
    campaignId: 'camp-p2-admission',
    profile: campaignManifest.COMPARATIVE_SCENARIO_B_SEVEN_NODE_PILOT_PROFILE,
    targets: ['lagrange-7node-rf3', 'tidb-tikv'],
    repetitions: 4,
  });
  const plan = campaignManifest.buildSevenNodeCampaignBudgetPreflight({
    manifest,
    stageId: 'P2-lagrange-vs-tidb-7node-paired-pilot',
    project: 'bench-project',
    clusterPrefix: 'lagrange-p2-01',
    campaignAllocationId: 'alloc-p2-01',
    candidate: TEST_CANDIDATE,
  });
  const nowMs = Date.parse('2026-11-30T18:00:00Z');
  const runtimeContext = Object.freeze({
    project: 'bench-project',
    account: 'bench-operator@example.iam.gserviceaccount.com',
    zone: 'europe-north1-a',
    clusterPrefix: 'lagrange-p2-01',
    campaignAllocationId: 'alloc-p2-01',
    stageId: 'P2-lagrange-vs-tidb-7node-paired-pilot',
    candidate: TEST_CANDIDATE,
  });
  const validApproval = Object.freeze({
    approvalId: 'appr-p2-01',
    approved: true,
    approvedBy: 'operator:peter',
    approvedAt: '2026-11-30T17:30:00Z',
    expiresAt: '2026-12-01T17:30:00Z',
    approvedPlanDigest: plan.planDigest,
    manifestDigest: manifest.manifestDigest,
    project: 'bench-project',
    account: 'bench-operator@example.iam.gserviceaccount.com',
    zone: 'europe-north1-a',
    stageId: 'P2-lagrange-vs-tidb-7node-paired-pilot',
    campaignAllocationId: 'alloc-p2-01',
    clusterPrefix: 'lagrange-p2-01',
    candidate: TEST_CANDIDATE,
    approvedMaxUsd: plan.costEstimate.conservativeUpperBoundTotalUsd + 1.0,
    approvedMaxVmHours: plan.vmHourAccounting.totalClusterVmHours,
    approvedMaxLifetimeSeconds: plan.providerLifetimeContract.vmMaxRunDurationSeconds,
    approvedMaxAttempts: 1,
    allowAutomaticBillableRetries: false,
  });
  const validQuota = Object.freeze({
    availableCpus: 64,
    availableInstances: 16,
    availableSsdGb: 2048,
  });

  const admitted = campaignManifest.evaluateSevenNodeCampaignSpendAdmission({
    manifest,
    plan,
    approval: validApproval,
    quota: validQuota,
    runtimeContext,
    nowMs,
  });
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.refusalCode, null);
  assert.equal(admitted.planDigest, plan.planDigest);

  const mutatedPlanSameDigest = {
    ...plan,
    costEstimate: {...plan.costEstimate, conservativeUpperBoundTotalUsd: 0.01},
  };

  const negativeCases = [
    [{manifest, plan, approval: null, quota: validQuota, runtimeContext, nowMs},
      'refused_missing_operator_approval'],
    [
      {manifest, plan, approval: {...validApproval, approved: false}, quota: validQuota,
        runtimeContext, nowMs},
      'refused_missing_operator_approval',
    ],
    [
      {manifest, plan: mutatedPlanSameDigest, approval: validApproval, quota: validQuota,
        runtimeContext, nowMs},
      'refused_plan_digest_mismatch',
    ],
    [
      {
        manifest,
        plan,
        approval: {...validApproval, approvedPlanDigest: `sha256:${'0'.repeat(64)}`},
        quota: validQuota,
        runtimeContext,
        nowMs,
      },
      'refused_plan_digest_mismatch',
    ],
    [
      {manifest, plan, approval: validApproval, quota: validQuota, runtimeContext,
        nowMs: Date.parse('2026-12-02T00:00:00Z')},
      'refused_approval_expired',
    ],
    [
      {
        manifest,
        plan,
        approval: {
          ...validApproval,
          approvedMaxUsd: plan.costEstimate.conservativeUpperBoundTotalUsd - 0.01,
        },
        quota: validQuota,
        runtimeContext,
        nowMs,
      },
      'refused_over_budget_usd',
    ],
    [
      {
        manifest,
        plan,
        approval: {
          ...validApproval,
          approvedMaxVmHours: plan.vmHourAccounting.totalClusterVmHours - 1,
        },
        quota: validQuota,
        runtimeContext,
        nowMs,
      },
      'refused_over_budget_vm_hours',
    ],
    [
      {
        manifest,
        plan,
        approval: {
          ...validApproval,
          approvedMaxLifetimeSeconds: plan.providerLifetimeContract.vmMaxRunDurationSeconds - 1,
        },
        quota: validQuota,
        runtimeContext,
        nowMs,
      },
      'refused_over_budget_lifetime',
    ],
    [
      {
        manifest,
        plan,
        approval: validApproval,
        quota: {availableCpus: 24, availableInstances: 16, availableSsdGb: 2048},
        runtimeContext,
        nowMs,
      },
      'refused_missing_price_or_quota_input',
    ],
    [
      {manifest, plan: {...plan, priceTable: null}, approval: validApproval, quota: validQuota,
        runtimeContext, nowMs},
      'refused_missing_price_or_quota_input',
    ],
    [
      {
        manifest,
        plan,
        approval: {...validApproval, allowAutomaticBillableRetries: true},
        quota: validQuota,
        runtimeContext,
        nowMs,
      },
      'refused_auto_retry_spending_forbidden',
    ],
  ];

  for (const [input, expectedCode] of negativeCases) {
    const decision = campaignManifest.evaluateSevenNodeCampaignSpendAdmission(input);
    assert.equal(decision.admitted, false, expectedCode);
    assert.equal(decision.refusalCode, expectedCode);
  }
});

test('R4 eight-VM provision-gcp.sh and budget preflight consume the shared gcp-vm-lifetime contract for every created VM and refuse missing or malformed bounds before any gcloud call', () => {
  // Healthy positive control: shared gcp-vm-lifetime.js contract and default 6-VM provision-gcp.sh
  assert.deepEqual(
    gcpVmLifetimeGcloudArgs(TWO_HOURS_SECONDS, 'VM_MAX_RUN_DURATION_SECONDS'),
    TWO_HOURS_LIFETIME_ARGS,
  );
  assert.deepEqual(gcpVmLifetimeInstanceArgs(TWO_HOURS_SECONDS, 'maxRunDurationSeconds'), {
    bootDisk: {autoDelete: true},
    scheduling: {
      maxRunDuration: {seconds: TWO_HOURS_SECONDS},
      instanceTerminationAction: 'DELETE',
    },
  });
  const sixVmRun = runProvisionGcp();
  assert.equal(sixVmRun.status, 0, sixVmRun.stderr);
  assert.deepEqual(sixVmRun.instances, DEFAULT_SIX_NODES);
  assert.deepEqual(
    sixVmRun.lifetimes,
    arrayMap(DEFAULT_SIX_NODES, () => [...TWO_HOURS_LIFETIME_ARGS]),
  );

  // Discriminating Q4 8-VM creation (7 cluster VMs + 1 dedicated client VM) with shared lifetime
  const eightVmRun = runProvisionGcp({env: {CLUSTER_VM_COUNT: '8', ZONE: 'europe-north1-a'}});
  assert.equal(eightVmRun.status, 0, eightVmRun.stderr);
  assert.deepEqual(eightVmRun.instances, EIGHT_NODES);
  assert.deepEqual(
    eightVmRun.lifetimes,
    arrayMap(EIGHT_NODES, () => [...TWO_HOURS_LIFETIME_ARGS]),
  );
  assert.ok(
    arraySome(
      eightVmRun.lines,
      (line) =>
        line ===
        'export HOSTS="10.128.0.1,10.128.0.2,10.128.0.3,10.128.0.4,' +
          '10.128.0.5,10.128.0.6,10.128.0.7,10.128.0.8"',
    ),
    arrayJoin(eightVmRun.lines, '\n'),
  );

  // Missing or malformed lifetime or CLUSTER_VM_COUNT is refused (exit 2) before any gcloud call
  for (const badEnv of [
    {CLUSTER_VM_COUNT: '8', VM_MAX_RUN_DURATION_SECONDS: ''},
    {CLUSTER_VM_COUNT: '8', VM_MAX_RUN_DURATION_SECONDS: '2h'},
    {CLUSTER_VM_COUNT: '0'},
    {CLUSTER_VM_COUNT: '1'},
    {CLUSTER_VM_COUNT: '17'},
    {CLUSTER_VM_COUNT: 'eight'},
  ]) {
    const refused = runProvisionGcp({env: badEnv});
    assert.equal(refused.status, 2, JSON.stringify(badEnv));
    assert.deepEqual(refused.calls, []);
    assert.deepEqual(refused.instances, []);
    assert.deepEqual(refused.firewall, []);
  }

  // Budget preflight consumes the exact gcp-vm-lifetime.js outputs
  const lifetimeManifest = campaignManifest.buildComparativeCampaignManifest({
    campaignId: 'camp-lifetime-check',
    profile: campaignManifest.COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
    targets: ['lagrange-7node-rf3'],
  });
  const plan = campaignManifest.buildSevenNodeCampaignBudgetPreflight({
    manifest: lifetimeManifest,
    stageId: 'P1-lagrange-7node-preflight',
    project: 'bench-project',
    candidate: TEST_CANDIDATE,
  });
  assert.deepEqual(
    plan.providerLifetimeContract.providerLifetimeFlags,
    gcpVmLifetimeGcloudArgs(
      plan.providerLifetimeContract.vmMaxRunDurationSeconds,
      'VM_MAX_RUN_DURATION_SECONDS',
    ),
  );
  assert.deepEqual(
    plan.providerLifetimeContract.pulumiInstanceArgs,
    gcpVmLifetimeInstanceArgs(
      plan.providerLifetimeContract.vmMaxRunDurationSeconds,
      'maxRunDurationSeconds',
    ),
  );
});

test('R5 teardown and project-scoped cleanup controls close all eight VMs or partially created subsets without deleting unrelated project resources and fail closed on lingering resources', () => {
  // Healthy positive control: default 6-VM teardown
  const sixTorn = runProvisionGcp({
    args: ['--teardown'],
    instances: DEFAULT_SIX_NODES,
    firewall: {'lagrange-bench-internal': 'rule'},
  });
  assert.equal(sixTorn.status, 0, sixTorn.stderr);
  assert.deepEqual(sixTorn.instances, []);
  assert.deepEqual(sixTorn.firewall, []);

  // Discriminating Q4 full 8-VM teardown with unrelated project VMs and firewall rules present
  const unrelatedVms = ['other-team-vm-1', 'prod-analytics-9'];
  const eightTorn = runProvisionGcp({
    args: ['--teardown'],
    env: {CLUSTER_VM_COUNT: '8'},
    instances: [...EIGHT_NODES, ...unrelatedVms],
    firewall: {
      'lagrange-bench-internal': 'rule',
      'unrelated-project-firewall': 'keep',
    },
  });
  assert.equal(eightTorn.status, 0, eightTorn.stderr);
  assert.deepEqual(eightTorn.instances, unrelatedVms);
  assert.deepEqual(eightTorn.firewall, ['unrelated-project-firewall']);
  for (const node of EIGHT_NODES) {
    assert.ok(arraySome(eightTorn.lines, (l) => l === `[gcp] deleted VM ${node}`), node);
  }

  // Partial creation cleanup: only VMs 1, 2, 4, 8 were created before failure
  const partialTorn = runProvisionGcp({
    args: ['--teardown'],
    env: {CLUSTER_VM_COUNT: '8'},
    instances: ['lagrange-bench-1', 'lagrange-bench-2', 'lagrange-bench-4', 'lagrange-bench-8',
      ...unrelatedVms],
    firewall: {
      'lagrange-bench-internal': 'rule',
      'unrelated-project-firewall': 'keep',
    },
  });
  assert.equal(partialTorn.status, 0, partialTorn.stderr);
  assert.deepEqual(partialTorn.instances, unrelatedVms);
  assert.deepEqual(partialTorn.firewall, ['unrelated-project-firewall']);
  assert.ok(arraySome(partialTorn.lines, (l) => l === '[gcp] deleted VM lagrange-bench-8'));
  assert.ok(arraySome(partialTorn.lines, (l) => l === '[gcp] VM lagrange-bench-7 already absent'));

  // Sticky or failed deletion on VM 8 fails closed naming what may still be billed
  const stickyEight = runProvisionGcp({
    args: ['--teardown'],
    env: {CLUSTER_VM_COUNT: '8'},
    instances: EIGHT_NODES,
    firewall: {'lagrange-bench-internal': 'rule'},
    flags: ['sticky-lagrange-bench-8'],
  });
  assert.equal(stickyEight.status, 1);
  assert.ok(stringIncludes(stickyEight.stderr, 'may still be billed'));
  assert.ok(stringIncludes(stickyEight.stderr, 'VM lagrange-bench-8 (still present)'));

  // Programmatic project-scoped cleanup verifier
  assert.equal(typeof campaignManifest.verifyProjectScopedClusterCleanup, 'function');
  const cleanClosure = campaignManifest.verifyProjectScopedClusterCleanup({
    clusterPrefix: 'lagrange-bench',
    vmCount: 8,
    instancesBefore: ['lagrange-bench-1', 'lagrange-bench-7', 'other-team-vm-1'],
    instancesAfter: ['other-team-vm-1'],
    disksAfter: ['other-team-vm-1-boot'],
    firewallRulesBefore: ['lagrange-bench-internal', 'unrelated-project-firewall'],
    firewallRulesAfter: ['unrelated-project-firewall'],
  });
  assert.equal(cleanClosure.complete, true);
  assert.equal(cleanClosure.mayStillBeBilled, false);
  assert.equal(cleanClosure.unrelatedResourcesPreserved, true);
  assert.deepEqual(cleanClosure.remainingCampaignResources, []);

  const lingeringClosure = campaignManifest.verifyProjectScopedClusterCleanup({
    clusterPrefix: 'lagrange-bench',
    vmCount: 8,
    instancesBefore: ['lagrange-bench-1', 'lagrange-bench-8', 'other-team-vm-1'],
    instancesAfter: ['lagrange-bench-8', 'other-team-vm-1'],
    disksAfter: ['lagrange-bench-8-boot', 'other-team-vm-1-boot'],
    firewallRulesBefore: ['lagrange-bench-internal'],
    firewallRulesAfter: [],
  });
  assert.equal(lingeringClosure.complete, false);
  assert.equal(lingeringClosure.mayStillBeBilled, true);
  assert.ok(arrayEvery(
    ['vm:lagrange-bench-8', 'disk:lagrange-bench-8-boot'],
    (item) => arrayIncludes(lingeringClosure.remainingCampaignResources, item),
  ));
});
