// Executable bash tests for VM_HOST_MODE=prepared in docs/benchmarks/cloud/provision-gcp.sh.
// Verifies one-time immutable image resolution (--image, never --image-family),
// zero-apt fail-closed prepared startup verification, --place forwarding, and fail-closed refusals.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  arrayFilter,
  arrayFindIndex,
  arrayJoin,
  arrayMap,
  arraySome,
  stringIncludes,
  stringSplit,
  stringTrim,
} from '../real-product-captured-intrinsics.js';
import {
  BASH,
  LIFETIME_ARGS,
  NODES,
  ROOT,
  RUNNER,
  called,
  created,
  refusedBeforeGcloud,
  runScript,
} from './provision-gcp-script-harness.js';

const PREPARED_FAMILY = 'lagrange-bench-host-ubuntu2404';
const PREPARED_IMAGE_NAME = 'lagrange-bench-host-ubuntu2404-20261208';
const PREPARED_IMAGE_ID = '9876543210123456789';
const PREPARED_TOOLS = Object.freeze([
  'docker', 'git', 'node', 'npm', 'curl', 'tar', 'ip', 'tc', 'ping', 'awk',
]);

function seededPreparedImages() {
  return {
    images: {
      [PREPARED_IMAGE_NAME]: {
        name: PREPARED_IMAGE_NAME,
        id: PREPARED_IMAGE_ID,
        status: 'READY',
        family: PREPARED_FAMILY,
        project: 'bench-project',
      },
      'standalone-prepared-20261208': {
        name: 'standalone-prepared-20261208',
        id: '112233445566778899',
        status: 'READY',
        project: 'bench-project',
      },
      'trap-harness-image': {
        name: 'trap-harness-image',
        id: '555555555555555555',
        status: 'READY',
        family: 'lagrange-distributed-harness',
        project: 'bench-project',
      },
    },
    imageFamilies: {
      [`bench-project__${PREPARED_FAMILY}`]: PREPARED_IMAGE_NAME,
      'bench-project__lagrange-distributed-harness': 'trap-harness-image',
    },
  };
}

function buildPreparedStartupHarness(workDir, {omitTools = [], dockerActive = true} = {}) {
  const binDir = path.join(workDir, 'bin');
  fs.mkdirSync(binDir, {recursive: true});
  const aptLog = path.join(workDir, 'apt.log');
  const systemctlLog = path.join(workDir, 'systemctl.log');
  fs.writeFileSync(aptLog, '');
  fs.writeFileSync(systemctlLog, '');
  for (const installer of ['apt', 'apt-get', 'dpkg']) {
    fs.writeFileSync(
      path.join(binDir, installer),
      `#!${BASH}\necho "${installer} $*" >> ${JSON.stringify(aptLog)}\nexit 99\n`,
      {mode: 0o755},
    );
  }
  for (const tool of PREPARED_TOOLS) {
    if (arraySome(omitTools, (name) => name === tool)) continue;
    fs.writeFileSync(path.join(binDir, tool), `#!${BASH}\nexit 0\n`, {mode: 0o755});
  }
  fs.writeFileSync(
    path.join(binDir, 'systemctl'),
    arrayJoin([
      `#!${BASH}`,
      'set -euo pipefail',
      `printf '%s\\n' "$*" >> ${JSON.stringify(systemctlLog)}`,
      'if [ "${1:-}" = "is-active" ]; then',
      `  exit ${dockerActive ? 0 : 3}`,
      'fi',
      'exit 0',
    ], '\n'),
    {mode: 0o755},
  );
  return {binDir, aptLog, systemctlLog};
}

test('prepared host startup executes zero apt/apt-get commands, verifies tools & docker, and fails closed when any tool is absent', (t) => {
  const seeded = seededPreparedImages();
  const run = runScript({
    ...seeded,
    env: {
      VM_HOST_MODE: 'prepared',
      IMAGE_PROJECT: 'bench-project',
      IMAGE_FAMILY: PREPARED_FAMILY,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.startup, /\bapt(-get)?\b/u, 'prepared startup must never invoke apt');
  assert.doesNotMatch(run.startup, /usermod -aG docker|chmod 666 \/var\/run\/docker\.sock/u);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provision-gcp-prepared-startup-'));
  t.after(() => fs.rmSync(workDir, {recursive: true, force: true}));
  const startupFile = path.join(workDir, 'startup.sh');
  fs.writeFileSync(startupFile, run.startup, {mode: 0o755});

  // 1. Healthy prepared host: all required tools present, docker active, zero apt invocations.
  const okDir = path.join(workDir, 'ok');
  const okEnv = buildPreparedStartupHarness(okDir);
  const okRun = spawnSync(BASH, [startupFile], {encoding: 'utf8', env: {PATH: okEnv.binDir}});
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.equal(stringTrim(fs.readFileSync(okEnv.aptLog, 'utf8')), '');
  assert.deepEqual(
    arrayFilter(stringSplit(stringTrim(fs.readFileSync(okEnv.systemctlLog, 'utf8')), '\n'), Boolean),
    ['enable --now docker', 'is-active --quiet docker'],
  );

  // 2. Missing required tool fails closed non-zero without invoking apt or systemctl.
  for (const missingTool of ['curl', 'node', 'tc', 'docker']) {
    const missDir = path.join(workDir, `miss-${missingTool}`);
    const missEnv = buildPreparedStartupHarness(missDir, {omitTools: [missingTool]});
    const missRun = spawnSync(BASH, [startupFile], {encoding: 'utf8', env: {PATH: missEnv.binDir}});
    assert.notEqual(missRun.status, 0, `missing ${missingTool} must fail`);
    assert.ok(stringIncludes(missRun.stderr, missingTool), missRun.stderr);
    assert.equal(stringTrim(fs.readFileSync(missEnv.aptLog, 'utf8')), '');
    assert.equal(stringTrim(fs.readFileSync(missEnv.systemctlLog, 'utf8')), '');
  }

  // 3. Inactive docker fails closed non-zero.
  const deadDir = path.join(workDir, 'dead-docker');
  const deadEnv = buildPreparedStartupHarness(deadDir, {dockerActive: false});
  const deadRun = spawnSync(BASH, [startupFile], {encoding: 'utf8', env: {PATH: deadEnv.binDir}});
  assert.notEqual(deadRun.status, 0);
  assert.match(deadRun.stderr, /docker service is not active/u);
  assert.equal(stringTrim(fs.readFileSync(deadEnv.aptLog, 'utf8')), '');
});

test('prepared host mode resolves one exact READY immutable image, uses --image (never --image-family), exports identity, forwards --place, and preserves lifetime/custody/teardown', () => {
  const seeded = seededPreparedImages();

  // 1. Explicit IMAGE_FAMILY + IMAGE_PROJECT resolves ONCE via describe-from-family for ONLY that family.
  const byFamily = runScript({
    ...seeded,
    env: {
      VM_HOST_MODE: 'prepared',
      IMAGE_PROJECT: 'bench-project',
      IMAGE_FAMILY: PREPARED_FAMILY,
    },
  });
  assert.equal(byFamily.status, 0, byFamily.stderr);
  assert.deepEqual(
    called(byFamily, /^gcloud compute images describe-from-family /u),
    [`gcloud compute images describe-from-family ${PREPARED_FAMILY} --project=bench-project --format=json`],
  );
  assert.deepEqual(called(byFamily, /^gcloud compute images describe /u), []);
  const diskDescribes = called(byFamily, /^gcloud compute disks describe /u);
  assert.equal(diskDescribes.length, NODES.length, 'must read back every VM boot disk');
  for (const line of diskDescribes) {
    assert.ok(stringIncludes(line, '--format=json'), line);
  }
  const firstCreate = arrayFindIndex(byFamily.lines, (line) => / create /u.test(line));
  const modeAt = arrayFindIndex(byFamily.lines, (line) => line === '[gcp] VM host mode: prepared');
  const imgAt = arrayFindIndex(
    byFamily.lines,
    (line) => line === `[gcp] VM image: name ${PREPARED_IMAGE_NAME} (id ${PREPARED_IMAGE_ID}, family ${PREPARED_FAMILY}) in project bench-project`,
  );
  assert.ok(modeAt >= 0 && modeAt < firstCreate, arrayJoin(byFamily.lines, '\n'));
  assert.ok(imgAt >= 0 && imgAt < firstCreate, arrayJoin(byFamily.lines, '\n'));
  const createCmd = created(byFamily);
  assert.ok(
    stringIncludes(createCmd, `--image=${PREPARED_IMAGE_NAME} --image-project=bench-project`),
    createCmd,
  );
  assert.equal(stringIncludes(createCmd, '--image-family='), false, createCmd);
  assert.deepEqual(byFamily.lifetimes, arrayMap(NODES, () => LIFETIME_ARGS));
  for (const exported of [
    `IMAGE_FAMILY="${PREPARED_FAMILY}"`,
    'IMAGE_PROJECT="bench-project"',
    'VM_HOST_MODE="prepared"',
    `IMAGE_NAME="${PREPARED_IMAGE_NAME}"`,
    `IMAGE_ID="${PREPARED_IMAGE_ID}"`,
  ]) {
    assert.ok(arraySome(byFamily.lines, (line) => line === `export ${exported}`), exported);
  }
  assert.ok(
    arraySome(byFamily.lines, (line) =>
      stringIncludes(line, '--vm-image-family "${IMAGE_FAMILY}" --vm-image-project "${IMAGE_PROJECT}" --dry-run')),
    'Step 3 hint must include --vm-image-family when resolved family is non-empty',
  );
  // Teardown works cleanly even if creation-only VM_HOST_MODE=prepared is set without IMAGE_NAME/IMAGE_FAMILY.
  const torn = runScript({
    args: ['--teardown'],
    sharedDir: byFamily.dir,
    env: {GCP_SPEND_LEDGER_FILE: byFamily.ledgerFile, VM_HOST_MODE: 'prepared'},
  });
  assert.equal(torn.status, 0, torn.stderr);
  assert.deepEqual(torn.instances, []);
  assert.deepEqual(torn.disks, []);
  assert.deepEqual(torn.firewall, []);

  // 2. Explicit IMAGE_NAME (standalone image with no family) uses images describe ONCE and zero describe-from-family.
  const byName = runScript({
    ...seeded,
    env: {
      VM_HOST_MODE: 'prepared',
      IMAGE_PROJECT: 'bench-project',
      IMAGE_NAME: 'standalone-prepared-20261208',
    },
  });
  assert.equal(byName.status, 0, byName.stderr);
  assert.deepEqual(
    called(byName, /^gcloud compute images describe /u),
    ['gcloud compute images describe standalone-prepared-20261208 --project=bench-project --format=json'],
  );
  assert.deepEqual(called(byName, /^gcloud compute images describe-from-family /u), []);
  assert.ok(
    stringIncludes(created(byName), '--image=standalone-prepared-20261208 --image-project=bench-project'),
  );
  assert.ok(arraySome(byName.lines, (line) => line === 'export IMAGE_FAMILY=""'));
  assert.ok(arraySome(byName.lines, (line) => line === 'export IMAGE_NAME="standalone-prepared-20261208"'));
  assert.ok(arraySome(byName.lines, (line) => line === 'export IMAGE_ID="112233445566778899"'));

  // 3. --place in prepared mode forwards --vm-host-mode, --vm-image-name, --vm-image-id (and family when non-empty).
  const basePreparedPlace = {
    HOSTS: '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
    SSH_HOSTS: '1.2.3.4,1.2.3.5,1.2.3.6,1.2.3.9',
    SSH_USER: 'bench',
    VM_HOST_MODE: 'prepared',
    IMAGE_PROJECT: 'bench-project',
    IMAGE_NAME: PREPARED_IMAGE_NAME,
    IMAGE_ID: PREPARED_IMAGE_ID,
    IMAGE_FAMILY: PREPARED_FAMILY,
    BOOT_DISK_SIZE: '50GB',
    BOOT_DISK_TYPE: 'pd-ssd',
    FIREWALL_ALLOW: 'tcp:1-65535,udp:1-65535,icmp',
  };
  const placeWithFamily = runScript({
    args: ['--place', '--client-checkout', '/srv/c'],
    env: basePreparedPlace,
  });
  assert.equal(placeWithFamily.status, 0, placeWithFamily.stderr);
  assert.deepEqual(placeWithFamily.nodeArgv, [
    RUNNER,
    '--execution-target', 'gcp', '--provision',
    '--hosts', basePreparedPlace.HOSTS, '--ssh-hosts', basePreparedPlace.SSH_HOSTS,
    '--ssh-user', 'bench',
    '--vm-host-mode', 'prepared', '--vm-image-name', PREPARED_IMAGE_NAME,
    '--vm-image-id', PREPARED_IMAGE_ID, '--vm-image-family', PREPARED_FAMILY,
    '--vm-image-project', 'bench-project', '--vm-boot-disk-size', '50GB',
    '--vm-boot-disk-type', 'pd-ssd', '--vm-firewall-allow', 'tcp:1-65535,udp:1-65535,icmp',
    '--client-checkout', '/srv/c',
  ]);
  const placeStandalone = runScript({
    args: ['--place', '--client-checkout', '/srv/c'],
    env: {...basePreparedPlace, IMAGE_FAMILY: ''},
  });
  assert.equal(placeStandalone.status, 0, placeStandalone.stderr);
  assert.equal(arraySome(placeStandalone.nodeArgv, (arg) => arg === '--vm-image-family'), false);
  assert.ok(arraySome(placeStandalone.nodeArgv, (arg) => arg === PREPARED_IMAGE_NAME));
});

test('invalid or incomplete prepared image selection is refused before any firewall, VM creation, or spend reservation', () => {
  // 1. Pre-gcloud validation refusals (exit 2, zero gcloud calls, no ledger created).
  const preGcloudCases = [
    [{VM_HOST_MODE: 'custom'}, 'VM_HOST_MODE must be'],
    [{VM_HOST_MODE: 'prepared', IMAGE_FAMILY: PREPARED_FAMILY}, 'IMAGE_PROJECT is required'],
    [{VM_HOST_MODE: 'prepared', IMAGE_PROJECT: 'ubuntu-os-cloud', IMAGE_FAMILY: PREPARED_FAMILY},
      'IMAGE_PROJECT cannot be \'ubuntu-os-cloud\''],
    [{VM_HOST_MODE: 'prepared', IMAGE_PROJECT: 'bench-project'},
      'requires explicit IMAGE_NAME or IMAGE_FAMILY'],
    [{IMAGE_NAME: PREPARED_IMAGE_NAME}, 'IMAGE_NAME requires VM_HOST_MODE=prepared'],
    [{VM_HOST_MODE: 'standard', IMAGE_NAME: PREPARED_IMAGE_NAME},
      'IMAGE_NAME requires VM_HOST_MODE=prepared'],
    [{VM_HOST_MODE: 'standard', IMAGE_ID: PREPARED_IMAGE_ID},
      'IMAGE_ID requires VM_HOST_MODE=prepared'],
    [{VM_HOST_MODE: 'prepared', IMAGE_PROJECT: 'bench-project', IMAGE_NAME: '../bad'},
      'IMAGE_NAME must be a valid GCP image identifier'],
  ];
  for (const [env, expectedMsg] of preGcloudCases) {
    const run = runScript({env});
    refusedBeforeGcloud(run, expectedMsg);
    assert.equal(fs.existsSync(run.ledgerFile), false, `no spend ledger on ${expectedMsg}`);
  }

  // 2. Post-describe validation refusals (exit 1 BEFORE spend admission, firewall, or VM create).
  const describeFailCases = [
    {
      label: 'non-READY image',
      images: {
        'pending-img': {
          name: 'pending-img', id: '42', status: 'PENDING', family: PREPARED_FAMILY,
          project: 'bench-project',
        },
      },
      env: {VM_HOST_MODE: 'prepared', IMAGE_PROJECT: 'bench-project', IMAGE_NAME: 'pending-img'},
      expectedStderr: /expected READY/u,
    },
    {
      label: 'family mismatch',
      images: {
        [PREPARED_IMAGE_NAME]: {
          name: PREPARED_IMAGE_NAME, id: PREPARED_IMAGE_ID, status: 'READY',
          family: 'other-family', project: 'bench-project',
        },
      },
      env: {
        VM_HOST_MODE: 'prepared',
        IMAGE_PROJECT: 'bench-project',
        IMAGE_NAME: PREPARED_IMAGE_NAME,
        IMAGE_FAMILY: PREPARED_FAMILY,
      },
      expectedStderr: /expected IMAGE_FAMILY/u,
    },
    {
      label: 'missing image name',
      images: {},
      env: {VM_HOST_MODE: 'prepared', IMAGE_PROJECT: 'bench-project', IMAGE_NAME: 'missing-img'},
      expectedStderr: /could not describe prepared VM image missing-img/u,
    },
    {
      label: 'missing image family',
      images: {},
      env: {VM_HOST_MODE: 'prepared', IMAGE_PROJECT: 'bench-project', IMAGE_FAMILY: 'missing-fam'},
      expectedStderr: /could not resolve prepared VM image from family missing-fam/u,
    },
  ];
  for (const tc of describeFailCases) {
    const run = runScript({images: tc.images, env: tc.env});
    assert.equal(run.status, 1, `${tc.label}: ${run.stderr}`);
    assert.match(run.stderr, tc.expectedStderr, tc.label);
    assert.deepEqual(called(run, / create /u), [], `${tc.label}: no create calls`);
    assert.deepEqual(run.instances, [], tc.label);
    assert.deepEqual(run.firewall, [], tc.label);
    assert.equal(fs.existsSync(run.ledgerFile), false, `${tc.label}: no spend attempt consumed`);
  }

  // 3. --place refuses missing IMAGE_NAME / IMAGE_ID / stock project under prepared mode before node runs.
  const preparedPlace = {
    HOSTS: '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9',
    SSH_HOSTS: '1.2.3.4',
    SSH_USER: 'bench',
    VM_HOST_MODE: 'prepared',
    IMAGE_PROJECT: 'bench-project',
    IMAGE_NAME: PREPARED_IMAGE_NAME,
    IMAGE_ID: PREPARED_IMAGE_ID,
    BOOT_DISK_SIZE: '50GB',
    BOOT_DISK_TYPE: 'pd-ssd',
    FIREWALL_ALLOW: 'tcp:1-65535,udp:1-65535,icmp',
  };
  for (const missing of ['IMAGE_NAME', 'IMAGE_ID', 'IMAGE_PROJECT']) {
    const run = runScript({
      args: ['--place', '--client-checkout', '/srv/c'],
      env: {...preparedPlace, [missing]: ''},
    });
    assert.equal(run.status, 2, `place missing ${missing}`);
    assert.equal(run.nodeArgv, null, `place missing ${missing}: node must not run`);
  }
  const stockPlace = runScript({
    args: ['--place', '--client-checkout', '/srv/c'],
    env: {...preparedPlace, IMAGE_PROJECT: 'ubuntu-os-cloud'},
  });
  assert.equal(stockPlace.status, 2);
  assert.equal(stockPlace.nodeArgv, null);
});

test('boot-disk sourceImageId / sourceImage provider readback fails closed and rolls back on drift, missing id, or disk describe failure', (t) => {
  const seeded = seededPreparedImages();
  const unrelated = ['unrelated-vm-keep'];
  const preparedEnv = {
    CLUSTER_VM_COUNT: '4',
    VM_HOST_MODE: 'prepared',
    IMAGE_PROJECT: 'bench-project',
    IMAGE_FAMILY: PREPARED_FAMILY,
  };
  const driftCases = [
    {
      label: 'mismatched-sourceImageId',
      flags: [[
        'bad-disk-readback-lagrange-bench-3',
        JSON.stringify({
          name: 'lagrange-bench-3',
          sourceImage: `https://www.googleapis.com/compute/v1/projects/bench-project/global/images/${PREPARED_IMAGE_NAME}`,
          sourceImageId: '9999999999999999999',
        }),
      ]],
      expectedStderr: /VM lagrange-bench-3 boot-disk readback sourceImageId \(9999999999999999999\) != expected \(9876543210123456789\)/u,
    },
    {
      label: 'missing-sourceImageId',
      flags: [[
        'bad-disk-readback-lagrange-bench-2',
        JSON.stringify({
          name: 'lagrange-bench-2',
          sourceImage: `https://www.googleapis.com/compute/v1/projects/bench-project/global/images/${PREPARED_IMAGE_NAME}`,
        }),
      ]],
      expectedStderr: /VM lagrange-bench-2 boot-disk readback sourceImageId \(missing\) != expected \(9876543210123456789\)/u,
    },
    {
      label: 'mismatched-sourceImage-name',
      flags: [[
        'bad-disk-readback-lagrange-bench-4',
        JSON.stringify({
          name: 'lagrange-bench-4',
          sourceImage: 'https://www.googleapis.com/compute/v1/projects/bench-project/global/images/other-image-v1',
          sourceImageId: PREPARED_IMAGE_ID,
        }),
      ]],
      expectedStderr: /VM lagrange-bench-4 boot-disk readback sourceImage .* does not match expected image name/u,
    },
    {
      label: 'disk-describe-api-error',
      flags: ['fail-describe-disk-lagrange-bench-2'],
      expectedStderr: /could not read back boot disk for created VM lagrange-bench-2 for sourceImageId verification/u,
    },
  ];

  for (const tc of driftCases) {
    const run = runScript({
      ...seeded,
      env: preparedEnv,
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
    assert.deepEqual(run.firewall, ['unrelated-fw'], `${tc.label}: firewall rolled back`);
  }

  // Direct gcp-spend-admission.mjs --verify-readback-batch checks (matching pass + half-specified usage refusal + wrong disk name).
  const admitScript = path.join(ROOT, 'docs/benchmarks/cloud/gcp-spend-admission.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-disk-rb-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));
  const vmPath = path.join(tmp, 'vm1.json');
  const diskOkPath = path.join(tmp, 'disk1-ok.json');
  const diskWrongNamePath = path.join(tmp, 'disk1-wrong-name.json');
  fs.writeFileSync(vmPath, JSON.stringify({
    name: 'lagrange-bench-1',
    scheduling: {maxRunDuration: {seconds: '3600'}, instanceTerminationAction: 'DELETE'},
    disks: [{boot: true, autoDelete: true, source: 'zones/europe-north1-a/disks/lagrange-bench-1'}],
    networkInterfaces: [{networkIP: '10.0.0.1', accessConfigs: [{natIP: '34.0.0.1'}]}],
  }));
  const imageUri = `https://www.googleapis.com/compute/v1/projects/bench-project/global/images/${PREPARED_IMAGE_NAME}`;
  fs.writeFileSync(diskOkPath, JSON.stringify({
    name: 'lagrange-bench-1',
    sourceImage: imageUri,
    sourceImageId: PREPARED_IMAGE_ID,
  }));
  fs.writeFileSync(diskWrongNamePath, JSON.stringify({
    name: 'other-disk',
    sourceImage: imageUri,
    sourceImageId: PREPARED_IMAGE_ID,
  }));

  const okBatch = spawnSync(process.execPath, [
    admitScript, '--verify-readback-batch',
    '--expected-max-run-duration-seconds', '3600',
    '--expected-source-image-id', PREPARED_IMAGE_ID,
    '--expected-source-image-name', PREPARED_IMAGE_NAME,
    '--readback-entry', `lagrange-bench-1=${vmPath}`,
    '--boot-disk-readback-entry', `lagrange-bench-1=${diskOkPath}`,
  ], {encoding: 'utf8'});
  assert.equal(okBatch.status, 0, okBatch.stderr);
  const okParsed = JSON.parse(okBatch.stdout);
  assert.equal(okParsed.verified, true);
  assert.equal(okParsed.instances[0].sourceImageId, PREPARED_IMAGE_ID);
  assert.equal(okParsed.instances[0].sourceImage, imageUri);

  const wrongDiskName = spawnSync(process.execPath, [
    admitScript, '--verify-readback-batch',
    '--expected-max-run-duration-seconds', '3600',
    '--expected-source-image-id', PREPARED_IMAGE_ID,
    '--expected-source-image-name', PREPARED_IMAGE_NAME,
    '--readback-entry', `lagrange-bench-1=${vmPath}`,
    '--boot-disk-readback-entry', `lagrange-bench-1=${diskWrongNamePath}`,
  ], {encoding: 'utf8'});
  assert.equal(wrongDiskName.status, 1);
  assert.match(wrongDiskName.stderr, /boot-disk readback disk name \(other-disk\) != expected \(lagrange-bench-1\)/u);

  const halfSpecified = spawnSync(process.execPath, [
    admitScript, '--verify-readback-batch',
    '--expected-max-run-duration-seconds', '3600',
    '--expected-source-image-id', PREPARED_IMAGE_ID,
    '--readback-entry', `lagrange-bench-1=${vmPath}`,
    '--boot-disk-readback-entry', `lagrange-bench-1=${diskOkPath}`,
  ], {encoding: 'utf8'});
  assert.equal(halfSpecified.status, 2);
  assert.match(halfSpecified.stderr, /--expected-source-image-name must be a valid image name/u);
});
