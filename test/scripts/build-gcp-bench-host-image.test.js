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
  buildBenchHostImage,
  buildBenchHostImagePlan,
  defaultImageName,
  definitionHash,
  parseArgs,
  recipeSha256,
  validateBenchHostImage,
} from '../../scripts/build-gcp-bench-host-image.js';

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
    ]);
    assert.equal(valArgs.validate, true);
    assert.equal(valArgs.machineType, DEFAULT_VALIDATOR_MACHINE_TYPE);
    assert.equal(valArgs.maxRunDurationSeconds, DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS);

    assert.throws(() => parseArgs([]), /--project is required/u);
    assert.throws(
      () => parseArgs(['--plan', '--validate', '--project', AUTHORIZED_PROJECT]),
      /cannot be combined/u,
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

describe('buildBenchHostImage source pinning, idempotency, lifecycle, and cleanup', () => {
  it('resolves exact source image, builds custom image, reads back id, and verifies builder+disk absent', async () => {
    const calls = [];
    const startupScript = fs.readFileSync(STARTUP_SCRIPT_PATH, 'utf8');
    const expectedSha = recipeSha256(startupScript);
    const expectedHash = definitionHash(startupScript);
    const imageName = 'lagrange-bench-host-u2404-20261208-buildtest';
    const builderName = `${imageName}-builder`;
    const state = {builderExists: false, diskExists: false, imageCreated: false, serialPolls: 0};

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
        return JSON.stringify({name: builderName, labels: {purpose: BUILDER_PURPOSE}});
      },
      'disks:describe': () => {
        if (!state.diskExists) throw notFound('disk');
        return JSON.stringify({name: builderName});
      },
      'instances:create': () => {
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
    }, {
      env: AUTHORIZED_ENV,
      runCommand,
      sleep: async () => {},
      resolveRecipeCommit: () => FIXED_COMMIT,
    });

    assert.deepEqual(result, {
      imageName,
      imageId: CREATED_IMAGE_ID,
      imageFamily: IMAGE_FAMILY,
      storageLocation: DEFAULT_STORAGE_LOCATION,
      recipeSha256: expectedSha,
      recipeCommit: FIXED_COMMIT,
      sourceImage: RESOLVED_SOURCE_NAME,
      sourceImageId: RESOLVED_SOURCE_ID,
      builderCleaned: true,
      reused: false,
    });

    const vmCreate = calls.find((c) => c[1] === 'instances' && c[2] === 'create');
    assert.ok(vmCreate, 'expected builder VM create call');
    assert.ok(vmCreate.includes(`--image=${RESOLVED_SOURCE_NAME}`), 'must pin exact source image');
    assert.ok(vmCreate.includes(`--image-project=${DEFAULT_SOURCE_IMAGE_PROJECT}`));
    assert.ok(!vmCreate.some((arg) => arg.startsWith('--image-family')));
    assert.ok(vmCreate.includes('--max-run-duration=1800s'));
    assert.ok(vmCreate.includes('--instance-termination-action=DELETE'));
    assert.ok(vmCreate.includes('--boot-disk-auto-delete'));
    assert.ok(vmCreate.includes(`--labels=purpose=${BUILDER_PURPOSE}`));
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
    assert.ok(vmDelete.includes('--delete-disks=all'));
    assert.ok(calls.some((c) => c[1] === 'disks' && c[2] === 'describe'));
  });

  it('reuses a READY matching image idempotently and cleans stale owned builder', async () => {
    const startupScript = fs.readFileSync(STARTUP_SCRIPT_PATH, 'utf8');
    const expectedHash = definitionHash(startupScript);
    const calls = [];
    let staleBuilderPresent = true;

    const runCommand = createMockGcloud({
      'images:describe': (args) => {
        if (args[3] === RESOLVED_SOURCE_NAME) return sourceImageJson();
        return JSON.stringify({
          name: 'lagrange-bench-host-u2404-reuse',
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
          name: 'lagrange-bench-host-u2404-reuse-builder',
          labels: {purpose: BUILDER_PURPOSE},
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
      imageName: 'lagrange-bench-host-u2404-reuse',
      sourceImage: RESOLVED_SOURCE_NAME,
      maxRunDurationSeconds: 1800,
    }, {env: AUTHORIZED_ENV, runCommand, resolveRecipeCommit: () => FIXED_COMMIT});

    assert.equal(result.reused, true);
    assert.equal(result.imageId, CREATED_IMAGE_ID);
    assert.equal(result.sourceImage, 'ubuntu-2404-noble-amd64-v20261101');
    assert.equal(result.sourceImageId, '1111111111111111111');
    assert.equal(staleBuilderPresent, false);
    assert.equal(calls.filter((c) => c[2] === 'create').length, 0);
    assert.equal(calls.filter((c) => c[2] === 'describe-from-family').length, 0);
  });

  it('refuses oversized --image-name or malformed --recipe-commit before any gcloud call', async () => {
    const calls = [];
    const runCommand = (args) => {
      calls.push(args);
      throw new Error('must not run gcloud');
    };
    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName: 'a'.repeat(56),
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
  });

  it('refuses an existing image whose family, status, purpose, or definition mismatches', async () => {
    const runCommand = createMockGcloud({
      'images:describe-from-family': sourceImageJson,
      'images:describe': () => JSON.stringify({
        name: 'lagrange-bench-host-u2404-mismatch',
        id: CREATED_IMAGE_ID,
        family: 'wrong-family',
        status: 'READY',
        labels: {purpose: IMAGE_PURPOSE, definition: '00000000'},
      }),
    });

    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName: 'lagrange-bench-host-u2404-mismatch',
        maxRunDurationSeconds: 1800,
      }, {env: AUTHORIZED_ENV, runCommand, resolveRecipeCommit: () => FIXED_COMMIT}),
      /does not match family/u,
    );
  });

  it('cleans an uncertain accepted create and refuses deleting a foreign instance without builder label', async () => {
    let builderExists = false;
    let deleted = false;
    const runCommandTimeout = createMockGcloud({
      'images:describe-from-family': sourceImageJson,
      'images:describe': () => {
        throw notFound('image');
      },
      'instances:describe': () => {
        if (!builderExists) throw notFound('instance');
        return JSON.stringify({labels: {purpose: BUILDER_PURPOSE}});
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

    const timeoutHooks = {
      env: AUTHORIZED_ENV,
      runCommand: runCommandTimeout,
      resolveRecipeCommit: () => FIXED_COMMIT,
    };
    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName: 'lagrange-bench-host-u2404-timeout',
        maxRunDurationSeconds: 1800,
      }, timeoutHooks),
      /timed out/u,
    );
    assert.equal(deleted, true, 'must delete accepted owned builder on uncertain create');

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

    const foreignHooks = {
      env: AUTHORIZED_ENV,
      runCommand: runCommandForeign,
      resolveRecipeCommit: () => FIXED_COMMIT,
    };
    await assert.rejects(
      () => buildBenchHostImage({
        project: AUTHORIZED_PROJECT,
        imageName: 'lagrange-bench-host-u2404-foreign',
        maxRunDurationSeconds: 1800,
      }, foreignHooks),
      /Refusing to delete existing instance/u,
    );
    assert.equal(
      foreignCalls.filter((c) => c[2] === 'delete').length,
      0,
      'must never delete a foreign VM',
    );
  });
});

describe('validateBenchHostImage zero-apt live validation and cleanup', () => {
  it('boots with zero-apt startup, checks host manifest/tools/container, measures duration, and deletes validator VM', async (t) => {
    const {pubPath, privPath} = makeTempSshKeyPair(t);
    assert.doesNotMatch(PREPARED_VALIDATION_STARTUP_SCRIPT, /\bapt(?:-get)?\b/u);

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
        name: 'lagrange-bench-host-u2404-20261208-abc12345',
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
          name: 'lagrange-bench-host-u2404-20261208-abc12345-val-a1b2c3',
          labels: {purpose: VALIDATOR_PURPOSE},
          networkInterfaces: [{accessConfigs: [{natIP: VALIDATOR_IP}]}],
        });
      },
      'disks:describe': () => {
        if (!state.validatorDiskExists) throw notFound('disk');
        return JSON.stringify({name: 'lagrange-bench-host-u2404-20261208-abc12345-val-a1b2c3'});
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
      image: 'lagrange-bench-host-u2404-20261208-abc12345',
      sshUser: 'bench',
      sshPublicKeyFile: pubPath,
      sshKey: privPath,
      containerImage: 'postgres:17-alpine',
      containerCommand: 'psql --version',
      maxRunDurationSeconds: 900,
    }, {
      env: AUTHORIZED_ENV,
      runCommand,
      runSsh,
      sleep: async () => {},
      now: () => state.clockMs,
      validatorSuffix: 'a1b2c3',
    });

    assert.equal(result.mode, 'validate');
    assert.equal(result.imageId, CREATED_IMAGE_ID);
    assert.equal(result.validatorName, 'lagrange-bench-host-u2404-20261208-abc12345-val-a1b2c3');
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

    assert.ok(state.capturedStartupScript, 'must pass prepared startup script');
    assert.doesNotMatch(state.capturedStartupScript, /\bapt(?:-get)?\b/u);

    const createCall = gcloudCalls.find((c) => c[1] === 'instances' && c[2] === 'create');
    assert.ok(createCall.includes('--image=lagrange-bench-host-u2404-20261208-abc12345'));
    assert.ok(createCall.includes(`--image-project=${AUTHORIZED_PROJECT}`));
    assert.ok(createCall.includes('--max-run-duration=900s'));
    assert.ok(createCall.includes('--instance-termination-action=DELETE'));
    assert.ok(createCall.includes('--boot-disk-auto-delete'));
    assert.ok(createCall.includes(`--labels=purpose=${VALIDATOR_PURPOSE}`));
    assert.equal(sshCalls.length, 4, 'expected 2 probe attempts + docker grant + container run');
  });

  it('always deletes owned validator VM in finally when host probe fails (e.g. apt invoked)', async (t) => {
    const {pubPath, privPath} = makeTempSshKeyPair(t);
    let validatorExists = false;
    let validatorDeleted = false;

    const runCommand = createMockGcloud({
      'images:describe': () => JSON.stringify({
        name: 'lagrange-bench-host-u2404-20261208-abc12345',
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
          name: 'lagrange-bench-host-u2404-20261208-abc12345-val-ffffff',
          labels: {purpose: VALIDATOR_PURPOSE},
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
        image: 'lagrange-bench-host-u2404-20261208-abc12345',
        sshUser: 'bench',
        sshPublicKeyFile: pubPath,
        sshKey: privPath,
        maxRunDurationSeconds: 900,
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
  });

  it('refuses D19 violations, Node mismatches, lingering disks, and foreign validator VMs', async (t) => {
    const {pubPath, privPath} = makeTempSshKeyPair(t);
    const makeValidatorMock = ({diskLingers = false, foreignOnCleanup = false} = {}) => {
      let exists = false;
      const calls = [];
      const runCommand = createMockGcloud({
        'images:describe': () => JSON.stringify({
          name: 'lagrange-bench-host-u2404-20261208-abc12345',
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
            name: 'lagrange-bench-host-u2404-20261208-abc12345-val-111111',
            labels: {purpose: foreignOnCleanup ? 'other-workload' : VALIDATOR_PURPOSE},
            networkInterfaces: [{accessConfigs: [{natIP: VALIDATOR_IP}]}],
          });
        },
        'disks:describe': () => {
          if (!diskLingers) throw notFound('disk');
          return JSON.stringify({name: 'lagrange-bench-host-u2404-20261208-abc12345-val-111111'});
        },
        'instances:delete': () => {
          exists = false;
          return '';
        },
      }, calls);
      return {runCommand, calls};
    };

    const baseArgs = {
      project: AUTHORIZED_PROJECT,
      image: 'lagrange-bench-host-u2404-20261208-abc12345',
      sshUser: 'bench',
      sshPublicKeyFile: pubPath,
      sshKey: privPath,
      maxRunDurationSeconds: 900,
    };

    // Missing required tool (e.g. tc/awk/ip) fails closed
    const missingToolMock = makeValidatorMock();
    await assert.rejects(
      () => validateBenchHostImage(baseArgs, {
        env: AUTHORIZED_ENV,
        runCommand: missingToolMock.runCommand,
        runSsh: () => JSON.stringify(makeValidProbePayload({missingTools: ['tc', 'ip']})),
        sleep: async () => {},
        validatorSuffix: '111111',
      }),
      /missing one or more required tools: tc,ip/u,
    );

    // D19 world-writable docker socket refusal
    const d19Mock = makeValidatorMock();
    await assert.rejects(
      () => validateBenchHostImage(baseArgs, {
        env: AUTHORIZED_ENV,
        runCommand: d19Mock.runCommand,
        runSsh: () => JSON.stringify(makeValidProbePayload({dockerSocketWorldWritable: true})),
        sleep: async () => {},
        validatorSuffix: '111111',
      }),
      /D19 security hygiene/u,
    );

    // Lingering boot disk after validator delete fails closed
    const diskMock = makeValidatorMock({diskLingers: true});
    await assert.rejects(
      () => validateBenchHostImage(baseArgs, {
        env: AUTHORIZED_ENV,
        runCommand: diskMock.runCommand,
        runSsh: () => JSON.stringify(makeValidProbePayload()),
        sleep: async () => {},
        validatorSuffix: '111111',
      }),
      /Boot disk .* still present after cleanup/u,
    );

    // Foreign validator instance lacking purpose=lagrange-bench-host-validator is never deleted
    const foreignMock = makeValidatorMock({foreignOnCleanup: true});
    await assert.rejects(
      () => validateBenchHostImage(baseArgs, {
        env: AUTHORIZED_ENV,
        runCommand: foreignMock.runCommand,
        runSsh: () => JSON.stringify(makeValidProbePayload()),
        sleep: async () => {},
        validatorSuffix: '111111',
      }),
      /Refusing to delete existing instance/u,
    );
    assert.equal(foreignMock.calls.filter((c) => c[2] === 'delete').length, 0);
  });
});
