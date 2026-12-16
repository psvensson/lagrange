// Shared bash execution harness for docs/benchmarks/cloud/provision-gcp.sh tests.
// Only `gcloud` (strict stand-in fixture) and the --place runner invocation of `node`
// are replaced; the create step's lifetime rendering runs on the real node.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {
  arrayFilter,
  arrayJoin,
  arrayMap,
  stringIncludes,
  stringReplace,
  stringSplit,
  stringTrim,
} from '../real-product-captured-intrinsics.js';
import {
  COMPARATIVE_SCENARIO_B_SMOKE_PROFILE,
  buildCampaignSpendPreflight,
  buildComparativeCampaignManifest,
} from '../comparative-benchmark-campaign-manifest.js';
import {
  DEFAULT_US_CENTRAL1_PRICE_TABLE,
} from '../scenario-b-seven-node-budget-preflight.js';
import {
  buildStrictGcloudMockScript,
  seedGcloudState,
} from './gcp-gcloud-mock-fixture.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
export const SCRIPT = path.join(ROOT, 'docs/benchmarks/cloud/provision-gcp.sh');
export const BASH = stringTrim(spawnSync('sh', ['-c', 'command -v bash'], {encoding: 'utf8'}).stdout);
export const NODES = arrayMap([1, 2, 3, 4, 5, 6], (n) => `lagrange-bench-${n}`);
export const RUNNER = path.join(ROOT, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs');
// The provider contract every created VM carries (Compute Engine maxRunDuration,
// DELETE on expiry, boot disk deleted with the VM); seven hours by default here.
export const LIFETIME_SECONDS = '25200';
export const LIFETIME_ARGS = ['--max-run-duration=25200s', '--instance-termination-action=DELETE',
  '--boot-disk-auto-delete'];

export const GCLOUD = buildStrictGcloudMockScript();

function seedStandInState(dir, state, {
  instances,
  disks = [],
  firewall,
  flags,
  images = {},
  imageFamilies = {},
}) {
  seedGcloudState(state, {instances, disks, firewall, flags, images, imageFamilies});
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

export function writeSpendCustodyFixtures(dir, envOverrides = {}) {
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

export function prepareScriptWorkdir({
  dir, sharedDir, instances, disks, firewall, flags, images, imageFamilies,
}) {
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  fs.mkdirSync(bin, {recursive: true});
  fs.writeFileSync(path.join(bin, 'gcloud'), GCLOUD, {mode: 0o755});
  const nodeArgv = path.join(dir, 'node-argv.json');
  fs.writeFileSync(path.join(bin, 'node'), nodeStandIn(nodeArgv), {mode: 0o755});
  if (!sharedDir) {
    seedStandInState(dir, state, {instances, disks, firewall, flags, images, imageFamilies});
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
  images: Object.freeze({}),
  imageFamilies: Object.freeze({}),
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
export function runScript(options = {}) {
  const {args, env, instances, disks, firewall, flags, images, imageFamilies, sharedDir} = {
    ...DEFAULT_RUN_OPTIONS,
    ...options,
  };
  const dir = sharedDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'provision-gcp-'));
  const {bin, state, nodeArgv, key} = prepareScriptWorkdir({
    dir, sharedDir, instances, disks, firewall, flags, images, imageFamilies,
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

const MAX_CONCURRENT_ASYNC_RUNS = 6;
let activeAsyncRuns = 0;
const asyncRunWaiters = [];

function acquireAsyncRunSlot() {
  if (activeAsyncRuns < MAX_CONCURRENT_ASYNC_RUNS) {
    activeAsyncRuns += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => asyncRunWaiters.push(resolve));
}

function releaseAsyncRunSlot() {
  const next = asyncRunWaiters.shift();
  if (next) next();
  else activeAsyncRuns -= 1;
}

export async function withAsyncRunSlot(fn) {
  await acquireAsyncRunSlot();
  try {
    return await fn();
  } finally {
    releaseAsyncRunSlot();
  }
}

export async function runScriptAsync(options = {}) {
  await acquireAsyncRunSlot();
  try {
    const {args, env, instances, disks, firewall, flags, images, imageFamilies, sharedDir} = {
      ...DEFAULT_RUN_OPTIONS,
      ...options,
    };
    const dir = sharedDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'provision-gcp-'));
    const {bin, state, nodeArgv, key} = prepareScriptWorkdir({
      dir, sharedDir, instances, disks, firewall, flags, images, imageFamilies,
    });
    const spendEnv = resolveSpendEnv(args, dir, env);
    const logFile = path.join(state, 'log');
    const out = path.join(dir, 'out');
    fs.writeFileSync(logFile, '');
    fs.writeFileSync(out, '');
    const status = await new Promise((resolve, reject) => {
      const child = spawn(
        BASH,
        ['-c', `"$0" "$@" >> ${JSON.stringify(logFile)} 2>> ${JSON.stringify(out)}`,
          SCRIPT, ...args],
        {
          stdio: 'ignore',
          env: {
            PATH: `${bin}:${process.env.PATH}`, HOME: dir, GCLOUD_STATE: state,
            USER: 'probed-user', PROJECT_ID: 'bench-project', SSH_USER: 'bench',
            SSH_PUBLIC_KEY_FILE: key, VM_MAX_RUN_DURATION_SECONDS: LIFETIME_SECONDS,
            ...spendEnv, ...env,
          },
        },
      );
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });
    const ledgerFile = env.GCP_SPEND_LEDGER_FILE ?? spendEnv.GCP_SPEND_LEDGER_FILE ?? null;
    return collectScriptResult({
      status, dir, state, logFile, out, ledgerFile, nodeArgv, key,
    });
  } finally {
    releaseAsyncRunSlot();
  }
}

export function called(run, pattern) {
  return arrayFilter(run.calls, (line) => pattern.test(line));
}

export function refusedBeforeGcloud(run, message) {
  assert.equal(run.status, 2, run.stderr);
  assert.ok(stringIncludes(run.stderr, message), run.stderr);
  assert.deepEqual(run.calls, [], 'refused before any gcloud call');
  assert.deepEqual(run.instances, []);
  assert.deepEqual(run.firewall, [], 'refused before creating a firewall rule');
}

export function created(run) {
  const lines = called(run, /^gcloud compute instances create /u);
  assert.equal(lines.length, 1, arrayJoin(run.lines, '\n'));
  return lines[0];
}
