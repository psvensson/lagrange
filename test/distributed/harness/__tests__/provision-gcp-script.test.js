// docs/benchmarks/cloud/provision-gcp.sh, EXECUTED by bash. Only `gcloud` (a
// stand-in keeping instances and firewall rules as files, recording each
// call, the startup script and each VM's lifetime arguments) and, for --place,
// the runner `node` starts (recording its arguments) are replaced; the create
// step's lifetime rendering runs on the real node. Every value is named or a
// printed documented default; no probe adapts the script; no failed step is
// tolerated (census in the quest log, class repair CP-1..CP-6). Evidence
// ceiling: no real gcloud.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  arrayFilter,
  arrayFindIndex,
  arrayJoin,
  arrayMap,
  arraySome,
  stringIncludes,
  stringIndexOf,
  stringReplace,
  stringSplit,
  stringTrim,
} from '../real-product-captured-intrinsics.js';
import {gcpVmLifetimeGcloudArgs} from '../gcp-vm-lifetime.js';
import {
  COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
  buildCampaignSpendPreflight,
  buildComparativeCampaignManifest,
} from '../comparative-benchmark-campaign-manifest.js';
import {
  DEFAULT_US_CENTRAL1_PRICE_TABLE,
  readCampaignSpendLedger,
} from '../scenario-b-seven-node-budget-preflight.js';
import {
  buildStrictGcloudMockScript,
  seedGcloudState,
} from './gcp-gcloud-mock-fixture.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SCRIPT = path.join(ROOT, 'docs/benchmarks/cloud/provision-gcp.sh');
const BASH = stringTrim(spawnSync('sh', ['-c', 'command -v bash'], {encoding: 'utf8'}).stdout);
const NODES = arrayMap([1, 2, 3, 4, 5, 6], (n) => `lagrange-bench-${n}`);
const RUNNER = path.join(ROOT, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs');
// The provider contract every created VM carries (Compute Engine maxRunDuration,
// DELETE on expiry, boot disk deleted with the VM); seven hours by default here.
const LIFETIME_SECONDS = '25200';
const LIFETIME_ARGS = ['--max-run-duration=25200s', '--instance-termination-action=DELETE',
  '--boot-disk-auto-delete'];
const MALFORMED_LIFETIMES = [
  '0', '-60', '1.5', '060', '1e3', '0x10', ' 60', '60 ', '60\n', '60s', '7h', '1d2h3m4s',
  'tomorrow', '2026-11-17T20:00:00Z', '99999999999999999999',
  '60 --instance-termination-action=STOP',
];
const LIFETIME_NOT_SET = 'Error: VM_MAX_RUN_DURATION_SECONDS is not set';
const LIFETIME_MALFORMED = 'Error: VM_MAX_RUN_DURATION_SECONDS must be a positive whole ' +
  'number of seconds';

const GCLOUD = buildStrictGcloudMockScript();

function seedStandInState(dir, state, {instances, disks = [], firewall, flags}) {
  seedGcloudState(state, {instances, disks, firewall, flags});
  fs.mkdirSync(path.join(dir, '.ssh'), {recursive: true});
  // Something for a key search to find (CP-12): the script must never use these.
  for (const name of ['id_ecdsa.pub', 'id_rsa.pub', 'google_compute_engine.pub']) {
    fs.writeFileSync(path.join(dir, '.ssh', name), `ssh-rsa PLANTED-${name} found@home\n`);
  }
}

// Records the runner call --place makes; anything else (the create step's
// lifetime rendering) runs on the real node.
function nodeStandIn(nodeArgv) {
  return `#!${process.execPath}\nconst args = process.argv.slice(2);\n` +
    `if (args[0] === ${JSON.stringify(RUNNER)}) {\n` +
    `  require('fs').writeFileSync(${JSON.stringify(nodeArgv)}, JSON.stringify(args));\n` +
    '} else {\n  process.exitCode = require(\'child_process\').spawnSync(process.execPath, ' +
    'args, {stdio: \'inherit\'}).status;\n}\n';
}

function parseFixtureLifetimeSeconds(raw) {
  const parsed = /^[1-9][0-9]*$/u.test(String(raw)) ? Number(raw) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 25200;
}

function targetForVmCount(vmCount) {
  if (vmCount < 4) return 'pg-single-primary';
  if (vmCount < 6) return 'lagrange';
  return vmCount >= 8 ? 'lagrange-7node-rf3' : 'lagrange-5node-rf3';
}

const DEFAULT_SPEND_FIXTURE_ENV = Object.freeze({
  PROJECT_ID: 'bench-project',
  ZONE: 'us-central1-a',
  MACHINE_TYPE: 'e2-standard-4',
  BOOT_DISK_SIZE: '50GB',
  BOOT_DISK_TYPE: 'pd-ssd',
  CLUSTER_PREFIX: 'lagrange-bench',
  CLUSTER_VM_COUNT: '6',
  VM_MAX_RUN_DURATION_SECONDS: LIFETIME_SECONDS,
});

function writeSpendCustodyFixtures(dir, envOverrides = {}) {
  const cfg = {...DEFAULT_SPEND_FIXTURE_ENV};
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value !== undefined) cfg[key] = value;
  }
  const region = stringReplace(cfg.ZONE, /-[^-]+$/u, '');
  const vmCount = Number(cfg.CLUSTER_VM_COUNT);
  const lifetimeSeconds = parseFixtureLifetimeSeconds(cfg.VM_MAX_RUN_DURATION_SECONDS);
  const candidate = {
    productCommitSha: 'a'.repeat(40),
    harnessCommitSha: 'b'.repeat(40),
    artifactIdentity: `psvensson/lagrange@sha256:${'c'.repeat(64)}`,
  };
  const manifest = buildComparativeCampaignManifest({
    campaignId: 'provision-gcp-script-test',
    profile: COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
    targets: [targetForVmCount(vmCount)],
  });
  const plan = buildCampaignSpendPreflight({
    manifest,
    project: cfg.PROJECT_ID,
    zone: cfg.ZONE,
    machineType: cfg.MACHINE_TYPE,
    bootDiskSize: cfg.BOOT_DISK_SIZE,
    bootDiskType: cfg.BOOT_DISK_TYPE,
    clusterPrefix: cfg.CLUSTER_PREFIX,
    campaignAllocationId: `${manifest.campaignId}:${cfg.CLUSTER_PREFIX}`,
    candidate,
    priceTable: {
      ...DEFAULT_US_CENTRAL1_PRICE_TABLE,
      region,
      zone: cfg.ZONE,
      machineType: cfg.MACHINE_TYPE,
    },
    dataNodeVmCount: vmCount - 1,
    dedicatedLoadGeneratorVmCount: 1,
    vmMaxRunDurationSeconds: lifetimeSeconds,
  });
  const approval = {
    approvalId: `appr-${cfg.CLUSTER_PREFIX}`,
    approved: true,
    approvedBy: 'operator:test',
    approvedAt: '2026-11-30T00:00:00Z',
    expiresAt: '2030-01-01T00:00:00Z',
    approvedPlanDigest: plan.planDigest,
    manifestDigest: manifest.manifestDigest,
    project: cfg.PROJECT_ID,
    account: 'bench-operator@example.iam.gserviceaccount.com',
    zone: cfg.ZONE,
    stageId: plan.stageId,
    campaignAllocationId: plan.campaignAllocationId,
    clusterPrefix: cfg.CLUSTER_PREFIX,
    candidate,
    approvedMaxUsd: plan.costEstimate.conservativeUpperBoundTotalUsd + 5,
    approvedMaxVmHours: plan.vmHourAccounting.totalClusterVmHours + 10,
    approvedMaxLifetimeSeconds: lifetimeSeconds,
    approvedMaxAttempts: 1,
    allowAutomaticBillableRetries: false,
  };
  const quota = {availableCpus: 128, availableInstances: 32, availableSsdGb: 4096};
  const files = {
    GCP_SPEND_APPROVAL_FILE: path.join(dir, 'approval.json'),
    GCP_SPEND_PLAN_FILE: path.join(dir, 'plan.json'),
    GCP_SPEND_MANIFEST_FILE: path.join(dir, 'manifest.json'),
    GCP_SPEND_QUOTA_FILE: path.join(dir, 'quota.json'),
    GCP_SPEND_LEDGER_FILE: path.join(dir, 'spend-ledger.json'),
  };
  fs.writeFileSync(files.GCP_SPEND_APPROVAL_FILE, JSON.stringify(approval));
  fs.writeFileSync(files.GCP_SPEND_PLAN_FILE, JSON.stringify(plan));
  fs.writeFileSync(files.GCP_SPEND_MANIFEST_FILE, JSON.stringify(manifest));
  fs.writeFileSync(files.GCP_SPEND_QUOTA_FILE, JSON.stringify(quota));
  return files;
}

function readOptionalFile(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function prepareScriptWorkdir({dir, sharedDir, instances, disks, firewall, flags}) {
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  fs.mkdirSync(bin, {recursive: true});
  fs.writeFileSync(path.join(bin, 'gcloud'), GCLOUD, {mode: 0o755});
  const nodeArgv = path.join(dir, 'node-argv.json');
  fs.writeFileSync(path.join(bin, 'node'), nodeStandIn(nodeArgv), {mode: 0o755});
  if (!sharedDir) {
    seedStandInState(dir, state, {instances, disks, firewall, flags});
  } else {
    for (const flag of flags) fs.writeFileSync(path.join(state, flag), '');
  }
  const key = path.join(dir, 'bench.pub');
  if (!fs.existsSync(key)) fs.writeFileSync(key, 'ssh-ed25519 AAAAC3Nza bench@controller\n');
  return {bin, state, nodeArgv, key};
}

function collectScriptResult({status, dir, state, logFile, out, ledgerFile, nodeArgv, key}) {
  const present = fs.readdirSync(path.join(state, 'instances')).sort();
  const presentDisks = fs.readdirSync(path.join(state, 'disks')).sort();
  const lines = arrayFilter(stringSplit(readOptionalFile(logFile), '\n'), Boolean);
  return {
    status,
    lines,
    stderr: readOptionalFile(out),
    dir,
    state,
    ledgerFile,
    calls: arrayFilter(lines, (line) => /^gcloud /u.test(line)),
    createArgv: arrayFilter(stringSplit(readOptionalFile(path.join(state, 'create-argv')), '\0'), Boolean),
    instances: present,
    disks: presentDisks,
    lifetimes: arrayMap(present, (name) =>
      arrayFilter(stringSplit(readOptionalFile(path.join(state, 'instances', name)), ' '), Boolean)),
    firewall: fs.readdirSync(path.join(state, 'firewall')).sort(),
    unquotedFilters: arrayFilter(stringSplit(readOptionalFile(path.join(state, 'unquoted-filters')), '\n'),
      Boolean),
    startup: readOptionalFile(path.join(state, 'startup-script')),
    nodeArgv: fs.existsSync(nodeArgv) ? JSON.parse(readOptionalFile(nodeArgv)) : null,
    key,
  };
}

const DEFAULT_RUN_OPTIONS = Object.freeze({
  args: Object.freeze([]),
  env: Object.freeze({}),
  instances: Object.freeze([]),
  disks: Object.freeze([]),
  firewall: Object.freeze({}),
  flags: Object.freeze([]),
  sharedDir: null,
});

function resolveSpendEnv(args, dir, env) {
  if (args[0] === '--teardown' || args[0] === '--place') return {};
  return writeSpendCustodyFixtures(dir, env);
}

/**
 * Run the script once. `state` sets up the stand-in's cloud before the run:
 * instances present, firewall rules (name -> rule text) and flag files. Each
 * instance file holds the lifetime arguments its creation call carried.
 */
function runScript(options = {}) {
  const {args, env, instances, disks, firewall, flags, sharedDir} = {
    ...DEFAULT_RUN_OPTIONS,
    ...options,
  };
  const dir = sharedDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'provision-gcp-'));
  const {bin, state, nodeArgv, key} = prepareScriptWorkdir({
    dir, sharedDir, instances, disks, firewall, flags,
  });
  const spendEnv = resolveSpendEnv(args, dir, env);
  const logFile = path.join(state, 'log');
  const out = path.join(dir, 'out');
  fs.writeFileSync(logFile, '');
  fs.writeFileSync(out, '');
  const result = spawnSync(BASH, ['-c', `"$0" "$@" >> ${JSON.stringify(logFile)} ` +
    `2>> ${JSON.stringify(out)}`, SCRIPT, ...args], {encoding: 'utf8',
    env: {PATH: `${bin}:${process.env.PATH}`, HOME: dir, GCLOUD_STATE: state, USER: 'probed-user',
      PROJECT_ID: 'bench-project', SSH_USER: 'bench', SSH_PUBLIC_KEY_FILE: key,
      VM_MAX_RUN_DURATION_SECONDS: LIFETIME_SECONDS, ...spendEnv, ...env}});
  const ledgerFile = env.GCP_SPEND_LEDGER_FILE ?? spendEnv.GCP_SPEND_LEDGER_FILE ?? null;
  return collectScriptResult({
    status: result.status, dir, state, logFile, out, ledgerFile, nodeArgv, key,
  });
}

function called(run, pattern) {
  return arrayFilter(run.calls, (line) => pattern.test(line));
}

function refusedBeforeGcloud(run, message) {
  assert.equal(run.status, 2, run.stderr);
  assert.ok(stringIncludes(run.stderr, message), run.stderr);
  assert.deepEqual(run.calls, [], 'refused before any gcloud call');
  assert.deepEqual(run.instances, []);
  assert.deepEqual(run.firewall, [], 'refused before creating a firewall rule');
}

function created(run) {
  const lines = called(run, /^gcloud compute instances create /u);
  assert.equal(lines.length, 1, arrayJoin(run.lines, '\n'));
  return lines[0];
}

test('create: the gcloud account and every value in use, documented defaults included, are ' +
  'printed before anything is created and used', () => {
  const run = runScript();
  assert.equal(run.status, 0, run.stderr);
  const firstCreate = arrayFindIndex(run.lines, (line) => / create /u.test(line));
  for (const printed of [
    '[gcp] gcloud account bench-operator@example.iam.gserviceaccount.com, project bench-project',
    '[gcp] project bench-project, zone us-central1-a, machine type e2-standard-4, prefix ' +
      'lagrange-bench, network default',
    '[gcp] VM image: family ubuntu-2404-lts-amd64 in project ubuntu-os-cloud',
    '[gcp] boot disk 50GB pd-ssd, firewall allows tcp:1-65535,udp:1-65535,icmp',
    `[gcp] VM lifetime: every VM is created with ${arrayJoin(LIFETIME_ARGS, ' ')}`]) {
    const at = arrayFindIndex(run.lines, (line) => line === printed);
    assert.ok(at >= 0 && at < firstCreate, `${printed}\n${arrayJoin(run.lines, '\n')}`);
  }
  const create = created(run);
  for (const part of ['--zone=us-central1-a', '--machine-type=e2-standard-4', '--network=default',
    '--image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud',
    '--boot-disk-size=50GB', '--boot-disk-type=pd-ssd', ...NODES]) {
    assert.ok(stringIncludes(create, part), part);
  }
  assert.ok(stringIncludes(called(run, /firewall-rules create/u)[0],
    '--allow=tcp:1-65535,udp:1-65535,icmp'));
  assert.deepEqual(run.instances, NODES);
  for (const exported of ['IMAGE_FAMILY="ubuntu-2404-lts-amd64"', 'IMAGE_PROJECT="ubuntu-os-cloud"',
    'BOOT_DISK_SIZE="50GB"', 'BOOT_DISK_TYPE="pd-ssd"',
    'FIREWALL_ALLOW="tcp:1-65535,udp:1-65535,icmp"']) {
    assert.ok(arraySome(run.lines, (line) => line === `export ${exported}`), exported);
  }
  const named = runScript({env: {BOOT_DISK_SIZE: '100GB', BOOT_DISK_TYPE: 'pd-balanced',
    FIREWALL_ALLOW: 'tcp:8080-8090'}});
  assert.ok(stringIncludes(created(named), '--boot-disk-size=100GB --boot-disk-type=pd-balanced'));
  assert.ok(stringIncludes(called(named, /firewall-rules create/u)[0], '--allow=tcp:8080-8090'));
  const noAccount = runScript({flags: ['no-account']});
  assert.equal(noAccount.status, 1);
  assert.ok(stringIncludes(noAccount.stderr, 'no active gcloud account'), noAccount.stderr);
  assert.deepEqual(called(noAccount, / create /u), []);
});

test('create: every VM is created with the provider-enforced lifetime bound, rendered from ' +
  'its one definition: maxRunDuration, DELETE on expiry, boot disk deleted with the VM', () => {
  for (const [seconds, args] of [[LIFETIME_SECONDS, LIFETIME_ARGS],
    ['1', ['--max-run-duration=1s', '--instance-termination-action=DELETE',
      '--boot-disk-auto-delete']]]) {
    const run = runScript({env: {VM_MAX_RUN_DURATION_SECONDS: seconds}});
    assert.equal(run.status, 0, run.stderr);
    created(run);
    assert.deepEqual(arrayFilter(run.createArgv, (arg) => !/^--/u.test(arg)), NODES);
    assert.deepEqual(run.instances, NODES);
    assert.deepEqual(run.lifetimes, arrayMap(NODES, () => args), 'every created VM carries it');
    assert.deepEqual(gcpVmLifetimeGcloudArgs(Number(seconds), 'bound'), args,
      'the script forwards exactly what the shared definition renders');
  }
});

test('create: an absent or empty lifetime bound is refused before any gcloud call or ' +
  'resource mutation; no VM is ever created unbounded', () => {
  for (const env of [{VM_MAX_RUN_DURATION_SECONDS: undefined},
    {VM_MAX_RUN_DURATION_SECONDS: ''}]) {
    refusedBeforeGcloud(runScript({env}), LIFETIME_NOT_SET);
  }
});

test('create: a malformed lifetime bound is refused before any gcloud call or resource ' +
  'mutation', () => {
  for (const seconds of MALFORMED_LIFETIMES) {
    refusedBeforeGcloud(runScript({env: {VM_MAX_RUN_DURATION_SECONDS: seconds}}),
      LIFETIME_MALFORMED);
  }
});

// The stand-in answers a pre-baked family as present: a probe would find it.
test('create: exactly the named image; never a probed family; half a name refused', () => {
  const defaulted = runScript();
  assert.ok(stringIncludes(created(defaulted),
    '--image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud'));
  assert.deepEqual(called(defaulted, /describe-from-family/u), []);
  const named = runScript({env: {IMAGE_FAMILY: 'lagrange-distributed-harness',
    IMAGE_PROJECT: 'bench-project'}});
  assert.equal(named.status, 0, named.stderr);
  assert.ok(stringIncludes(created(named),
    '--image-family=lagrange-distributed-harness --image-project=bench-project'));
  for (const half of [{IMAGE_FAMILY: 'lagrange-distributed-harness'},
    {IMAGE_PROJECT: 'bench-project'}]) {
    refusedBeforeGcloud(runScript({env: half}),
      'IMAGE_FAMILY and IMAGE_PROJECT name one image together; set both or neither.');
  }
});

// A lookup would find something (CP-12): gcloud config answers a project,
// USER is set and three keys are planted in HOME; the script still refuses.
test('create: PROJECT_ID, SSH_USER and the SSH public key file are named; none is looked up ' +
  'though each could be found; VMs only ever carry the named key', () => {
  refusedBeforeGcloud(runScript({env: {PROJECT_ID: ''}}), 'PROJECT_ID is not set');
  refusedBeforeGcloud(runScript({env: {SSH_USER: ''}}), 'SSH_USER is not set');
  refusedBeforeGcloud(runScript({env: {SSH_PUBLIC_KEY_FILE: ''}}),
    'SSH_PUBLIC_KEY_FILE is not set');
  refusedBeforeGcloud(runScript({env: {SSH_PUBLIC_KEY_FILE: '/nonexistent/key.pub'}}),
    'SSH_PUBLIC_KEY_FILE /nonexistent/key.pub does not exist, is not readable or is empty');
  const run = runScript();
  const create = created(run);
  assert.ok(stringIncludes(create,
    '--metadata=ssh-keys=bench:ssh-ed25519 AAAAC3Nza bench@controller'));
  assert.equal(stringIncludes(create, 'PLANTED'), false, 'a planted key is never used');
  assert.ok(arraySome(run.lines, (line) => line === `[gcp] ssh user bench, key ${run.key}`));
});

// CP-8: a rule of the script's name that this run did not create is never
// reused, whatever its contents; teardown removes it and a fresh run creates it.
test('create: an existing firewall rule is refused before anything is created, matching or ' +
  'not; teardown removes it and a fresh run creates its own', () => {
  for (const contents of ['tcp:1-65535,udp:1-65535,icmp from lagrange-bench-node',
    'tcp:22 from 0.0.0.0/0']) {
    const run = runScript({firewall: {'lagrange-bench-internal': contents}});
    assert.equal(run.status, 1);
    assert.ok(stringIncludes(run.stderr, 'firewall rule lagrange-bench-internal already exists ' +
      'in bench-project; it is not reused: run ./docs/benchmarks/cloud/provision-gcp.sh ' +
      '--teardown'), run.stderr);
    assert.deepEqual(called(run, / create /u), []);
  }
  const torn = runScript({args: ['--teardown'],
    firewall: {'lagrange-bench-internal': 'tcp:22 from 0.0.0.0/0'}});
  assert.equal(torn.status, 0, torn.stderr);
  assert.deepEqual(torn.firewall, []);
  const fresh = runScript();
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(called(fresh, /^gcloud compute firewall-rules create lagrange-bench-internal /u)
    .length, 1);
  assert.ok(stringIncludes(called(fresh, /firewall-rules create/u)[0], '--network=default'));
  const unknown = runScript({flags: ['fail-firewall-list']});
  assert.equal(unknown.status, 1);
  assert.ok(stringIncludes(unknown.stderr,
    'could not ask whether firewall rule lagrange-bench-internal exists'));
  assert.deepEqual(called(unknown, / create /u), []);
});

test('create: the startup script installs docker.io and git unconditionally; a VM without an ' +
  'address fails naming it', () => {
  const run = runScript();
  assert.ok(stringIncludes(run.startup, '\nexport DEBIAN_FRONTEND=noninteractive\n'), run.startup);
  assert.ok(stringIncludes(run.startup, 'DPkg::Lock::Timeout='), run.startup);
  assert.ok(stringIncludes(run.startup, 'Acquire::Retries=3'), run.startup);
  assert.ok(stringIncludes(run.startup, '\napt_run update -y\n'), run.startup);
  assert.ok(stringIncludes(run.startup, '\napt_run install -y docker.io git\n'), run.startup);
  assert.equal(stringIncludes(run.startup, 'command -v'), false);
  const noAddress = runScript({flags: ['no-external-lagrange-bench-4']});
  assert.equal(noAddress.status, 1);
  assert.ok(stringIncludes(noAddress.stderr, 'VM lagrange-bench-4 has no internal or external ' +
    'address'), noAddress.stderr);
  assert.equal(arraySome(noAddress.lines, (line) => /^export HOSTS=/u.test(line)), false);
});

test('create: emitted startup script recovers from first-boot apt lock contention and fails ' +
  'boundedly when apt never succeeds', (t) => {
  const run = runScript();
  assert.equal(run.status, 0, run.stderr);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provision-gcp-startup-'));
  t.after(() => fs.rmSync(workDir, {recursive: true, force: true}));
  const startupFile = path.join(workDir, 'startup.sh');
  fs.writeFileSync(startupFile, run.startup, {mode: 0o755});
  const binDir = path.join(workDir, 'bin');
  fs.mkdirSync(binDir);
  const aptCallsFile = path.join(workDir, 'apt.log');
  const systemctlCallsFile = path.join(workDir, 'systemctl.log');
  const failCountFile = path.join(workDir, 'fail-remaining.txt');
  fs.writeFileSync(path.join(binDir, 'apt-get'), arrayJoin([
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'printf \'DEBIAN_FRONTEND=%s %s\\n\' "${DEBIAN_FRONTEND:-}" "$*" >> ' +
      JSON.stringify(aptCallsFile),
    `rem="$(cat ${JSON.stringify(failCountFile)})"`,
    'if [ "${rem}" -gt 0 ]; then',
    `  printf '%s\\n' "$((rem - 1))" > ${JSON.stringify(failCountFile)}`,
    '  echo "E: Could not get lock /var/lib/apt/lists/lock." >&2',
    '  exit 100',
    'fi',
    'exit 0',
  ], '\n'), {mode: 0o755});
  fs.writeFileSync(path.join(binDir, 'systemctl'), arrayJoin([
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `printf '%s\\n' "$*" >> ${JSON.stringify(systemctlCallsFile)}`,
  ], '\n'), {mode: 0o755});

  const runStartupWithFastClock = (initialFailures) => {
    fs.writeFileSync(aptCallsFile, '');
    fs.writeFileSync(systemctlCallsFile, '');
    fs.writeFileSync(failCountFile, `${initialFailures}\n`);
    return spawnSync(
      BASH,
      ['-c', 'sleep() { SECONDS=$((SECONDS + $1)); }; export -f sleep; exec "$@"',
        '_', BASH, startupFile],
      {
        encoding: 'utf8',
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          HOME: workDir,
        },
      },
    );
  };

  // Two transient first-boot lock failures during `apt-get update` recover and complete install.
  const recovered = runStartupWithFastClock(2);
  assert.equal(recovered.status, 0, recovered.stderr);
  const aptLines = arrayFilter(
    stringSplit(stringTrim(fs.readFileSync(aptCallsFile, 'utf8')), '\n'),
    Boolean,
  );
  assert.equal(aptLines.length, 4, arrayJoin(aptLines, '\n'));
  for (const line of aptLines) {
    assert.ok(stringIncludes(line, 'DEBIAN_FRONTEND=noninteractive '), line);
    assert.ok(stringIncludes(line, '-o DPkg::Lock::Timeout='), line);
    assert.ok(stringIncludes(line, '-o Acquire::Retries=3 '), line);
  }
  assert.ok(stringIncludes(aptLines[0], 'update -y'), aptLines[0]);
  assert.ok(stringIncludes(aptLines[2], 'update -y'), aptLines[2]);
  assert.ok(stringIncludes(aptLines[3], 'install -y docker.io git'), aptLines[3]);
  assert.equal(stringTrim(fs.readFileSync(systemctlCallsFile, 'utf8')), 'enable --now docker');

  // Persistent apt failure exits non-zero at the 240s bound without enabling docker.
  const boundedFailure = runStartupWithFastClock(999);
  assert.notEqual(boundedFailure.status, 0);
  const failedLines = arrayFilter(
    stringSplit(stringTrim(fs.readFileSync(aptCallsFile, 'utf8')), '\n'),
    Boolean,
  );
  assert.ok(failedLines.length >= 2 && failedLines.length <= 60, arrayJoin(failedLines, '\n'));
  assert.equal(stringTrim(fs.readFileSync(systemctlCallsFile, 'utf8')), '');
});

test('teardown: reports deleted, already absent and failed; any failure exits non-zero naming ' +
  'what may still be billed; complete only after asking that none remains', () => {
  const rule = {'lagrange-bench-internal': 'created by an earlier run'};
  // A creation-only setting cannot prevent cleanup of already-created resources.
  const all = runScript({args: ['--teardown'], instances: NODES, firewall: rule,
    env: {VM_MAX_RUN_DURATION_SECONDS: MALFORMED_LIFETIMES[0]}});
  assert.equal(all.status, 0, all.stderr);
  const firstDelete = arrayFindIndex(all.lines, (l) => / delete /u.test(l));
  const accountAt = arrayFindIndex(all.lines, (l) =>
    l === '[gcp] gcloud account bench-operator@example.iam.gserviceaccount.com, project bench-project');
  assert.ok(accountAt >= 0 && accountAt < firstDelete, arrayJoin(all.lines, '\n'));
  for (const node of NODES) assert.ok(arraySome(all.lines, (l) => l === `[gcp] deleted VM ${node}`));
  assert.ok(arraySome(all.lines, (l) => l === '[gcp] deleted firewall rule lagrange-bench-internal'));
  assert.deepEqual(all.instances, []);
  assert.ok(arraySome(all.lines, (l) => l === '[gcp] Teardown complete: no VM of lagrange-bench ' +
    'remains in bench-project/us-central1-a.'));
  const none = runScript({args: ['--teardown'], env: {VM_MAX_RUN_DURATION_SECONDS: undefined}});
  assert.equal(none.status, 0, none.stderr);
  assert.ok(arraySome(none.lines, (l) => l === '[gcp] VM lagrange-bench-1 already absent'));
  assert.ok(arraySome(none.lines,
    (l) => l === '[gcp] firewall rule lagrange-bench-internal already absent'));
  assert.deepEqual(called(none, /delete/u), []);
  const notComplete = (run, named) => {
    assert.equal(run.status, 1);
    assert.ok(stringIncludes(run.stderr, 'may still be billed'), run.stderr);
    assert.ok(stringIncludes(run.stderr, named), run.stderr);
    assert.equal(arraySome(run.lines, (l) => /Teardown complete/u.test(l)), false);
  };
  const deleteFailed = runScript({args: ['--teardown'], instances: NODES, firewall: rule,
    flags: ['fail-delete-lagrange-bench-3']});
  notComplete(deleteFailed, 'VM lagrange-bench-3');
  assert.ok(stringIncludes(deleteFailed.stderr, '[gcp] FAILED to delete VM lagrange-bench-3'));
  assert.ok(stringIncludes(deleteFailed.stderr, 'may still be billed: VM lagrange-bench-3; '));
  assert.equal(arraySome(deleteFailed.lines, (l) => l === '[gcp] deleted VM lagrange-bench-3'),
    false);
  notComplete(runScript({args: ['--teardown'], instances: NODES, firewall: rule,
    flags: ['sticky-lagrange-bench-5']}), 'VM lagrange-bench-5 (still present)');
  const ruleFailed = runScript({args: ['--teardown'], instances: NODES, firewall: rule,
    flags: ['fail-firewall-delete']});
  notComplete(ruleFailed, 'firewall rule lagrange-bench-internal');
  assert.ok(stringIncludes(ruleFailed.stderr,
    '[gcp] FAILED to delete firewall rule lagrange-bench-internal'));
  notComplete(runScript({args: ['--teardown'], instances: NODES, firewall: rule,
    flags: ['fail-firewall-list']}),
  'firewall rule lagrange-bench-internal (could not ask whether it exists)');
  const blind = runScript({args: ['--teardown'], instances: NODES, flags: ['fail-list']});
  assert.equal(blind.status, 1);
  assert.ok(stringIncludes(blind.stderr, 'nothing was deleted'), blind.stderr);
  assert.deepEqual(called(blind, /delete/u), []);
  const noAccount = runScript({args: ['--teardown'], instances: NODES, firewall: rule,
    flags: ['no-account']});
  assert.equal(noAccount.status, 1);
  assert.ok(stringIncludes(noAccount.stderr, 'no active gcloud account'), noAccount.stderr);
  assert.deepEqual(called(noAccount, /delete/u), []);
  refusedBeforeGcloud(runScript({args: ['--teardown'], env: {PROJECT_ID: ''}}),
    'PROJECT_ID is not set');
});

test('--place: every value the create step printed is required (usage, exit 2, nothing run); ' +
  'runs the runner\'s --provision with them and the operator\'s options', () => {
  const printed = {HOSTS: '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9', SSH_HOSTS: '1.2.3.4',
    SSH_USER: 'bench', IMAGE_FAMILY: 'ubuntu-2404-lts-amd64', IMAGE_PROJECT: 'ubuntu-os-cloud',
    BOOT_DISK_SIZE: '50GB', BOOT_DISK_TYPE: 'pd-ssd',
    FIREWALL_ALLOW: 'tcp:1-65535,udp:1-65535,icmp'};
  const place = (env) => runScript({args: ['--place', '--client-checkout', '/srv/c'], env});
  for (const missing of ['HOSTS', 'SSH_HOSTS', 'SSH_USER', 'IMAGE_FAMILY', 'IMAGE_PROJECT',
    'BOOT_DISK_SIZE', 'BOOT_DISK_TYPE', 'FIREWALL_ALLOW']) {
    const run = place({...printed, [missing]: ''});
    assert.equal(run.status, 2, missing);
    assert.ok(stringIncludes(run.stderr, `Error: ${missing} is not set: export it as the create ` +
      'step printed'), run.stderr);
    assert.equal(run.nodeArgv, null, `${missing}: nothing ran`);
  }
  const run = place({...printed, VM_MAX_RUN_DURATION_SECONDS: MALFORMED_LIFETIMES[0]});
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.nodeArgv, [
    RUNNER,
    '--execution-target', 'gcp', '--provision', '--hosts', printed.HOSTS,
    '--ssh-hosts', '1.2.3.4', '--ssh-user', 'bench', '--vm-image-family', 'ubuntu-2404-lts-amd64',
    '--vm-image-project', 'ubuntu-os-cloud', '--vm-boot-disk-size', '50GB',
    '--vm-boot-disk-type', 'pd-ssd', '--vm-firewall-allow', 'tcp:1-65535,udp:1-65535,icmp',
    '--client-checkout', '/srv/c']);
  assert.deepEqual(run.calls, []);
});

test('strict gcloud mock reproduces unquoted filter bug and rejects unquoted alternation', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcloud-strict-filter-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  fs.mkdirSync(bin, {recursive: true});
  const gcloudBin = path.join(bin, 'gcloud');
  fs.writeFileSync(gcloudBin, GCLOUD, {mode: 0o755});
  seedGcloudState(state, {
    instances: ['lagrange-bench-1', 'lagrange-bench-4', 'other-prefix-1'],
  });
  const unquoted = spawnSync(gcloudBin, [
    'compute', 'instances', 'list',
    '--filter=name~^lagrange-bench-(1|2|3|4)$',
    '--format=value(name)',
  ], {encoding: 'utf8', env: {...process.env, GCLOUD_STATE: state}});
  assert.equal(unquoted.status, 0);
  assert.equal(stringTrim(unquoted.stdout), '', 'unquoted alternation must return empty like real gcloud');
  assert.ok(fs.existsSync(path.join(state, 'unquoted-filters')));

  const quoted = spawnSync(gcloudBin, [
    'compute', 'instances', 'list',
    '--filter=name~"^lagrange-bench-[0-9]+$"',
    '--format=value(name)',
  ], {encoding: 'utf8', env: {...process.env, GCLOUD_STATE: state}});
  assert.equal(quoted.status, 0);
  assert.deepEqual(
    arrayFilter(stringSplit(quoted.stdout, '\n'), Boolean).sort(),
    ['lagrange-bench-1', 'lagrange-bench-4'],
  );
});

test('custody & teardown across all supported VM counts (2, 4, 6, 8, 16) with ledger tracking and repeated idempotent teardown', () => {
  const unrelatedVms = ['lagrange-bench-other-1', 'lagrange-ci-runner', 'other-prefix-1'];
  const unrelatedDisks = ['lagrange-bench-other-1', 'lagrange-ci-runner', 'other-prefix-1'];
  const unrelatedFw = {
    'lagrange-ci-runner-internal': 'keep',
    'other-prefix-internal': 'keep',
  };
  for (const vmCount of [2, 4, 6, 8, 16]) {
    const expectedVms = arrayMap(
      Array.from({length: vmCount}, (_u, i) => i + 1),
      (n) => `lagrange-bench-${n}`,
    ).sort();
    const createdRun = runScript({
      env: {CLUSTER_VM_COUNT: String(vmCount)},
      instances: unrelatedVms,
      disks: unrelatedDisks,
      firewall: unrelatedFw,
    });
    assert.equal(createdRun.status, 0, `create vmCount=${vmCount}: ${createdRun.stderr}`);
    assert.deepEqual(createdRun.unquotedFilters, [], `unquoted filters on create vmCount=${vmCount}`);
    assert.deepEqual(createdRun.instances, [...expectedVms, ...unrelatedVms].sort());
    assert.deepEqual(createdRun.disks, [...expectedVms, ...unrelatedDisks].sort());

    const ledgerAfterCreate = readCampaignSpendLedger(createdRun.ledgerFile);
    const resId = ledgerAfterCreate.prefixes['lagrange-bench'].lastReservationId;
    const res = ledgerAfterCreate.reservations[resId];
    assert.deepEqual(res.resources.instances, expectedVms);
    assert.deepEqual(res.resources.observedInstances, expectedVms);
    assert.deepEqual(res.resources.disks, expectedVms);
    assert.deepEqual(res.resources.observedDisks, expectedVms);
    assert.equal(res.resources.observedFirewallRule, 'lagrange-bench-internal');

    // Teardown WITHOUT CLUSTER_VM_COUNT exported must still discover and clean ALL VMs!
    const torn = runScript({
      args: ['--teardown'],
      sharedDir: createdRun.dir,
      env: {GCP_SPEND_LEDGER_FILE: createdRun.ledgerFile},
    });
    assert.equal(torn.status, 0, `teardown vmCount=${vmCount}: ${torn.stderr}`);
    assert.deepEqual(torn.unquotedFilters, [], `unquoted filters on teardown vmCount=${vmCount}`);
    assert.deepEqual(torn.instances, unrelatedVms);
    assert.deepEqual(torn.disks, unrelatedDisks);
    assert.deepEqual(torn.firewall, Object.keys(unrelatedFw).sort());
    assert.ok(called(torn, /^gcloud compute instances describe /u).length >= vmCount);
    assert.ok(called(torn, /^gcloud compute disks describe /u).length >= vmCount);
    assert.ok(called(torn, /^gcloud compute firewall-rules describe /u).length >= 1);

    const ledgerAfterTeardown = readCampaignSpendLedger(createdRun.ledgerFile);
    assert.equal(ledgerAfterTeardown.reservations[resId].state, 'torn-down');
    assert.equal(ledgerAfterTeardown.reservations[resId].cleanupVerified, true);
    assert.equal(typeof ledgerAfterTeardown.reservations[resId].actualElapsedSeconds, 'number');
    assert.equal(ledgerAfterTeardown.prefixes['lagrange-bench'].active, false);
    assert.deepEqual(ledgerAfterTeardown.plans[res.planDigest].activeReservationIds, []);
    assert.deepEqual(
      ledgerAfterTeardown.allocations[res.campaignAllocationId].activeReservationIds, [],
    );
    assert.deepEqual(ledgerAfterTeardown.approvals[res.approvalKey].activeReservationIds, []);

    // Repeated idempotent teardown makes zero delete calls and still verifies absence via describe.
    const repeat = runScript({
      args: ['--teardown'],
      sharedDir: createdRun.dir,
      env: {GCP_SPEND_LEDGER_FILE: createdRun.ledgerFile},
    });
    assert.equal(repeat.status, 0, `repeat teardown vmCount=${vmCount}: ${repeat.stderr}`);
    assert.deepEqual(called(repeat, / delete /u), []);
    assert.deepEqual(repeat.instances, unrelatedVms);
    assert.deepEqual(repeat.disks, unrelatedDisks);
  }
});

test('teardown cleans orphaned persistent disks and fails closed on sticky disk, sticky firewall, or describe/list API errors keeping ledger active', () => {
  const unrelated = ['lagrange-ci-runner', 'other-prefix-1', 'lagrange-bench-other-1'];

  // 1. Orphaned disk (not auto-deleted with VM) is discovered and deleted cleanly.
  const orphanCreate = runScript({
    env: {CLUSTER_VM_COUNT: '4'},
    instances: unrelated,
    disks: unrelated,
  });
  assert.equal(orphanCreate.status, 0, orphanCreate.stderr);
  const orphanTorn = runScript({
    args: ['--teardown'],
    sharedDir: orphanCreate.dir,
    env: {GCP_SPEND_LEDGER_FILE: orphanCreate.ledgerFile},
    flags: ['orphan-disk-lagrange-bench-3'],
  });
  assert.equal(orphanTorn.status, 0, orphanTorn.stderr);
  assert.ok(arraySome(orphanTorn.lines, (l) => l === '[gcp] deleted disk lagrange-bench-3'));
  assert.deepEqual(orphanTorn.instances, unrelated.sort());
  assert.deepEqual(orphanTorn.disks, unrelated.sort());

  // 2. Sticky disk, sticky firewall, and describe/list API errors MUST fail closed and keep ledger active.
  const failCases = [
    {
      label: 'sticky-disk',
      flags: ['orphan-disk-lagrange-bench-2', 'sticky-disk-lagrange-bench-2'],
      expectedStderr: /disk lagrange-bench-2 \(still present\)/u,
    },
    {
      label: 'sticky-firewall',
      flags: ['sticky-firewall'],
      expectedStderr: /firewall rule lagrange-bench-internal \(still present\)/u,
    },
    {
      label: 'describe-instance-api-error',
      flags: ['fail-describe-instance-lagrange-bench-2'],
      expectedStderr: /VM lagrange-bench-2 \(could not confirm absent via describe\)/u,
    },
    {
      label: 'describe-disk-api-error',
      flags: ['fail-describe-disk-lagrange-bench-2'],
      expectedStderr: /disk lagrange-bench-2 \(could not confirm absent via describe\)/u,
    },
    {
      label: 'describe-firewall-api-error',
      flags: ['fail-describe-firewall'],
      expectedStderr: /firewall rule lagrange-bench-internal \(could not confirm absent via describe\)/u,
    },
    {
      label: 'post-delete-list-api-error',
      flags: ['fail-list-after-delete'],
      expectedStderr: /could not confirm they are gone/u,
    },
    {
      label: 'disk-list-api-error',
      flags: ['fail-disk-list'],
      expectedStderr: /disks of lagrange-bench \(could not confirm they are gone\)/u,
    },
  ];
  for (const tc of failCases) {
    const cRun = runScript({env: {CLUSTER_VM_COUNT: '4'}});
    assert.equal(cRun.status, 0, `${tc.label} create: ${cRun.stderr}`);
    const tRun = runScript({
      args: ['--teardown'],
      sharedDir: cRun.dir,
      env: {GCP_SPEND_LEDGER_FILE: cRun.ledgerFile},
      flags: tc.flags,
    });
    assert.equal(tRun.status, 1, `${tc.label}: must fail closed`);
    assert.match(tRun.stderr, /may still be billed/u, tc.label);
    assert.match(tRun.stderr, tc.expectedStderr, `${tc.label}: ${tRun.stderr}`);

    const ledger = readCampaignSpendLedger(cRun.ledgerFile);
    const resId = ledger.prefixes['lagrange-bench'].lastReservationId;
    const res = ledger.reservations[resId];
    assert.equal(res.state, 'cleanup-incomplete', tc.label);
    assert.equal(res.cleanupVerified, false, tc.label);
    assert.equal(ledger.prefixes['lagrange-bench'].active, true, `${tc.label}: prefix must stay active`);
    assert.deepEqual(ledger.plans[res.planDigest].activeReservationIds, [resId],
      `${tc.label}: plan hold must stay active`);
    assert.deepEqual(ledger.allocations[res.campaignAllocationId].activeReservationIds, [resId],
      `${tc.label}: allocation hold must stay active`);
    assert.deepEqual(ledger.approvals[res.approvalKey].activeReservationIds, [resId],
      `${tc.label}: approval hold must stay active`);
  }
});

test('partial-create failure with sticky VM leaves ledger active and preserves unrelated resources', () => {
  const unrelated = ['lagrange-ci-runner', 'other-prefix-1'];
  const run = runScript({
    env: {CLUSTER_VM_COUNT: '4'},
    instances: unrelated,
    disks: unrelated,
    firewall: {'other-prefix-internal': 'keep'},
    flags: ['fail-create-after-2', 'sticky-lagrange-bench-1'],
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /partial-create cleanup incomplete; may still be billed: VM lagrange-bench-1/u);
  assert.deepEqual(run.instances, ['lagrange-bench-1', ...unrelated].sort());
  assert.deepEqual(run.firewall, ['other-prefix-internal']);
  const ledger = readCampaignSpendLedger(run.ledgerFile);
  const resId = ledger.prefixes['lagrange-bench'].lastReservationId;
  const res = ledger.reservations[resId];
  assert.equal(res.state, 'cleanup-incomplete');
  assert.equal(res.cleanupVerified, false);
  assert.equal(ledger.prefixes['lagrange-bench'].active, true);
  assert.deepEqual(ledger.plans[res.planDigest].activeReservationIds, [resId]);
  assert.deepEqual(ledger.approvals[res.approvalKey].activeReservationIds, [resId]);
});

test('teardown disk & instance filters exclude unrelated numeric-suffix campaigns while deleting ' +
  'campaign boot and alpha-suffixed data disks', () => {
  const unrelatedCampaignDisks = [
    'lagrange-bench-20261204-1',
    'lagrange-bench-043-1',
    'lagrange-bench-043',
    'lagrange-bench-17',
    'lagrange-bench-1-1',
  ];
  const campaignVms = [
    'lagrange-bench-1', 'lagrange-bench-2', 'lagrange-bench-3', 'lagrange-bench-4',
  ];
  const campaignDisks = [...campaignVms, 'lagrange-bench-2-data'];
  const torn = runScript({
    args: ['--teardown'],
    env: {CLUSTER_VM_COUNT: '4'},
    instances: [...campaignVms, 'lagrange-bench-20261204-1', 'lagrange-bench-043-1'],
    disks: [...campaignDisks, ...unrelatedCampaignDisks],
    firewall: {'lagrange-bench-internal': 'rule', 'lagrange-bench-043-internal': 'keep'},
  });
  assert.equal(torn.status, 0, torn.stderr);
  assert.deepEqual(torn.unquotedFilters, [], 'quoted ordinal filters satisfy strict gcloud mock');
  assert.deepEqual(torn.instances, ['lagrange-bench-043-1', 'lagrange-bench-20261204-1']);
  assert.deepEqual(torn.disks, [...unrelatedCampaignDisks].sort());
  assert.deepEqual(torn.firewall, ['lagrange-bench-043-internal']);
  assert.ok(arraySome(torn.lines, (l) => l === '[gcp] deleted disk lagrange-bench-2-data'));
  assert.deepEqual(
    called(
      torn,
      /lagrange-bench-20261204-1|lagrange-bench-043|lagrange-bench-17|lagrange-bench-1-1/u,
    ),
    [],
    'unrelated numeric-suffix resources must never be deleted or described',
  );
});

test('create: executes exactly 1 JSON describe per VM (never 3x), preserves ordered HOSTS/SSH_HOSTS, and fails closed with rollback on identity/address violations', () => {
  for (const vmCount of [4, 6, 8]) {
    const run = runScript({env: {CLUSTER_VM_COUNT: String(vmCount)}});
    assert.equal(run.status, 0, `vmCount=${vmCount}: ${run.stderr}`);
    const describes = called(run, /^gcloud compute instances describe /u);
    assert.equal(describes.length, vmCount,
      `expected exactly 1 describe per VM (${vmCount}), got ${describes.length}:\n${describes.join('\n')}`);
    for (const line of describes) {
      assert.ok(stringIncludes(line, '--format=json'), line);
      assert.equal(stringIncludes(line, 'networkIP'), false, line);
      assert.equal(stringIncludes(line, 'natIP'), false, line);
    }
    const ordinals = Array.from({length: vmCount}, (_unused, idx) => idx + 1);
    const expectedHosts = `export HOSTS="${arrayMap(ordinals, (n) => `10.128.0.${n}`).join(',')}"`;
    const expectedSsh = `export SSH_HOSTS="${arrayMap(ordinals, (n) => `34.0.0.${n}`).join(',')}"`;
    assert.ok(arraySome(run.lines, (l) => l === expectedHosts), expectedHosts);
    assert.ok(arraySome(run.lines, (l) => l === expectedSsh), expectedSsh);
  }

  const unrelated = ['unrelated-vm-keep'];
  const failCases = [
    {
      label: 'mismatched-instance-name',
      flags: ['wrong-name-lagrange-bench-2'],
      expectedStderr: /VM lagrange-bench-2 readback instance name \(wrong-lagrange-bench-2\) != expected \(lagrange-bench-2\)/u,
      expectActive: false,
    },
    {
      label: 'missing-internal-ip',
      flags: ['no-internal-lagrange-bench-3'],
      expectedStderr: /VM lagrange-bench-3 has no internal or external address/u,
      expectActive: false,
    },
    {
      label: 'missing-external-ip',
      flags: ['no-external-lagrange-bench-4'],
      expectedStderr: /VM lagrange-bench-4 has no internal or external address/u,
      expectActive: false,
    },
    {
      label: 'describe-api-error',
      flags: ['fail-describe-instance-lagrange-bench-2'],
      expectedStderr: /could not read back created VM lagrange-bench-2 for lifetime verification/u,
      expectActive: true,
    },
  ];
  for (const tc of failCases) {
    const run = runScript({
      env: {CLUSTER_VM_COUNT: '4'},
      instances: unrelated,
      disks: unrelated,
      firewall: {'unrelated-fw': 'keep'},
      flags: tc.flags,
    });
    assert.equal(run.status, 1, `${tc.label}: must fail closed`);
    assert.match(run.stderr, tc.expectedStderr, `${tc.label}: ${run.stderr}`);
    assert.equal(arraySome(run.lines, (l) => /^export HOSTS=/u.test(l)), false, tc.label);
    assert.deepEqual(run.instances, unrelated, `${tc.label}: created VMs rolled back`);
    assert.deepEqual(run.disks, unrelated, `${tc.label}: created disks rolled back`);
    assert.deepEqual(run.firewall, ['unrelated-fw'], `${tc.label}: created firewall rolled back`);
    const ledger = readCampaignSpendLedger(run.ledgerFile);
    assert.equal(ledger.prefixes['lagrange-bench'].active, tc.expectActive,
      `${tc.label}: ledger active=${tc.expectActive}`);
  }
});

test('teardown: parallel deletes and absence checks fold partial failures in deterministic order and keep single-arg delete calls', () => {
  const cRun = runScript({env: {CLUSTER_VM_COUNT: '6'}});
  assert.equal(cRun.status, 0, cRun.stderr);
  const tRun = runScript({
    args: ['--teardown'],
    sharedDir: cRun.dir,
    env: {GCP_SPEND_LEDGER_FILE: cRun.ledgerFile},
    flags: [
      'fail-delete-lagrange-bench-2',
      'fail-delete-lagrange-bench-5',
      'orphan-disk-lagrange-bench-4',
      'sticky-disk-lagrange-bench-4',
    ],
  });
  assert.equal(tRun.status, 1, 'partial teardown failure must exit non-zero');
  const vmDeletes = called(tRun, /^gcloud compute instances delete /u);
  assert.equal(vmDeletes.length, 6, 'single-arg delete per VM');
  for (const line of vmDeletes) {
    assert.match(line, /^gcloud compute instances delete lagrange-bench-[1-6] --project=/u);
  }
  const idxVm2 = stringIndexOf(tRun.stderr, 'VM lagrange-bench-2; ');
  const idxVm5 = stringIndexOf(tRun.stderr, 'VM lagrange-bench-5; ');
  const idxDisk4 = stringIndexOf(tRun.stderr, 'disk lagrange-bench-4 (still present)');
  assert.ok(idxVm2 >= 0 && idxVm5 > idxVm2 && idxDisk4 > idxVm5,
    `expected deterministic failure order in stderr:\n${tRun.stderr}`);
  const ledger = readCampaignSpendLedger(cRun.ledgerFile);
  const resId = ledger.prefixes['lagrange-bench'].lastReservationId;
  assert.equal(ledger.reservations[resId].state, 'cleanup-incomplete');
  assert.equal(ledger.reservations[resId].cleanupVerified, false);
  assert.equal(ledger.prefixes['lagrange-bench'].active, true);
});

test('readback batch records all parseable observed instances and disks into spend ledger even on partial readback violation', () => {
  const cRun = runScript({env: {CLUSTER_VM_COUNT: '2'}});
  assert.equal(cRun.status, 0, cRun.stderr);
  const ledgerBefore = readCampaignSpendLedger(cRun.ledgerFile);
  const resId = ledgerBefore.prefixes['lagrange-bench'].lastReservationId;
  const admitScript = path.join(ROOT, 'docs/benchmarks/cloud/gcp-spend-admission.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-rb-partial-'));
  try {
    const vm1Path = path.join(tmp, 'vm1.json');
    const vm2Path = path.join(tmp, 'vm2.json');
    const vm3Path = path.join(tmp, 'vm3.json');
    const validVm = (name, disk, ip) => ({
      name,
      scheduling: {maxRunDuration: {seconds: '25200'}, instanceTerminationAction: 'DELETE'},
      disks: [
        {boot: true, autoDelete: true, deviceName: name, source: `zones/us-central1-a/disks/${name}`},
        {boot: false, autoDelete: false, deviceName: disk, source: `zones/us-central1-a/disks/${disk}`},
      ],
      networkInterfaces: [{networkIP: ip, accessConfigs: [{natIP: `34.0.0.${stringSplit(ip, '.')[3]}`}]}],
    });
    fs.writeFileSync(vm1Path, JSON.stringify(validVm('lagrange-bench-1', 'extra-disk-1', '10.0.0.1')));
    // VM 2 has a lifetime violation AND an attached non-prefix disk that must still be recorded!
    const badVm2 = validVm('lagrange-bench-2', 'extra-disk-2', '10.0.0.2');
    badVm2.scheduling.instanceTerminationAction = 'STOP';
    fs.writeFileSync(vm2Path, JSON.stringify(badVm2));
    fs.writeFileSync(vm3Path, JSON.stringify(validVm('lagrange-bench-3', 'extra-disk-3', '10.0.0.3')));

    const res = spawnSync(process.execPath, [
      admitScript,
      '--verify-readback-batch',
      '--expected-max-run-duration-seconds', '25200',
      '--ledger-file', cRun.ledgerFile,
      '--reservation-id', resId,
      '--readback-entry', `lagrange-bench-1=${vm1Path}`,
      '--readback-entry', `lagrange-bench-2=${vm2Path}`,
      '--readback-entry', `lagrange-bench-3=${vm3Path}`,
    ], {encoding: 'utf8'});
    assert.equal(res.status, 1, 'batch with violation must fail closed');
    assert.match(res.stderr, /instanceTerminationAction/u);
    const ledgerAfter = readCampaignSpendLedger(cRun.ledgerFile);
    const observedDisks = ledgerAfter.reservations[resId].resources.observedDisks;
    assert.equal(arraySome(observedDisks, (d) => d === 'extra-disk-1'), true);
    assert.equal(arraySome(observedDisks, (d) => d === 'extra-disk-2'), true);
    assert.equal(arraySome(observedDisks, (d) => d === 'extra-disk-3'), true);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('teardown interrupted by SIGTERM exits 143, cleans temp dirs, and marks spend ledger cleanup-incomplete', async () => {
  const cRun = runScript({env: {CLUSTER_VM_COUNT: '4'}});
  assert.equal(cRun.status, 0, cRun.stderr);
  const binDir = path.join(cRun.dir, 'bin-sigterm');
  fs.mkdirSync(binDir, {recursive: true});
  const realMock = path.join(cRun.dir, 'bin', 'gcloud');
  const wrapper = path.join(binDir, 'gcloud');
  const marker = path.join(cRun.dir, 'sigterm-ready');
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash
if [ "\${1:-}" = "compute" ] && [ "\${2:-}" = "instances" ] && [ "\${3:-}" = "delete" ]; then
  : > "${marker}"
  sleep 3
fi
exec "${realMock}" "$@"
`, {mode: 0o755});
  const env = {
    ...process.env,
    PATH: `${binDir}:${path.join(cRun.dir, 'bin')}:${process.env.PATH}`,
    HOME: cRun.dir,
    GCLOUD_STATE: path.join(cRun.dir, 'state'),
    PROJECT_ID: 'my-project',
    ZONE: 'us-central1-a',
    CLUSTER_PREFIX: 'lagrange-bench',
    CLUSTER_VM_COUNT: '4',
    GCP_SPEND_LEDGER_FILE: cRun.ledgerFile,
  };
  const {code, stderr} = await new Promise((resolve, reject) => {
    const child = spawn(BASH, [SCRIPT, '--teardown'], {env, stdio: ['ignore', 'pipe', 'pipe']});
    let errText = '';
    child.stderr.on('data', (chunk) => {
      errText += chunk;
    });
    const poller = setInterval(() => {
      if (fs.existsSync(marker)) {
        clearInterval(poller);
        child.kill('SIGTERM');
      }
    }, 25);
    const guard = setTimeout(() => {
      clearInterval(poller);
      child.kill('SIGKILL');
      reject(new Error('teardown SIGTERM test timed out'));
    }, 10_000);
    child.on('error', (err) => {
      clearInterval(poller);
      clearTimeout(guard);
      reject(err);
    });
    child.on('close', (exitCode) => {
      clearInterval(poller);
      clearTimeout(guard);
      resolve({code: exitCode, stderr: errText});
    });
  });
  assert.equal(code, 143, `expected SIGTERM trap exit 143, got ${code} stderr=${stderr}`);
  const ledger = readCampaignSpendLedger(cRun.ledgerFile);
  const resId = ledger.prefixes['lagrange-bench'].lastReservationId;
  assert.equal(ledger.reservations[resId].state, 'cleanup-incomplete');
  assert.equal(ledger.reservations[resId].cleanupVerified, false);
  assert.equal(ledger.prefixes['lagrange-bench'].active, true);
});

test('create: partial describe failure still records sibling non-prefix disks before rollback', () => {
  const unrelated = ['unrelated-vm-keep'];
  const run = runScript({
    env: {CLUSTER_VM_COUNT: '4'},
    instances: unrelated,
    disks: unrelated,
    firewall: {'unrelated-fw': 'keep'},
    flags: [
      ['extra-disk-lagrange-bench-1', 'custom-disk-x'],
      'fail-describe-instance-lagrange-bench-2',
    ],
  });
  assert.equal(run.status, 1, 'partial describe failure must fail closed');
  assert.match(
    run.stderr,
    /could not read back created VM lagrange-bench-2 for lifetime verification/u,
  );
  const ledger = readCampaignSpendLedger(run.ledgerFile);
  const resId = ledger.prefixes['lagrange-bench'].lastReservationId;
  const observedDisks = ledger.reservations[resId].resources.observedDisks;
  assert.equal(
    arraySome(observedDisks, (disk) => disk === 'custom-disk-x'),
    true,
    'non-prefix disk on sibling VM must be recorded before failing',
  );
  assert.deepEqual(
    run.disks,
    unrelated,
    'rollback must delete recorded non-prefix disk custom-disk-x without touching unrelated disks',
  );
  assert.deepEqual(run.instances, unrelated);
  assert.deepEqual(run.firewall, ['unrelated-fw']);
});

test('create: mismatched foreign readback JSON never records or deletes unrelated VM or disk', () => {
  const foreignJson = JSON.stringify({
    name: 'unrelated-prod-vm',
    scheduling: {maxRunDuration: {seconds: '25200'}, instanceTerminationAction: 'DELETE'},
    disks: [
      {
        boot: true,
        autoDelete: true,
        source: 'https://www.googleapis.com/compute/v1/projects/bench-project/zones/us-central1-a/disks/unrelated-prod-disk',
      },
    ],
    networkInterfaces: [{networkIP: '10.99.0.1', accessConfigs: [{natIP: '35.99.0.1'}]}],
  });
  const run = runScript({
    env: {CLUSTER_VM_COUNT: '4'},
    instances: ['unrelated-prod-vm'],
    disks: ['unrelated-prod-disk'],
    firewall: {'unrelated-fw': 'keep'},
    flags: [['foreign-readback-lagrange-bench-2', foreignJson]],
  });
  assert.equal(run.status, 1, 'mismatched foreign readback must fail closed');
  assert.match(
    run.stderr,
    /VM lagrange-bench-2 readback instance name \(unrelated-prod-vm\) != expected \(lagrange-bench-2\)/u,
  );
  const ledger = readCampaignSpendLedger(run.ledgerFile);
  const resId = ledger.prefixes['lagrange-bench'].lastReservationId;
  const resources = ledger.reservations[resId].resources;
  assert.equal(
    arraySome(resources.observedInstances, (inst) => inst === 'unrelated-prod-vm'),
    false,
    'foreign VM name must never be recorded into spend ledger',
  );
  assert.equal(
    arraySome(resources.observedDisks, (disk) => disk === 'unrelated-prod-disk'),
    false,
    'foreign VM disk must never be recorded into spend ledger',
  );
  assert.deepEqual(run.instances, ['unrelated-prod-vm'], 'unrelated VM must survive rollback');
  assert.deepEqual(run.disks, ['unrelated-prod-disk'], 'unrelated disk must survive rollback');
  assert.deepEqual(run.firewall, ['unrelated-fw'], 'unrelated firewall must survive rollback');
});

test('create interrupted by SIGTERM exits 143 (never 0) and second SIGTERM marks cleanup-incomplete', async () => {
  const runCreateWithSigterm = async ({sendSecondDuringCleanup}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provision-gcp-create-sigterm-'));
    const {bin, state, key} = prepareScriptWorkdir({
      dir,
      sharedDir: null,
      instances: [],
      disks: [],
      firewall: {},
      flags: [],
    });
    const spendEnv = writeSpendCustodyFixtures(dir, {CLUSTER_VM_COUNT: '4'});
    const binWrap = path.join(dir, 'bin-wrap');
    fs.mkdirSync(binWrap, {recursive: true});
    const realMock = path.join(bin, 'gcloud');
    const createMarker = path.join(dir, 'create-done');
    const deleteMarker = path.join(dir, 'cleanup-delete-started');
    const cleanupSleep = sendSecondDuringCleanup ? 'sleep 3' : 'true';
    fs.writeFileSync(path.join(binWrap, 'gcloud'), `#!/usr/bin/env bash
if [ "\${1:-}" = "compute" ] && [ "\${2:-}" = "instances" ] && [ "\${3:-}" = "create" ]; then
  trap '' TERM
  "${realMock}" "$@"
  rc=$?
  : > "${createMarker}"
  sleep 0.4
  exit "$rc"
fi
if [ "\${1:-}" = "compute" ] && [ "\${2:-}" = "instances" ] && [ "\${3:-}" = "delete" ]; then
  : > "${deleteMarker}"
  ${cleanupSleep}
fi
exec "${realMock}" "$@"
`, {mode: 0o755});
    const env = {
      ...process.env,
      PATH: `${binWrap}:${bin}:${process.env.PATH}`,
      HOME: dir,
      GCLOUD_STATE: state,
      USER: 'probed-user',
      PROJECT_ID: 'bench-project',
      ZONE: 'us-central1-a',
      CLUSTER_PREFIX: 'lagrange-bench',
      CLUSTER_VM_COUNT: '4',
      SSH_USER: 'bench',
      SSH_PUBLIC_KEY_FILE: key,
      VM_MAX_RUN_DURATION_SECONDS: LIFETIME_SECONDS,
      ...spendEnv,
    };
    const outcome = await new Promise((resolve, reject) => {
      const child = spawn(BASH, [SCRIPT], {env, stdio: ['ignore', 'pipe', 'pipe']});
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      let sentFirst = false;
      let sentSecond = false;
      const poller = setInterval(() => {
        if (!sentFirst && fs.existsSync(createMarker)) {
          sentFirst = true;
          child.kill('SIGTERM');
        }
        if (sendSecondDuringCleanup && sentFirst && !sentSecond && fs.existsSync(deleteMarker)) {
          sentSecond = true;
          child.kill('SIGTERM');
        }
      }, 20);
      const guard = setTimeout(() => {
        clearInterval(poller);
        child.kill('SIGKILL');
        reject(new Error('create SIGTERM test timed out'));
      }, 10_000);
      child.on('error', (err) => {
        clearInterval(poller);
        clearTimeout(guard);
        reject(err);
      });
      child.on('close', (code) => {
        clearInterval(poller);
        clearTimeout(guard);
        resolve({code, stdout, stderr});
      });
    });
    const ledger = readCampaignSpendLedger(spendEnv.GCP_SPEND_LEDGER_FILE);
    const resId = ledger.prefixes['lagrange-bench'].lastReservationId;
    const instances = fs.readdirSync(path.join(state, 'instances')).sort();
    const disks = fs.readdirSync(path.join(state, 'disks')).sort();
    fs.rmSync(dir, {recursive: true, force: true});
    return {
      ...outcome,
      reservation: ledger.reservations[resId],
      prefixActive: ledger.prefixes['lagrange-bench'].active,
      instances,
      disks,
    };
  };

  // 1. SIGTERM arriving while foreground gcloud instances create finishes with rc=0 MUST exit 143
  //    (never 0), print no HOSTS export, and roll back created resources cleanly.
  const first = await runCreateWithSigterm({sendSecondDuringCleanup: false});
  assert.equal(first.code, 143, `expected exit 143 on SIGTERM, got ${first.code} stderr=${first.stderr}`);
  assert.equal(stringIncludes(first.stdout, 'export HOSTS='), false);
  assert.deepEqual(first.instances, []);
  assert.deepEqual(first.disks, []);
  assert.equal(first.reservation.state, 'partial-create-cleaned');
  assert.equal(first.reservation.cleanupVerified, true);
  assert.equal(first.prefixActive, false);

  // 2. A second SIGTERM arriving during partial-create rollback MUST exit 143 and mark the ledger
  //    cleanup-incomplete with cleanupVerified=false.
  const second = await runCreateWithSigterm({sendSecondDuringCleanup: true});
  assert.equal(second.code, 143, `expected exit 143 on double SIGTERM, got ${second.code} stderr=${second.stderr}`);
  assert.equal(second.reservation.state, 'cleanup-incomplete');
  assert.equal(second.reservation.cleanupVerified, false);
  assert.equal(second.prefixActive, true);
});
