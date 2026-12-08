import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {
  BUILDER_PURPOSE,
  DEFAULT_BOOT_DISK_SIZE_GB,
  DEFAULT_BOOT_DISK_TYPE,
  DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS,
  DEFAULT_MACHINE_TYPE,
  DEFAULT_SOURCE_IMAGE_FAMILY,
  DEFAULT_SOURCE_IMAGE_PROJECT,
  DEFAULT_STORAGE_LOCATION,
  DEFAULT_VALIDATOR_MACHINE_TYPE,
  DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS,
  DEFAULT_ZONE,
  IMAGE_FAMILY,
  IMAGE_PURPOSE,
  NODE_VERSION,
  PREPARED_VALIDATION_STARTUP_SCRIPT,
  READY_MARKER,
  STARTUP_SCRIPT_PATH,
  VALIDATOR_PURPOSE,
  assertCloneIdentityUniqueness,
  buildBenchHostImage,
  buildBenchHostImagePlan,
  defaultImageName,
  definitionHash,
  parseArgs,
  recipeSha256,
  validateBenchHostImage,
} from '../../scripts/build-gcp-bench-host-image.js';
import {REMOTE_VALIDATION_PROBE_PYTHON} from '../../scripts/gcp-bench-host-image-constants.js';
import {readCampaignSpendLedger} from '../distributed/harness/gcp-spend-ledger-custody.js';

const AUTHORIZED_PROJECT = 'lagrange-bench-test-proj';
const AUTHORIZED_ENV = Object.freeze({
  LAGRANGE_AUTHORIZE_CLOUD_PROJECT: AUTHORIZED_PROJECT,
});
const FIXED_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const SHORT_COMMIT = '0123456789ab';
const RESOLVED_SOURCE_NAME = 'ubuntu-2404-noble-amd64-v20261201';
const RESOLVED_SOURCE_ID = '9876543210123456789';
const CREATED_IMAGE_ID = '1122334455667788990';
const VALIDATOR_IP = '34.88.10.20';
const DEFAULT_BUILD_RUN_ID = 'b1020304';
const DEFAULT_VAL_RUN_ID = 'a1b2c3';
const FUTURE_EXPIRES_AT = '2035-01-01T00:00:00Z';

function makeFingerprints(seedChar) {
  return {
    'ssh_host_ecdsa_key.pub': `sha256:${seedChar.repeat(63)}1`,
    'ssh_host_ed25519_key.pub': `sha256:${seedChar.repeat(63)}2`,
    'ssh_host_rsa_key.pub': `sha256:${seedChar.repeat(63)}3`,
  };
}

function makeTempSpendCustody(t, planOptions, {
  phase = 'build',
  approvalOverrides = {},
  ledgerPath = null,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-host-spend-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const plan = buildBenchHostImagePlan({
    project: AUTHORIZED_PROJECT,
    maxRunDurationSeconds: DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS,
    validatorMaxRunDurationSeconds: DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS,
    ...planOptions,
  }, {
    resolveRecipeCommit: () => FIXED_COMMIT,
    nowDate: new Date('2026-12-08T00:00:00Z'),
  });
  const spendPlan = plan.spendPlans[phase];
  const approval = {
    approvalId: `appr-${phase}-${spendPlan.imageName}`,
    approved: true,
    approvedBy: 'operator:test',
    expiresAt: FUTURE_EXPIRES_AT,
    approvedPlanDigest: spendPlan.planDigest,
    manifestDigest: spendPlan.manifestDigest,
    project: spendPlan.project,
    zone: spendPlan.zone,
    campaignAllocationId: spendPlan.campaignAllocationId,
    clusterPrefix: spendPlan.clusterPrefix,
    approvedMaxUsd: spendPlan.singleAttemptConservativeUpperBoundUsd,
    approvedMaxVmHours: spendPlan.singleAttemptClusterVmHours,
    approvedMaxLifetimeSeconds: spendPlan.maxRunDurationSeconds,
    approvedMaxAttempts: 1,
    allowAutomaticBillableRetries: false,
    ...approvalOverrides,
  };
  const spendLedger = ledgerPath || path.join(dir, 'spend-ledger.json');
  const spendApproval = path.join(dir, 'spend-approval.json');
  fs.writeFileSync(spendApproval, JSON.stringify(approval, null, 2), 'utf8');
  return {dir, plan, spendPlan, approval, spendLedger, spendApproval};
}

function notFound(resource = 'resource') {
  return new Error(`ERROR: (gcloud) The ${resource} was not found`);
}

function createMockGcloud(handlers, calls = []) {
  return (args) => {
    calls.push(args);
    const key = `${args[1]}:${args[2]}`;
    const handler = handlers[key];
    return handler ? handler(args) : '';
  };
}

function sourceImageJson() {
  return JSON.stringify({
    name: RESOLVED_SOURCE_NAME,
    id: RESOLVED_SOURCE_ID,
    family: DEFAULT_SOURCE_IMAGE_FAMILY,
    status: 'READY',
  });
}

function makeTempSshKeyPair(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-host-image-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const pubPath = path.join(dir, 'id_ed25519.pub');
  const privPath = path.join(dir, 'id_ed25519');
  fs.writeFileSync(pubPath, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey bench@test\n', 'utf8');
  fs.writeFileSync(privPath, 'fake-private-key-placeholder\n', {mode: 0o600});
  return {pubPath, privPath};
}

function makeValidProbePayload(overrides = {}) {
  return {
    dockerActive: true,
    imageManifest: {
      schema: 'lagrange-bench-host-image/v1',
      sourceImage: RESOLVED_SOURCE_NAME,
      sourceImageId: RESOLVED_SOURCE_ID,
      recipeSha256: 'a'.repeat(64),
      recipeCommit: FIXED_COMMIT,
      osPrettyName: 'Ubuntu 24.04.3 LTS',
      ubuntuVersion: '24.04',
      kernelRelease: '6.8.0-1024-gcp',
      architecture: 'x86_64',
      tools: {
        docker: 'Docker version 27.5.1, build 27.5.1-0ubuntu3~24.04.2',
        git: 'git version 2.43.0',
        node: NODE_VERSION,
        npm: '10.9.3',
        curl: 'curl 8.5.0 (x86_64-pc-linux-gnu)',
        python3: 'Python 3.12.3',
        gcc: 'gcc (Ubuntu 13.3.0-6ubuntu2~24.04) 13.3.0',
      },
    },
    tools: {
      docker: 'Docker version 27.5.1, build 27.5.1-0ubuntu3~24.04.2',
      git: 'git version 2.43.0',
      node: NODE_VERSION,
      npm: '10.9.3',
      curl: 'curl 8.5.0 (x86_64-pc-linux-gnu)',
    },
    machineId: '6b86b273ff34fce19d6b804eff5a3f57',
    bootId: '550e8400-e29b-41d4-a716-446655440000',
    sshHostPublicKeys: [
      '/etc/ssh/ssh_host_ecdsa_key.pub',
      '/etc/ssh/ssh_host_ed25519_key.pub',
      '/etc/ssh/ssh_host_rsa_key.pub',
    ],
    sshHostPublicKeyFingerprints: makeFingerprints('a'),
    dockerSocketWorldWritable: false,
    dockerGroupPreGranted: false,
    aptInvocationsObserved: 0,
    ...overrides,
  };
}

describe('GCP bench host image startup recipe hygiene', () => {
  it('passes bash -n, is executable, pins Node v22.23.2 SHA-256, and satisfies D19 hygiene', () => {
    const stat = fs.statSync(STARTUP_SCRIPT_PATH);
    assert.ok((stat.mode & 0o111) !== 0, 'startup script must be executable');

    const syntax = spawnSync('bash', ['-n', STARTUP_SCRIPT_PATH], {encoding: 'utf8'});
    assert.equal(syntax.status, 0, syntax.stderr);

    const script = fs.readFileSync(STARTUP_SCRIPT_PATH, 'utf8');
    assert.match(script, /^#!\/usr\/bin\/env bash\n/u);
    assert.match(script, /set -euo pipefail/u);
    assert.doesNotMatch(script, /set -[a-z]*x[a-z]*/u, 'startup script must not enable bash -x tracing');
    assert.equal(
      (script.match(/LAGRANGE_GCP_BENCH_HOST_IMAGE_READY/gu) || []).length,
      1,
      'READY_MARKER must appear only once at final emission line',
    );
    assert.match(script, /export DEBIAN_FRONTEND=noninteractive/u);

    assert.match(script, /apt_run\(\)/u);
    assert.match(script, /SECONDS \+ 240/u);
    assert.match(script, /DPkg::Lock::Timeout=\$\{remaining\}/u);
    assert.match(script, /Acquire::Retries=3/u);
    assert.match(script, /sleep 5/u);

    const installMatch = script.match(/apt_run install -y[\s\S]*?\n\n/u);
    assert.ok(installMatch, 'expected apt_run install block');
    const packages = installMatch[0]
      .replace(/^apt_run install -y/u, '')
      .replaceAll('\\', ' ')
      .trim()
      .split(/\s+/u);
    assert.deepEqual(packages, [
      'docker.io',
      'git',
      'curl',
      'ca-certificates',
      'iputils-ping',
      'iproute2',
      'xz-utils',
      'build-essential',
      'python3',
    ]);

    assert.match(script, /readonly node_version='v22\.23\.2'/u);
    assert.match(script, /https:\/\/nodejs\.org\/dist\/\$\{node_version\}\/\$\{node_tarball_name\}/u);
    assert.match(
      script,
      /d60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307/u,
    );
    assert.match(script, /sha256sum -c -/u);
    assert.match(script, /for req_tool in docker git node npm curl tar ip tc ping awk;/u);
    assert.match(script, /env -i PATH="\$\{std_path\}" node --version/u);
    assert.match(script, /env -i PATH="\$\{std_path\}" npm --version/u);

    assert.match(script, /Metadata-Flavor: Google/u);
    assert.match(script, /\/etc\/lagrange-bench-host-image\.json/u);
    assert.match(script, /lagrange-bench-host-image\/v1/u);
    for (const attr of ['source-image', 'source-image-id', 'recipe-sha256', 'recipe-commit']) {
      assert.match(script, new RegExp(attr, 'u'));
    }

    assert.doesNotMatch(script, /usermod -aG docker/u);
    assert.doesNotMatch(script, /chmod 666/u);
    assert.doesNotMatch(script, /StrictHostKeyChecking=no/u);
    assert.doesNotMatch(script, /--tlsverify/u);
    assert.doesNotMatch(script, /tcp:\/\//u);
    assert.doesNotMatch(script, /BEGIN (?:RSA |OPENSSH )?PRIVATE KEY/u);
    assert.match(script, /cloud-init status --wait/u);
    assert.match(script, /systemctl enable docker\.service/u);
    assert.match(script, /systemctl stop docker\.service docker\.socket/u);
    assert.match(
      script,
      /rm -rf \/root\/\.docker \/home\/\*\/\.docker \/etc\/docker\/tls \/etc\/docker\/key\.json \/var\/lib\/docker\/engine-id/u,
    );
    assert.match(script, /systemctl stop google-guest-agent\.service google-osconfig-agent\.service/u);
    assert.doesNotMatch(script, /systemctl disable google-guest-agent/u);
    assert.match(script, /cloud-init clean --logs --seed/u);
    assert.match(script, /rm -f \/etc\/ssh\/ssh_host_\*_key \/etc\/ssh\/ssh_host_\*_key\.pub/u);
    assert.match(script, /authorized_keys/u);
    assert.match(script, /rm -rf \/var\/lib\/google\/\*/u);
    assert.match(script, /truncate -s 0 \/etc\/machine-id/u);
    assert.match(script, /rm -f \/var\/lib\/dbus\/machine-id/u);
    assert.match(script, /ln -sf \/etc\/machine-id \/var\/lib\/dbus\/machine-id/u);
    assert.match(script, /rm -rf \/var\/cache\/apt\/archives\/\* \/var\/lib\/apt\/lists\/\*/u);
    assert.match(script, /printf '%s\\n' 'LAGRANGE_GCP_BENCH_HOST_IMAGE_READY' \| tee \/dev\/ttyS0/u);

    assert.equal(IMAGE_FAMILY, 'lagrange-bench-host-ubuntu2404');
    assert.notEqual(IMAGE_FAMILY, 'lagrange-distributed-harness');
    assert.equal(recipeSha256(script).length, 64);
    assert.equal(definitionHash(script).length, 8);
    assert.match(
      defaultImageName(script, new Date('2026-12-08T00:00:00Z')),
      /^lagrange-bench-host-u2404-20261208-[a-f0-9]{8}$/u,
    );
  });
});

describe('CLI parsing and --plan / --dry-run costed plan', () => {
  it('parses defaults and rejects invalid flag combinations', () => {
    const buildArgs = parseArgs(['--project', AUTHORIZED_PROJECT]);
    assert.equal(buildArgs.project, AUTHORIZED_PROJECT);
    assert.equal(buildArgs.zone, DEFAULT_ZONE);
    assert.equal(buildArgs.storageLocation, DEFAULT_STORAGE_LOCATION);
    assert.equal(buildArgs.machineType, DEFAULT_MACHINE_TYPE);
    assert.equal(buildArgs.bootDiskSizeGb, DEFAULT_BOOT_DISK_SIZE_GB);
    assert.equal(buildArgs.bootDiskType, DEFAULT_BOOT_DISK_TYPE);
    assert.equal(buildArgs.maxRunDurationSeconds, DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS);
    assert.equal(buildArgs.sourceImageFamily, DEFAULT_SOURCE_IMAGE_FAMILY);
    assert.equal(buildArgs.sourceImageProject, DEFAULT_SOURCE_IMAGE_PROJECT);

    const dryRunArgs = parseArgs(['--dry-run', '--project', AUTHORIZED_PROJECT]);
    assert.equal(dryRunArgs.plan, true);

    const valArgs = parseArgs([
      '--validate',
      '--project', AUTHORIZED_PROJECT,
      '--image', 'lagrange-bench-host-u2404-20261208-deadbeef',
      '--ssh-user', 'bench',
      '--ssh-public-key-file', '/tmp/pub',
      '--ssh-key', '/tmp/priv',
      '--spend-ledger', '/tmp/ledger.json',
      '--spend-approval', '/tmp/approval.json',
      '--compare-validation-json', '/tmp/prev-val.json',
    ]);
    assert.equal(valArgs.validate, true);
    assert.equal(valArgs.machineType, DEFAULT_VALIDATOR_MACHINE_TYPE);
    assert.equal(valArgs.maxRunDurationSeconds, DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS);
    assert.equal(valArgs.spendLedger, '/tmp/ledger.json');
    assert.equal(valArgs.spendApproval, '/tmp/approval.json');
    assert.equal(valArgs.compareValidationJson, '/tmp/prev-val.json');

    assert.throws(() => parseArgs([]), /--project is required/u);
    assert.throws(
      () => parseArgs(['--plan', '--validate', '--project', AUTHORIZED_PROJECT]),
      /cannot be combined/u,
    );
    assert.throws(
      () => parseArgs(['--project', AUTHORIZED_PROJECT, '--compare-validation-json', '/tmp/a.json']),
      /--compare-validation-json requires --validate/u,
    );
    assert.throws(
      () => parseArgs(['--project', AUTHORIZED_PROJECT, '--max-run-duration-seconds', '0']),
      /positive whole number of seconds/u,
    );
    assert.throws(
      () => parseArgs(['--project', AUTHORIZED_PROJECT, '--max-run-duration-seconds', '-5']),
      /positive whole number of seconds/u,
    );
    assert.throws(
      () => parseArgs(['--project', AUTHORIZED_PROJECT, '--max-run-duration-seconds', 'abc']),
      /positive whole number of seconds/u,
    );
    assert.throws(
      () => parseArgs(['--validate', '--project', AUTHORIZED_PROJECT]),
      /--image is required/u,
    );
  });

  it('produces itemized plan with separate one-time and retained monthly costs and zero gcloud calls', () => {
    const plan = buildBenchHostImagePlan(
      parseArgs(['--plan', '--project', AUTHORIZED_PROJECT]),
      {
        resolveRecipeCommit: () => FIXED_COMMIT,
        nowDate: new Date('2026-12-08T00:00:00Z'),
      },
    );

    assert.equal(plan.mode, 'plan');
    assert.equal(plan.imageFamily, IMAGE_FAMILY);
    assert.match(plan.imageName, /^lagrange-bench-host-u2404-20261208-[a-f0-9]{8}$/u);
    assert.equal(plan.recipeSha256.length, 64);
    assert.equal(plan.recipeCommit, FIXED_COMMIT);
    assert.equal(plan.sourceImageFamily, DEFAULT_SOURCE_IMAGE_FAMILY);
    assert.equal(plan.sourceImageProject, DEFAULT_SOURCE_IMAGE_PROJECT);
    assert.equal(plan.zone, DEFAULT_ZONE);
    assert.equal(plan.storageLocation, DEFAULT_STORAGE_LOCATION);
    assert.deepEqual(plan.builderLifetimeArgs, [
      '--max-run-duration=1800s',
      '--instance-termination-action=DELETE',
      '--boot-disk-auto-delete',
    ]);
    assert.deepEqual(plan.validatorLifetimeArgs, [
      '--max-run-duration=900s',
      '--instance-termination-action=DELETE',
      '--boot-disk-auto-delete',
    ]);

    const {costEstimate} = plan;
    assert.equal(costEstimate.currency, 'USD');
    assert.ok(costEstimate.temporaryBuilderVmAndBootDisk.subtotalUsd > 0);
    assert.ok(costEstimate.temporaryValidationVmAndBootDisk.subtotalUsd > 0);
    assert.equal(costEstimate.retainedCustomImageMonthlyStorage.storageLocation, 'eu');
    assert.ok(costEstimate.retainedCustomImageMonthlyStorage.monthlyUsd > 0);
    assert.ok(costEstimate.incidentalTransferAndOverheadAllowance.subtotalUsd > 0);

    const expectedOneTime = Math.round(
      (costEstimate.temporaryBuilderVmAndBootDisk.subtotalUsd +
        costEstimate.temporaryValidationVmAndBootDisk.subtotalUsd +
        costEstimate.incidentalTransferAndOverheadAllowance.subtotalUsd) * 10000,
    ) / 10000;
    assert.equal(costEstimate.oneTimeBuildAndValidateUpperBoundUsd, expectedOneTime);
    assert.equal(
      costEstimate.retainedMonthlyStorageUsd,
      costEstimate.retainedCustomImageMonthlyStorage.monthlyUsd,
    );

    assert.match(plan.planDigest, /^sha256:[a-f0-9]{64}$/u);
    assert.match(plan.manifestDigest, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(plan.campaignId, `gcp-bench-host-image:${plan.imageName}`);
    assert.equal(plan.campaignAllocationId, `gcp-bench-host-image:${plan.imageName}:build`);
    assert.equal(
      plan.singleAttemptClusterVmHours,
      costEstimate.temporaryBuilderVmAndBootDisk.vmHoursUpperBound,
    );
    assert.ok(
      plan.singleAttemptConservativeUpperBoundUsd >=
        costEstimate.temporaryBuilderVmAndBootDisk.subtotalUsd,
    );
    assert.equal(plan.spendPlans.build.planDigest, plan.planDigest);
    assert.match(plan.spendPlans.validate.planDigest, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(
      plan.spendPlans.validate.campaignAllocationId,
      `gcp-bench-host-image:${plan.imageName}:validate`,
    );
    assert.ok(plan.builderNamePrefix.endsWith('-b-'));
    assert.ok(plan.validatorNamePrefix.endsWith('-val-'));
  });

  it('executes --plan via CLI without gcloud on PATH', (t) => {
    const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'no-gcloud-bin-'));
    t.after(() => fs.rmSync(emptyBin, {recursive: true, force: true}));
    const run = spawnSync(
      process.execPath,
      [
        'scripts/build-gcp-bench-host-image.js',
        '--plan',
        '--project', AUTHORIZED_PROJECT,
        '--recipe-commit', FIXED_COMMIT,
      ],
      {encoding: 'utf8', env: {PATH: emptyBin}},
    );
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.mode, 'plan');
    assert.equal(parsed.imageFamily, IMAGE_FAMILY);
  });
});

describe('R26 authorization and mandatory gcp-vm-lifetime.js refusals', () => {
  it('refuses build and validate without matching LAGRANGE_AUTHORIZE_CLOUD_PROJECT before any gcloud call', async (t) => {
    const {pubPath, privPath} = makeTempSshKeyPair(t);
    const gcloudCalls = [];
    const runCommand = (args) => {
      gcloudCalls.push(args);
      return '{}';
    };

    for (const env of [{}, {LAGRANGE_AUTHORIZE_CLOUD_PROJECT: 'wrong-project'}]) {
      await assert.rejects(
        () => buildBenchHostImage({
          project: AUTHORIZED_PROJECT,
          maxRunDurationSeconds: 1800,
        }, {env, runCommand, resolveRecipeCommit: () => FIXED_COMMIT}),
        /refused/u,
      );
      await assert.rejects(
        () => validateBenchHostImage({
          project: AUTHORIZED_PROJECT,
          image: 'lagrange-bench-host-u2404-20261208-deadbeef',
          sshUser: 'bench',
          sshPublicKeyFile: pubPath,
          sshKey: privPath,
          maxRunDurationSeconds: 900,
        }, {env, runCommand}),
        /refused/u,
      );
    }
    assert.equal(gcloudCalls.length, 0, 'zero gcloud calls allowed when R26 refuses');
  });

  it('refuses absent, zero, negative, or malformed maxRunDurationSeconds before any gcloud call', async (t) => {
    const {pubPath, privPath} = makeTempSshKeyPair(t);
    const gcloudCalls = [];
    const runCommand = (args) => {
      gcloudCalls.push(args);
      return '{}';
    };

    for (const badBound of [undefined, null, 0, -60, 12.5, '1800']) {
      await assert.rejects(
        () => buildBenchHostImage({
          project: AUTHORIZED_PROJECT,
          maxRunDurationSeconds: badBound,
        }, {env: AUTHORIZED_ENV, runCommand, resolveRecipeCommit: () => FIXED_COMMIT}),
        /is not set|positive whole number of seconds/u,
      );
      await assert.rejects(
        () => validateBenchHostImage({
          project: AUTHORIZED_PROJECT,
          image: 'lagrange-bench-host-u2404-20261208-deadbeef',
          sshUser: 'bench',
          sshPublicKeyFile: pubPath,
          sshKey: privPath,
          maxRunDurationSeconds: badBound,
        }, {env: AUTHORIZED_ENV, runCommand}),
        /is not set|positive whole number of seconds/u,
      );
    }
    assert.equal(gcloudCalls.length, 0, 'zero gcloud calls allowed without valid lifetime bound');
  });
});

describe('buildBenchHostImage source pinning, idempotency, lifecycle, spend custody, and cleanup', () => {
  it('resolves exact source image, commits spend custody, builds image, and verifies owned builder+disk absent', async (t) => {
    const calls = [];
    const startupScript = fs.readFileSync(STARTUP_SCRIPT_PATH, 'utf8');
    const expectedSha = recipeSha256(startupScript);
    const expectedHash = definitionHash(startupScript);
    const imageName = 'lagrange-bench-host-u2404-20261208-buildtest';
    const builderName = `${imageName}-b-${DEFAULT_BUILD_RUN_ID}`;
    const custody = makeTempSpendCustody(t, {imageName});
    const state = {
      builderExists: false,
      diskExists: false,
      imageCreated: false,
      serialPolls: 0,
      ledgerHadReservationAtCreate: false,
    };

    const runCommand = createMockGcloud({
      'images:describe-from-family': sourceImageJson,
      'images:describe': () => {
        if (!state.imageCreated) throw notFound('image');
        return JSON.stringify({
          name: imageName,
          id: CREATED_IMAGE_ID,
          family: IMAGE_FAMILY,
          status: 'READY',
          labels: {
            purpose: IMAGE_PURPOSE,
            os: 'ubuntu-2404',
            node: '22-23-2',
            definition: expectedHash,
            recipe_commit: SHORT_COMMIT,
          },
        });
      },
      'instances:describe': () => {
        if (!state.builderExists) throw notFound('instance');
        return JSON.stringify({
          name: builderName,
          labels: {purpose: BUILDER_PURPOSE, run_id: DEFAULT_BUILD_RUN_ID},
        });
      },
      'disks:describe': () => {
        if (!state.diskExists) throw notFound('disk');
        return JSON.stringify({name: builderName});
      },
      'instances:create': () => {
        const midLedger = readCampaignSpendLedger(custody.spendLedger);
        state.ledgerHadReservationAtCreate =
          midLedger.prefixes[custody.spendPlan.clusterPrefix]?.active === true;
        state.builderExists = true;
        state.diskExists = true;
        return '';
      },
      'instances:get-serial-port-output': () => {
        state.serialPolls += 1;
        if (state.serialPolls === 1) {
          return `+ readonly ready_marker=${READY_MARKER}\nstill installing...\n`;
        }
        return `booting...\n${READY_MARKER}\n`;
      },
      'images:create': () => {
        state.imageCreated = true;
        return '';
      },
      'instances:delete': () => {
        state.builderExists = false;
        state.diskExists = false;
        return '';
      },
    }, calls);

    const result = await buildBenchHostImage({
      project: AUTHORIZED_PROJECT,
      imageName,
      maxRunDurationSeconds: 1800,
      spendLedger: custody.spendLedger,
      spendApproval: custody.spendApproval,
    }, {
      env: AUTHORIZED_ENV,
      runCommand,
      sleep: async () => {},
      resolveRecipeCommit: () => FIXED_COMMIT,
      runId: DEFAULT_BUILD_RUN_ID,
    });

    assert.equal(state.ledgerHadReservationAtCreate, true, 'spend reservation must commit before instances create');
    assert.ok(result.spendReservationId, 'expected spendReservationId');
    assert.deepEqual(result, {
      imageName,
      imageId: CREATED_IMAGE_ID,
      imageFamily: IMAGE_FAMILY,
      storageLocation: DEFAULT_STORAGE_LOCATION,
      recipeSha256: expectedSha,
      recipeCommit: FIXED_COMMIT,
      sourceImage: RESOLVED_SOURCE_NAME,
      sourceImageId: RESOLVED_SOURCE_ID,
      builderName,
      runId: DEFAULT_BUILD_RUN_ID,
      spendReservationId: result.spendReservationId,
      builderCleaned: true,
      reused: false,
    });

    const finalLedger = readCampaignSpendLedger(custody.spendLedger);
    const res = finalLedger.reservations[result.spendReservationId];
    assert.equal(res.state, 'completed-cleaned');
    assert.equal(res.cleanupVerified, true);
    assert.deepEqual(res.resources.observedInstances, [builderName]);
    assert.deepEqual(res.resources.observedDisks, [builderName]);
    assert.equal(finalLedger.prefixes[custody.spendPlan.clusterPrefix].active, false);

    const vmCreate = calls.find((c) => c[1] === 'instances' && c[2] === 'create');
    assert.ok(vmCreate, 'expected builder VM create call');
    assert.equal(vmCreate[3], builderName);
    assert.ok(vmCreate.includes(`--image=${RESOLVED_SOURCE_NAME}`), 'must pin exact source image');
    assert.ok(vmCreate.includes(`--image-project=${DEFAULT_SOURCE_IMAGE_PROJECT}`));
    assert.ok(!vmCreate.some((arg) => arg.startsWith('--image-family')));
    assert.ok(vmCreate.includes('--max-run-duration=1800s'));
    assert.ok(vmCreate.includes('--instance-termination-action=DELETE'));
    assert.ok(vmCreate.includes('--boot-disk-auto-delete'));
    assert.ok(vmCreate.includes(`--labels=purpose=${BUILDER_PURPOSE},run_id=${DEFAULT_BUILD_RUN_ID}`));
    assert.equal(state.serialPolls, 2, 'must ignore trace-like substring line and wait for bare marker line');
    assert.ok(vmCreate.includes(
      `--metadata=source-image=${RESOLVED_SOURCE_NAME},source-image-id=${RESOLVED_SOURCE_ID},` +
      `recipe-sha256=${expectedSha},recipe-commit=${FIXED_COMMIT},` +
      'block-project-ssh-keys=TRUE,enable-oslogin=FALSE',
    ));
    assert.ok(vmCreate.includes(`--metadata-from-file=startup-script=${STARTUP_SCRIPT_PATH}`));

    const imgCreate = calls.find((c) => c[1] === 'images' && c[2] === 'create');
    assert.ok(imgCreate, 'expected image create call');
    assert.ok(imgCreate.includes('--family'));
    assert.ok(imgCreate.includes(IMAGE_FAMILY));
    assert.ok(imgCreate.includes('--storage-location'));
    assert.ok(imgCreate.includes(DEFAULT_STORAGE_LOCATION));
    assert.ok(imgCreate.includes(
      `--labels=purpose=${IMAGE_PURPOSE},os=ubuntu-2404,node=22-23-2,` +
      `definition=${expectedHash},recipe_commit=${SHORT_COMMIT},` +
      `source_image=${RESOLVED_SOURCE_NAME},source_image_id=${RESOLVED_SOURCE_ID}`,
    ));

    const vmDelete = calls.find((c) => c[1] === 'instances' && c[2] === 'delete');
    assert.ok(vmDelete, 'expected owned builder VM delete call');
    assert.equal(vmDelete[3], builderName);
    assert.ok(vmDelete.includes('--delete-disks=all'));
    assert.ok(calls.some((c) => c[1] === 'disks' && c[2] === 'describe'));
  });

  it('reuses a READY matching image idempotently without consuming spend attempts', async (t) => {
    const startupScript = fs.readFileSync(STARTUP_SCRIPT_PATH, 'utf8');
    const expectedHash = definitionHash(startupScript);
    const calls = [];
    const imageName = 'lagrange-bench-host-u2404-reuse';
    const builderName = `${imageName}-b-${DEFAULT_BUILD_RUN_ID}`;
    const custody = makeTempSpendCustody(t, {imageName, sourceImage: RESOLVED_SOURCE_NAME});
    let staleBuilderPresent = true;

    const runCommand = createMockGcloud({
      'images:describe': (args) => {
        if (args[3] === RESOLVED_SOURCE_NAME) return sourceImageJson();
        return JSON.stringify({
          name: imageName,
          id: CREATED_IMAGE_ID,
          family: IMAGE_FAMILY,
          status: 'READY',
          labels: {
            purpose: IMAGE_PURPOSE,
            definition: expectedHash,
            source_image: 'ubuntu-2404-noble-amd64-v20261101',
            source_image_id: '1111111111111111111',
          },
        });
      },
      'instances:describe': () => {
        if (!staleBuilderPresent) throw notFound('instance');
        return JSON.stringify({
          name: builderName,
          labels: {purpose: BUILDER_PURPOSE, run_id: DEFAULT_BUILD_RUN_ID},
        });
      },
      'instances:delete': () => {
        staleBuilderPresent = false;
        return '';
      },
      'disks:describe': () => {
        throw notFound('disk');
      },
    }, calls);

    const result = await buildBenchHostImage({
      project: AUTHORIZED_PROJECT,
      imageName,
      sourceImage: RESOLVED_SOURCE_NAME,
      maxRunDurationSeconds: 1800,
    }, {
      env: {
        ...AUTHORIZED_ENV,
        LAGRANGE_GCP_SPEND_LEDGER: custody.spendLedger,
        LAGRANGE_GCP_SPEND_APPROVAL: custody.spendApproval,
      },
      runCommand,
      resolveRecipeCommit: () => FIXED_COMMIT,
      runId: DEFAULT_BUILD_RUN_ID,
    });

    assert.equal(result.reused, true);
    assert.equal(result.spendReservationId, null);
    assert.equal(result.imageId, CREATED_IMAGE_ID);
    assert.equal(result.sourceImage, 'ubuntu-2404-noble-amd64-v20261101');
    assert.equal(result.sourceImageId, '1111111111111111111');
    assert.equal(staleBuilderPresent, false);
    assert.equal(calls.filter((c) => c[2] === 'create').length, 0);
    assert.equal(calls.filter((c) => c[2] === 'describe-from-family').length, 0);
    assert.equal(fs.existsSync(custody.spendLedger), false, 'reuse must consume zero spend attempts');
  });

  it('refuses oversized --image-name or malformed --recipe-commit and truncates 63-char image names safely', async (t) => {
    const calls = [];
    const runCommand = (args) => {
      calls.push(args);
      throw new Error('must not run gcloud');
    };
    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName: 'a'.repeat(64),
        maxRunDurationSeconds: 1800,
      }, {env: AUTHORIZED_ENV, runCommand, resolveRecipeCommit: () => FIXED_COMMIT}),
      /Invalid --image-name/u,
    );
    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        recipeCommit: 'deadbeef,injected=1',
        maxRunDurationSeconds: 1800,
      }, {env: AUTHORIZED_ENV, runCommand}),
      /Invalid --recipe-commit/u,
    );
    assert.equal(calls.length, 0);

    // Valid 63-char --image-name safely truncates builderName to <= 63 chars with -b-<runId>.
    const maxLenImage = `lagrange-${'a'.repeat(54)}`;
    assert.equal(maxLenImage.length, 63);
    const custody = makeTempSpendCustody(t, {imageName: maxLenImage});
    const truncCalls = [];
    const truncState = {exists: false, imageCreated: false};
    const truncGcloud = createMockGcloud({
      'images:describe-from-family': sourceImageJson,
      'images:describe': () => {
        if (!truncState.imageCreated) throw notFound('image');
        return JSON.stringify({name: maxLenImage, id: CREATED_IMAGE_ID, status: 'READY'});
      },
      'instances:describe': () => {
        if (!truncState.exists) throw notFound('instance');
        return JSON.stringify({
          name: `${maxLenImage.slice(0, 52)}-b-${DEFAULT_BUILD_RUN_ID}`,
          labels: {purpose: BUILDER_PURPOSE, run_id: DEFAULT_BUILD_RUN_ID},
        });
      },
      'disks:describe': () => {
        throw notFound('disk');
      },
      'instances:create': () => {
        truncState.exists = true;
        return '';
      },
      'instances:get-serial-port-output': () => `${READY_MARKER}\n`,
      'images:create': () => {
        truncState.imageCreated = true;
        return '';
      },
      'instances:delete': () => {
        truncState.exists = false;
        return '';
      },
    }, truncCalls);
    const built = await buildBenchHostImage({
      project: AUTHORIZED_PROJECT,
      imageName: maxLenImage,
      maxRunDurationSeconds: 1800,
      spendLedger: custody.spendLedger,
      spendApproval: custody.spendApproval,
    }, {
      env: AUTHORIZED_ENV,
      runCommand: truncGcloud,
      sleep: async () => {},
      resolveRecipeCommit: () => FIXED_COMMIT,
      runId: DEFAULT_BUILD_RUN_ID,
    });
    assert.equal(built.builderName.length, 63);
    assert.ok(built.builderName.endsWith(`-b-${DEFAULT_BUILD_RUN_ID}`));
  });

  it('refuses an existing image whose family, status, purpose, or definition mismatches', async (t) => {
    const imageName = 'lagrange-bench-host-u2404-mismatch';
    const custody = makeTempSpendCustody(t, {imageName});
    const runCommand = createMockGcloud({
      'images:describe-from-family': sourceImageJson,
      'images:describe': () => JSON.stringify({
        name: imageName,
        id: CREATED_IMAGE_ID,
        family: 'wrong-family',
        status: 'READY',
        labels: {purpose: IMAGE_PURPOSE, definition: '00000000'},
      }),
    });

    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName,
        maxRunDurationSeconds: 1800,
        spendLedger: custody.spendLedger,
        spendApproval: custody.spendApproval,
      }, {env: AUTHORIZED_ENV, runCommand, resolveRecipeCommit: () => FIXED_COMMIT}),
      /does not match family/u,
    );
  });

  it('cleans uncertain create, refuses foreign or concurrent-runId builder VMs, and enforces spend caps', async (t) => {
    const timeoutImage = 'lagrange-bench-host-u2404-timeout';
    const timeoutCustody = makeTempSpendCustody(t, {imageName: timeoutImage});
    let builderExists = false;
    let deleted = false;
    const runCommandTimeout = createMockGcloud({
      'images:describe-from-family': sourceImageJson,
      'images:describe': () => {
        throw notFound('image');
      },
      'instances:describe': () => {
        if (!builderExists) throw notFound('instance');
        return JSON.stringify({
          labels: {purpose: BUILDER_PURPOSE, run_id: DEFAULT_BUILD_RUN_ID},
        });
      },
      'disks:describe': () => {
        throw notFound('disk');
      },
      'instances:create': () => {
        builderExists = true;
        throw new Error('gcloud create timed out after server accepted request');
      },
      'instances:delete': () => {
        builderExists = false;
        deleted = true;
        return '';
      },
    });

    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName: timeoutImage,
        maxRunDurationSeconds: 1800,
        spendLedger: timeoutCustody.spendLedger,
        spendApproval: timeoutCustody.spendApproval,
      }, {
        env: AUTHORIZED_ENV,
        runCommand: runCommandTimeout,
        resolveRecipeCommit: () => FIXED_COMMIT,
        runId: DEFAULT_BUILD_RUN_ID,
      }),
      /timed out/u,
    );
    assert.equal(deleted, true, 'must delete accepted owned builder on uncertain create');
    const timeoutLedger = readCampaignSpendLedger(timeoutCustody.spendLedger);
    const timeoutPrefix = timeoutCustody.spendPlan.clusterPrefix;
    const timeoutResId = timeoutLedger.prefixes[timeoutPrefix].lastReservationId;
    assert.equal(timeoutLedger.reservations[timeoutResId].state, 'failed-cleaned');
    assert.equal(timeoutLedger.reservations[timeoutResId].cleanupVerified, true);
    // Second build attempt with approvedMaxAttempts=1 must be refused before instances create!
    const retryCalls = [];
    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName: timeoutImage,
        maxRunDurationSeconds: 1800,
        spendLedger: timeoutCustody.spendLedger,
        spendApproval: timeoutCustody.spendApproval,
      }, {
        env: AUTHORIZED_ENV,
        runCommand: createMockGcloud({
          'images:describe-from-family': sourceImageJson,
          'images:describe': () => {
            throw notFound('image');
          },
          'instances:describe': () => {
            throw notFound('instance');
          },
          'disks:describe': () => {
            throw notFound('disk');
          },
        }, retryCalls),
        resolveRecipeCommit: () => FIXED_COMMIT,
        runId: 'c5d6e7f8',
      }),
      /refused_approval_attempts_exhausted/u,
    );
    assert.equal(retryCalls.filter((c) => c[2] === 'create').length, 0);

    // Concurrent builder VM with SAME purpose but DIFFERENT run_id must NEVER be deleted!
    const concurrentImage = 'lagrange-bench-host-u2404-concurrent';
    const concurrentCustody = makeTempSpendCustody(t, {imageName: concurrentImage});
    const concurrentCalls = [];
    const runCommandConcurrent = createMockGcloud({
      'images:describe-from-family': sourceImageJson,
      'images:describe': () => {
        throw notFound('image');
      },
      'instances:describe': () => JSON.stringify({
        name: `${concurrentImage}-b-${DEFAULT_BUILD_RUN_ID}`,
        labels: {purpose: BUILDER_PURPOSE, run_id: 'other999'},
      }),
    }, concurrentCalls);

    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName: concurrentImage,
        maxRunDurationSeconds: 1800,
        spendLedger: concurrentCustody.spendLedger,
        spendApproval: concurrentCustody.spendApproval,
      }, {
        env: AUTHORIZED_ENV,
        runCommand: runCommandConcurrent,
        resolveRecipeCommit: () => FIXED_COMMIT,
        runId: DEFAULT_BUILD_RUN_ID,
      }),
      /Refusing to delete existing instance .*run_id=b1020304/u,
    );
    assert.equal(
      concurrentCalls.filter((c) => c[2] === 'delete').length,
      0,
      'must never delete another concurrent builder VM with a different run_id',
    );

    // Foreign instance lacking builder label is never deleted.
    const foreignImage = 'lagrange-bench-host-u2404-foreign';
    const foreignCustody = makeTempSpendCustody(t, {imageName: foreignImage});
    const foreignCalls = [];
    const runCommandForeign = createMockGcloud({
      'images:describe-from-family': sourceImageJson,
      'images:describe': () => {
        throw notFound('image');
      },
      'instances:describe': () => JSON.stringify({
        name: 'foreign-vm',
        labels: {purpose: 'production-db'},
      }),
    }, foreignCalls);

    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName: foreignImage,
        maxRunDurationSeconds: 1800,
        spendLedger: foreignCustody.spendLedger,
        spendApproval: foreignCustody.spendApproval,
      }, {
        env: AUTHORIZED_ENV,
        runCommand: runCommandForeign,
        resolveRecipeCommit: () => FIXED_COMMIT,
        runId: DEFAULT_BUILD_RUN_ID,
      }),
      /Refusing to delete existing instance/u,
    );
    assert.equal(foreignCalls.filter((c) => c[2] === 'delete').length, 0);

    // Missing spend ledger / approval, expired approval, digest tamper, and over-cap USD fail before any gcloud call.
    const zeroGcloudCalls = [];
    const forbidGcloud = (args) => {
      zeroGcloudCalls.push(args);
      return '{}';
    };
    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName: foreignImage,
        maxRunDurationSeconds: 1800,
      }, {env: AUTHORIZED_ENV, runCommand: forbidGcloud, resolveRecipeCommit: () => FIXED_COMMIT}),
      /refused_ledger_path_required/u,
    );
    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName: foreignImage,
        maxRunDurationSeconds: 1800,
        spendLedger: foreignCustody.spendLedger,
      }, {env: AUTHORIZED_ENV, runCommand: forbidGcloud, resolveRecipeCommit: () => FIXED_COMMIT}),
      /refused_missing_operator_approval/u,
    );
    const badApprovals = [
      [{expiresAt: '2020-01-01T00:00:00Z'}, /refused_approval_expired/u],
      [{approvedPlanDigest: 'sha256:0000'}, /refused_plan_digest_mismatch/u],
      [{approvedMaxUsd: 0.01}, /refused_over_budget_usd/u],
      [{approvedMaxVmHours: 0.1}, /refused_over_budget_vm_hours/u],
      [{approvedMaxLifetimeSeconds: 300}, /refused_over_budget_lifetime/u],
      [{allowAutomaticBillableRetries: true}, /refused_auto_retry_spending_forbidden/u],
    ];
    for (const [override, pattern] of badApprovals) {
      const bad = makeTempSpendCustody(t, {imageName: foreignImage}, {approvalOverrides: override});
      await assert.rejects(
        () => buildBenchHostImage({
          project: AUTHORIZED_PROJECT,
          imageName: foreignImage,
          maxRunDurationSeconds: 1800,
          spendLedger: bad.spendLedger,
          spendApproval: bad.spendApproval,
        }, {
          env: AUTHORIZED_ENV,
          runCommand: forbidGcloud,
          resolveRecipeCommit: () => FIXED_COMMIT,
        }),
        pattern,
      );
    }
    assert.equal(zeroGcloudCalls.length, 0, 'spend custody refusals must occur before any gcloud call');
  });
});

describe('validateBenchHostImage zero-apt live validation, spend custody, and clone uniqueness', () => {
  it('boots with zero-apt startup, commits/reconciles spend custody, checks host manifest/tools/container, and deletes validator VM', async (t) => {
    const {pubPath, privPath} = makeTempSshKeyPair(t);
    assert.doesNotMatch(PREPARED_VALIDATION_STARTUP_SCRIPT, /\bapt(?:-get)?\b/u);
    const valImage = 'lagrange-bench-host-u2404-20261208-abc12345';
    const custody = makeTempSpendCustody(t, {imageName: valImage}, {phase: 'validate'});

    const gcloudCalls = [];
    const sshCalls = [];
    const state = {
      capturedStartupScript: null,
      validatorExists: false,
      validatorDiskExists: false,
      clockMs: 100000,
      probeAttempts: 0,
    };

    const runCommand = createMockGcloud({
      'images:describe': () => JSON.stringify({
        name: valImage,
        id: CREATED_IMAGE_ID,
        family: IMAGE_FAMILY,
        status: 'READY',
      }),
      'instances:create': (args) => {
        const startupArg = args.find((a) => a.startsWith('--metadata-from-file=startup-script='));
        assert.ok(startupArg, 'expected startup-script metadata file');
        const startupPath = startupArg.slice('--metadata-from-file=startup-script='.length);
        state.capturedStartupScript = fs.readFileSync(startupPath, 'utf8');
        state.validatorExists = true;
        state.validatorDiskExists = true;
        state.clockMs += 15000;
        return '';
      },
      'instances:describe': () => {
        if (!state.validatorExists) throw notFound('instance');
        return JSON.stringify({
          name: `${valImage}-val-${DEFAULT_VAL_RUN_ID}`,
          labels: {purpose: VALIDATOR_PURPOSE, run_id: DEFAULT_VAL_RUN_ID},
          networkInterfaces: [{accessConfigs: [{natIP: VALIDATOR_IP}]}],
        });
      },
      'disks:describe': () => {
        if (!state.validatorDiskExists) throw notFound('disk');
        return JSON.stringify({name: `${valImage}-val-${DEFAULT_VAL_RUN_ID}`});
      },
      'instances:delete': () => {
        state.validatorExists = false;
        state.validatorDiskExists = false;
        return '';
      },
    }, gcloudCalls);

    const runSsh = (args) => {
      sshCalls.push(args);
      assert.ok(!args.includes('StrictHostKeyChecking=no'), 'must never disable host key checks');
      assert.ok(args.includes('StrictHostKeyChecking=accept-new'));
      const remoteCmd = args[args.length - 1];
      if (remoteCmd.startsWith('python3 -c ')) {
        state.probeAttempts += 1;
        state.clockMs += 10000;
        if (state.probeAttempts === 1) {
          throw new Error('ssh: connect to host port 22: Connection refused');
        }
        return JSON.stringify(makeValidProbePayload());
      }
      if (remoteCmd.startsWith('sudo -n gpasswd -a ')) {
        return 'Adding user bench to group docker';
      }
      if (remoteCmd.startsWith('docker pull ')) {
        return 'psql (PostgreSQL) 17.2';
      }
      throw new Error(`Unexpected SSH command: ${remoteCmd}`);
    };

    const result = await validateBenchHostImage({
      project: AUTHORIZED_PROJECT,
      image: valImage,
      sshUser: 'bench',
      sshPublicKeyFile: pubPath,
      sshKey: privPath,
      containerImage: 'postgres:17-alpine',
      containerCommand: 'psql --version',
      maxRunDurationSeconds: 900,
      spendLedger: custody.spendLedger,
      spendApproval: custody.spendApproval,
    }, {
      env: AUTHORIZED_ENV,
      runCommand,
      runSsh,
      sleep: async () => {},
      now: () => state.clockMs,
      validatorSuffix: DEFAULT_VAL_RUN_ID,
    });

    assert.equal(result.mode, 'validate');
    assert.equal(result.imageId, CREATED_IMAGE_ID);
    assert.equal(result.validatorName, `${valImage}-val-${DEFAULT_VAL_RUN_ID}`);
    assert.equal(result.runId, DEFAULT_VAL_RUN_ID);
    assert.ok(result.spendReservationId);
    assert.equal(result.readyElapsedSeconds, 35);
    assert.equal(result.preparedStartupAptFree, true);
    assert.equal(result.aptInvocationsObserved, 0);
    assert.equal(result.tools.node, NODE_VERSION);
    assert.equal(result.dockerSocketWorldWritable, false);
    assert.equal(result.dockerGroupPreGranted, false);
    assert.deepEqual(result.containerCheck, {
      image: 'postgres:17-alpine',
      command: 'psql --version',
      output: 'psql (PostgreSQL) 17.2',
    });
    assert.equal(result.validatorCleaned, true);
    assert.equal(state.validatorExists, false);
    assert.equal(state.validatorDiskExists, false);

    const ledgerAfter = readCampaignSpendLedger(custody.spendLedger);
    const valRes = ledgerAfter.reservations[result.spendReservationId];
    assert.equal(valRes.state, 'completed-cleaned');
    assert.equal(valRes.cleanupVerified, true);
    assert.deepEqual(valRes.resources.observedInstances, [result.validatorName]);
    assert.deepEqual(valRes.resources.observedDisks, [result.validatorName]);

    assert.ok(state.capturedStartupScript, 'must pass prepared startup script');
    assert.doesNotMatch(state.capturedStartupScript, /\bapt(?:-get)?\b/u);

    const createCall = gcloudCalls.find((c) => c[1] === 'instances' && c[2] === 'create');
    assert.ok(createCall.includes(`--image=${valImage}`));
    assert.ok(createCall.includes(`--image-project=${AUTHORIZED_PROJECT}`));
    assert.ok(createCall.includes('--max-run-duration=900s'));
    assert.ok(createCall.includes('--instance-termination-action=DELETE'));
    assert.ok(createCall.includes('--boot-disk-auto-delete'));
    assert.ok(createCall.includes(`--labels=purpose=${VALIDATOR_PURPOSE},run_id=${DEFAULT_VAL_RUN_ID}`));
    assert.equal(sshCalls.length, 4, 'expected 2 probe attempts + docker grant + container run');
  });

  it('always deletes owned validator VM and reconciles ledger when host probe fails (e.g. apt invoked)', async (t) => {
    const {pubPath, privPath} = makeTempSshKeyPair(t);
    const valImage = 'lagrange-bench-host-u2404-20261208-abc12345';
    const custody = makeTempSpendCustody(t, {imageName: valImage}, {phase: 'validate'});
    let validatorExists = false;
    let validatorDeleted = false;

    const runCommand = createMockGcloud({
      'images:describe': () => JSON.stringify({
        name: valImage,
        id: CREATED_IMAGE_ID,
        family: IMAGE_FAMILY,
        status: 'READY',
      }),
      'instances:create': () => {
        validatorExists = true;
        return '';
      },
      'instances:describe': () => {
        if (!validatorExists) throw notFound('instance');
        return JSON.stringify({
          name: `${valImage}-val-ffffff`,
          labels: {purpose: VALIDATOR_PURPOSE, run_id: 'ffffff'},
          networkInterfaces: [{accessConfigs: [{natIP: VALIDATOR_IP}]}],
        });
      },
      'disks:describe': () => {
        throw notFound('disk');
      },
      'instances:delete': () => {
        validatorExists = false;
        validatorDeleted = true;
        return '';
      },
    });

    const runSsh = () => JSON.stringify(makeValidProbePayload({aptInvocationsObserved: 2}));

    await assert.rejects(
      () => validateBenchHostImage({
        project: AUTHORIZED_PROJECT,
        image: valImage,
        sshUser: 'bench',
        sshPublicKeyFile: pubPath,
        sshKey: privPath,
        maxRunDurationSeconds: 900,
        spendLedger: custody.spendLedger,
        spendApproval: custody.spendApproval,
      }, {
        env: AUTHORIZED_ENV,
        runCommand,
        runSsh,
        sleep: async () => {},
        validatorSuffix: 'ffffff',
      }),
      /observed 2 apt invocation/u,
    );
    assert.equal(validatorDeleted, true, 'must delete validator VM even when probe fails');
    const ledger = readCampaignSpendLedger(custody.spendLedger);
    const resId = ledger.prefixes[custody.spendPlan.clusterPrefix].lastReservationId;
    assert.equal(ledger.reservations[resId].state, 'failed-cleaned');
    assert.equal(ledger.reservations[resId].cleanupVerified, true);
  });

  it('refuses D19 violations, missing fingerprints, lingering disks (leaving ledger active), and wrong-runId validator VMs', async (t) => {
    const {pubPath, privPath} = makeTempSshKeyPair(t);
    const valImage = 'lagrange-bench-host-u2404-20261208-abc12345';
    const makeValidatorMock = ({
      diskLingers = false,
      foreignOnCleanup = false,
      wrongRunId = false,
    } = {}) => {
      let exists = false;
      const calls = [];
      const runCommand = createMockGcloud({
        'images:describe': () => JSON.stringify({
          name: valImage,
          id: CREATED_IMAGE_ID,
          family: IMAGE_FAMILY,
          status: 'READY',
        }),
        'instances:create': () => {
          exists = true;
          return '';
        },
        'instances:describe': () => {
          if (!exists) throw notFound('instance');
          return JSON.stringify({
            name: `${valImage}-val-111111`,
            labels: {
              purpose: foreignOnCleanup ? 'other-workload' : VALIDATOR_PURPOSE,
              run_id: wrongRunId ? '222222' : '111111',
            },
            networkInterfaces: [{accessConfigs: [{natIP: VALIDATOR_IP}]}],
          });
        },
        'disks:describe': () => {
          if (!diskLingers) throw notFound('disk');
          return JSON.stringify({name: `${valImage}-val-111111`});
        },
        'instances:delete': () => {
          exists = false;
          return '';
        },
      }, calls);
      return {runCommand, calls};
    };

    const withFreshSpend = (overrides = {}) => {
      const custody = makeTempSpendCustody(t, {imageName: valImage}, {
        phase: 'validate',
        approvalOverrides: {approvedMaxAttempts: 2, approvedMaxUsd: 1, approvedMaxVmHours: 2},
      });
      return {
        custody,
        args: {
          project: AUTHORIZED_PROJECT,
          image: valImage,
          sshUser: 'bench',
          sshPublicKeyFile: pubPath,
          sshKey: privPath,
          maxRunDurationSeconds: 900,
          spendLedger: custody.spendLedger,
          spendApproval: custody.spendApproval,
          ...overrides,
        },
      };
    };

    // Missing required tool (e.g. tc/awk/ip) fails closed
    const missingToolMock = makeValidatorMock();
    await assert.rejects(
      () => validateBenchHostImage(withFreshSpend().args, {
        env: AUTHORIZED_ENV,
        runCommand: missingToolMock.runCommand,
        runSsh: () => JSON.stringify(makeValidProbePayload({missingTools: ['tc', 'ip']})),
        sleep: async () => {},
        validatorSuffix: '111111',
      }),
      /missing one or more required tools: tc,ip/u,
    );

    // Missing SSH host public key fingerprints fails closed
    const noFpMock = makeValidatorMock();
    await assert.rejects(
      () => validateBenchHostImage(withFreshSpend().args, {
        env: AUTHORIZED_ENV,
        runCommand: noFpMock.runCommand,
        runSsh: () => JSON.stringify(makeValidProbePayload({sshHostPublicKeyFingerprints: {}})),
        sleep: async () => {},
        validatorSuffix: '111111',
      }),
      /missing valid SHA-256 SSH host public key fingerprints/u,
    );

    // D19 world-writable docker socket refusal
    const d19Mock = makeValidatorMock();
    await assert.rejects(
      () => validateBenchHostImage(withFreshSpend().args, {
        env: AUTHORIZED_ENV,
        runCommand: d19Mock.runCommand,
        runSsh: () => JSON.stringify(makeValidProbePayload({dockerSocketWorldWritable: true})),
        sleep: async () => {},
        validatorSuffix: '111111',
      }),
      /D19 security hygiene/u,
    );

    // Lingering boot disk after validator delete fails closed AND keeps spend ledger hold active!
    const diskRun = withFreshSpend();
    const diskMock = makeValidatorMock({diskLingers: true});
    await assert.rejects(
      () => validateBenchHostImage(diskRun.args, {
        env: AUTHORIZED_ENV,
        runCommand: diskMock.runCommand,
        runSsh: () => JSON.stringify(makeValidProbePayload()),
        sleep: async () => {},
        validatorSuffix: '111111',
      }),
      /Boot disk .* still present after cleanup/u,
    );
    const leakedLedger = readCampaignSpendLedger(diskRun.custody.spendLedger);
    const leakedPrefix = diskRun.custody.spendPlan.clusterPrefix;
    const leakedResId = leakedLedger.prefixes[leakedPrefix].lastReservationId;
    assert.equal(leakedLedger.reservations[leakedResId].state, 'cleanup-incomplete');
    assert.equal(leakedLedger.reservations[leakedResId].cleanupVerified, false);
    assert.equal(leakedLedger.prefixes[diskRun.custody.spendPlan.clusterPrefix].active, true);

    // Foreign validator instance lacking purpose or matching run_id is never deleted
    for (const flag of [{foreignOnCleanup: true}, {wrongRunId: true}]) {
      const mock = makeValidatorMock(flag);
      await assert.rejects(
        () => validateBenchHostImage(withFreshSpend().args, {
          env: AUTHORIZED_ENV,
          runCommand: mock.runCommand,
          runSsh: () => JSON.stringify(makeValidProbePayload()),
          sleep: async () => {},
          validatorSuffix: '111111',
        }),
        /Refusing to delete existing instance/u,
      );
      assert.equal(mock.calls.filter((c) => c[2] === 'delete').length, 0);
    }
  });

  it('enforces clone identity uniqueness (machineId, bootId, SSH host key fingerprints) directly and via --compare-validation-json', async (t) => {
    const cloneA = makeValidProbePayload({
      machineId: '11111111111111111111111111111111',
      bootId: '11111111-1111-4111-8111-111111111111',
      sshHostPublicKeyFingerprints: makeFingerprints('a'),
    });
    const cloneB = makeValidProbePayload({
      machineId: '22222222222222222222222222222222',
      bootId: '22222222-2222-4222-8222-222222222222',
      sshHostPublicKeyFingerprints: makeFingerprints('b'),
    });

    assert.deepEqual(assertCloneIdentityUniqueness(cloneA, cloneB), {
      unique: true,
      comparedKeyCountA: 3,
      comparedKeyCountB: 3,
    });

    // Identical machineId fails loudly
    assert.throws(
      () => assertCloneIdentityUniqueness(cloneA, {...cloneB, machineId: cloneA.machineId}),
      /duplicate machineId/u,
    );
    // Identical bootId fails loudly
    assert.throws(
      () => assertCloneIdentityUniqueness(cloneA, {...cloneB, bootId: cloneA.bootId}),
      /duplicate bootId/u,
    );
    // Any shared SSH host public key fingerprint fails loudly (even under another key name)
    assert.throws(
      () => assertCloneIdentityUniqueness(cloneA, {
        ...cloneB,
        sshHostPublicKeyFingerprints: {
          ...cloneB.sshHostPublicKeyFingerprints,
          'ssh_host_rsa_key.pub': cloneA.sshHostPublicKeyFingerprints['ssh_host_ed25519_key.pub'],
        },
      }),
      /shared SSH host public key fingerprint/u,
    );

    // Python probe snippet computes real SHA-256 of "<type> <keyblob>" independent of key comments
    assert.match(REMOTE_VALIDATION_PROBE_PYTHON, /sshHostPublicKeyFingerprints/u);
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-host-keyfp-'));
    t.after(() => fs.rmSync(keyDir, {recursive: true, force: true}));
    const key1 = path.join(keyDir, 'ssh_host_ed25519_key.pub');
    const key2 = path.join(keyDir, 'ssh_host_ed25519_clone.pub');
    fs.writeFileSync(key1, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISameKeyBlob root@vm-1\n');
    fs.writeFileSync(key2, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISameKeyBlob root@vm-2\n');
    const pyCheck = spawnSync('python3', ['-c', [
      'import hashlib, json, sys',
      'def _pub_fp(p):',
      '    parts = open(p, encoding="utf-8").read().strip().split()',
      '    return ("sha256:" + hashlib.sha256(" ".join(parts[:2]).encode("utf-8")).hexdigest()) if len(parts) >= 2 else ""',
      'print(json.dumps([_pub_fp(sys.argv[1]), _pub_fp(sys.argv[2])]))',
    ].join('\n'), key1, key2], {encoding: 'utf8'});
    assert.equal(pyCheck.status, 0, pyCheck.stderr);
    const [fp1, fp2] = JSON.parse(pyCheck.stdout);
    assert.match(fp1, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(fp1, fp2, 'identical key blob with different comment must yield identical fingerprint');

    // --compare-validation-json on validateBenchHostImage: distinct clone passes, colliding clone fails & cleans VM
    const {pubPath, privPath} = makeTempSshKeyPair(t);
    const valImage = 'lagrange-bench-host-u2404-20261208-abc12345';
    const refFile = path.join(keyDir, 'clone-a-validation.json');
    fs.writeFileSync(refFile, JSON.stringify(cloneA), 'utf8');

    const runCompare = async (probePayload, suffix) => {
      const custody = makeTempSpendCustody(t, {imageName: valImage}, {phase: 'validate'});
      let exists = false;
      let deleted = false;
      const runCommand = createMockGcloud({
        'images:describe': () => JSON.stringify({
          name: valImage, id: CREATED_IMAGE_ID, family: IMAGE_FAMILY, status: 'READY',
        }),
        'instances:create': () => {
          exists = true;
          return '';
        },
        'instances:describe': () => {
          if (!exists) throw notFound('instance');
          return JSON.stringify({
            name: `${valImage}-val-${suffix}`,
            labels: {purpose: VALIDATOR_PURPOSE, run_id: suffix},
            networkInterfaces: [{accessConfigs: [{natIP: VALIDATOR_IP}]}],
          });
        },
        'disks:describe': () => {
          throw notFound('disk');
        },
        'instances:delete': () => {
          exists = false;
          deleted = true;
          return '';
        },
      });
      const result = await validateBenchHostImage({
        project: AUTHORIZED_PROJECT,
        image: valImage,
        sshUser: 'bench',
        sshPublicKeyFile: pubPath,
        sshKey: privPath,
        maxRunDurationSeconds: 900,
        spendLedger: custody.spendLedger,
        spendApproval: custody.spendApproval,
        compareValidationJson: refFile,
      }, {
        env: AUTHORIZED_ENV,
        runCommand,
        runSsh: () => JSON.stringify(probePayload),
        sleep: async () => {},
        runId: suffix,
      });
      return {result, deleted};
    };

    const distinct = await runCompare(cloneB, 'cc1122');
    assert.equal(distinct.deleted, true);
    assert.equal(distinct.result.cloneIdentityComparison.unique, true);

    await assert.rejects(
      () => runCompare({...cloneB, machineId: cloneA.machineId}, 'cc3344'),
      /duplicate machineId/u,
    );
  });
});
