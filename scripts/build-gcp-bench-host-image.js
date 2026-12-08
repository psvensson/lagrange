#!/usr/bin/env node

import {execFileSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {ACTION, authorizeAction, isAuthorized} from './action-authority.js';
import {
  gcpVmLifetimeGcloudArgs,
  parseGcpVmMaxRunDurationSeconds,
} from '../test/distributed/harness/gcp-vm-lifetime.js';

const IMAGE_FAMILY = 'lagrange-bench-host-ubuntu2404';
const IMAGE_NAME_PREFIX = 'lagrange-bench-host-u2404';
const IMAGE_PURPOSE = 'lagrange-bench-host';
const BUILDER_PURPOSE = 'lagrange-bench-host-builder';
const VALIDATOR_PURPOSE = 'lagrange-bench-host-validator';
const READY_MARKER = 'LAGRANGE_GCP_BENCH_HOST_IMAGE_READY';
const NODE_VERSION = 'v22.23.2';
const DEFAULT_SOURCE_IMAGE_FAMILY = 'ubuntu-2404-lts-amd64';
const DEFAULT_SOURCE_IMAGE_PROJECT = 'ubuntu-os-cloud';
const DEFAULT_ZONE = 'europe-north1-a';
const DEFAULT_STORAGE_LOCATION = 'eu';
const DEFAULT_MACHINE_TYPE = 'e2-standard-2';
const DEFAULT_VALIDATOR_MACHINE_TYPE = 'e2-standard-4';
const DEFAULT_BOOT_DISK_SIZE_GB = 20;
const DEFAULT_BOOT_DISK_TYPE = 'pd-ssd';
const DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS = 1800;
const DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS = 900;
const C = Object.freeze({
  imageOsLabel: 'ubuntu-2404', imageNodeLabel: '22-23-2',
  imageManifestSchema: 'lagrange-bench-host-image/v1', builderSuffix: '-builder',
  validatorMarker: '-val-', cloudAuthEnv: 'LAGRANGE_AUTHORIZE_CLOUD_PROJECT',
  refusedPrefix: 'build-gcp-bench-host-image: creating hosts in ',
  lifetimeLabel: '--max-run-duration-seconds',
  validatorLifetimeLabel: '--validator-max-run-duration-seconds',
  bootDiskSizeFlag: '--boot-disk-size-gb', pollIntervalMs: 10000, buildTimeoutMs: 1200000,
  validationPollIntervalMs: 5000, validationTimeoutMs: 300000, commandTimeoutMs: 180000,
  sshCommandTimeoutMs: 120000, gitTimeoutMs: 15000, hashAlg: 'sha256', hashEnc: 'hex',
  hashLen: 8, shortCommitLen: 12, isoDateEnd: 10, validatorRandomBytes: 3, maxGceNameLen: 63,
  secondsPerHour: 3600, hoursPerMonth: 730, msPerSecond: 1000, usdScale: 10000,
  hoursScale: 10000, secondsScale: 1000, jsonIndent: 2, cliArgOffset: 2, encoding: 'utf8',
  nl: '\n', comma: ',', hyphen: '-', space: ' ', optionPrefix: '--', gbSuffix: 'GB',
  readyStatus: 'READY', singleQuote: '\'', escapedSingleQuote: '\'\\\'\'',
  tempDirPrefix: 'lagrange-bench-host-val-', preparedStartupFile: 'prepared-startup.sh',
  knownHostsFile: 'known_hosts', containerSmokeOk: 'LAGRANGE_CONTAINER_OK', modePlan: 'plan',
  modeValidate: 'validate', gitBin: 'git', sshBin: 'ssh',
  builderCleanupLabel: 'GCP bench host image builder',
  validatorCleanupLabel: 'GCP bench host image validator',
  remoteProbePrefix: 'python3 -c ', grantDockerPrefix: 'sudo -n gpasswd -a ',
  grantDockerSuffix: ' docker', dockerPullPrefix: 'docker pull ',
  dockerRunPrefix: 'docker run --rm ', dockerRunDefaultEntrypoint: '--entrypoint /bin/sh ',
  dockerRunDefaultCmd: ' -c \'echo LAGRANGE_CONTAINER_OK\'',
  imageDescription: 'Ubuntu 24.04 with Docker, Node.js v22.23.2, Git, build tools and Python 3 ' +
    'preinstalled for Lagrange GCP benchmark hosts; no credentials or Lagrange source baked.',
});
const GIT_REV_PARSE_HEAD = Object.freeze(['rev-parse', 'HEAD']);
const PATTERNS = Object.freeze({
  sshUser: /^[a-z_][a-z0-9_-]{0,31}$/u, positiveInt: /^[1-9][0-9]*$/u,
  gcpLabelValue: /^[a-z0-9_-]{1,63}$/u, aptCommand: /\bapt(?:-get)?\b/u,
  notFound: /(?:was )?not found|HTTPError 404/iu, whitespace: /\s+/u, trailingHyphens: /-+$/u,
});
const PRICING = Object.freeze({
  currency: 'USD', priceSource: 'gcp-compute-engine-published-on-demand-europe-north1-2026-11',
  priceTableDate: '2026-11-30', imageStorageUsdPerGbMonthEu: 0.065,
  estimatedCompressedImageSizeGb: 4, incidentalEgressGb: 0.5,
  incidentalEgressUsdPerGb: 0.02, incidentalOverheadAllowanceUsd: 0.05,
  computeUsdPerVmHour: Object.freeze({
    'e2-standard-2': 0.074, 'e2-standard-4': 0.148, 'e2-standard-8': 0.296,
    'e2-standard-16': 0.592, 'n2-standard-2': 0.107, 'n2-standard-4': 0.214, 'n2-standard-8': 0.428,
  }),
  diskUsdPerGbMonth: Object.freeze({'pd-ssd': 0.187, 'pd-standard': 0.044, 'pd-balanced': 0.11}),
});
const GCLOUD = Object.freeze({
  binary: 'gcloud', compute: 'compute', images: 'images', instances: 'instances', disks: 'disks',
  describe: 'describe', describeFromFamily: 'describe-from-family', create: 'create', stop: 'stop',
  delete: 'delete', serialOut: 'get-serial-port-output', projectFlag: '--project',
  zoneFlag: '--zone', machineTypeFlag: '--machine-type', imageEq: '--image=',
  imageProjectEq: '--image-project=', bootDiskSizeEq: '--boot-disk-size=',
  bootDiskTypeEq: '--boot-disk-type=', sourceDiskFlag: '--source-disk',
  sourceDiskZoneFlag: '--source-disk-zone', familyFlag: '--family',
  storageLocationFlag: '--storage-location', labelsEq: '--labels=', metadataEq: '--metadata=',
  metadataFromFileEq: '--metadata-from-file=', descriptionEq: '--description=',
  deleteDisks: '--delete-disks=all', serialPort1: '--port=1', quiet: '--quiet',
  formatJson: '--format=json', sourceImageFormat: '--format=json(name,id,family,status)',
  imageFormat: '--format=json(name,id,family,status,labels)',
  instanceFormat: '--format=json(name,labels)', diskFormat: '--format=json(name)',
});
const SSH_FLAGS = Object.freeze({
  opt: '-o', key: '-i', knownHostsPrefix: 'UserKnownHostsFile=',
  staticOptions: Object.freeze([
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '-o', 'ControlPersist=no', '-o', 'StrictHostKeyChecking=accept-new',
  ]),
});
const META = Object.freeze({
  sourceImage: 'source-image', sourceImageId: 'source-image-id', recipeSha256: 'recipe-sha256',
  recipeCommit: 'recipe-commit', startupScript: 'startup-script', sshKeys: 'ssh-keys',
});
const LABEL = Object.freeze({
  purpose: 'purpose', os: 'os', node: 'node', definition: 'definition',
  recipeCommit: 'recipe_commit',
});
const ERRORS = Object.freeze({
  planAndValidateConflict: '--plan/--dry-run cannot be combined with --validate',
  projectRequired: '--project is required',
  containerCommandRequiresImage: '--container-command requires --container-image',
  gitCommitMissing: 'Could not resolve recipe commit from git rev-parse HEAD',
  preparedStartupHasApt: 'Prepared-image validation startup script must not invoke apt or apt-get',
  dockerNotActive: 'Validator host docker service is not active',
  toolsMissing: 'Validator host is missing one or more required tools',
  identityMissing: 'Validator host missing non-empty machine-id or boot_id',
  sshKeysMissing: 'Validator host missing generated SSH host public keys',
  d19Violation: 'Validator host violated Docker socket/group D19 security hygiene',
});
const BOOLEAN_FLAGS = Object.freeze({
  '--help': 'help', '--plan': 'plan', '--dry-run': 'plan', '--validate': 'validate',
});
const VALUE_FLAGS = Object.freeze({
  '--project': 'project', '--zone': 'zone', '--storage-location': 'storageLocation',
  '--machine-type': 'machineType', '--validator-machine-type': 'validatorMachineType',
  '--boot-disk-size-gb': 'bootDiskSizeGbRaw', '--boot-disk-type': 'bootDiskType',
  '--max-run-duration-seconds': 'maxRunDurationSecondsRaw',
  '--validator-max-run-duration-seconds': 'validatorMaxRunDurationSecondsRaw',
  '--image-name': 'imageName', '--source-image': 'sourceImage',
  '--source-image-family': 'sourceImageFamily', '--source-image-project': 'sourceImageProject',
  '--recipe-commit': 'recipeCommit', '--image': 'image', '--ssh-user': 'sshUser',
  '--ssh-public-key-file': 'sshPublicKeyFile', '--ssh-key': 'sshKey',
  '--container-image': 'containerImage', '--container-command': 'containerCommand',
});
const REQUIRED_VALIDATE_FIELDS = Object.freeze([
  ['image', '--image'], ['sshUser', '--ssh-user'],
  ['sshPublicKeyFile', '--ssh-public-key-file'], ['sshKey', '--ssh-key'],
]);
const BUILD_OPTION_DEFAULTS = Object.freeze({
  zone: DEFAULT_ZONE, storageLocation: DEFAULT_STORAGE_LOCATION,
  machineType: DEFAULT_MACHINE_TYPE, bootDiskSizeGb: DEFAULT_BOOT_DISK_SIZE_GB,
  bootDiskType: DEFAULT_BOOT_DISK_TYPE, sourceImage: null,
  sourceImageFamily: DEFAULT_SOURCE_IMAGE_FAMILY, sourceImageProject: DEFAULT_SOURCE_IMAGE_PROJECT,
});
const PLAN_DEFAULTS = Object.freeze({
  ...BUILD_OPTION_DEFAULTS, validatorMachineType: DEFAULT_VALIDATOR_MACHINE_TYPE,
  validatorMaxRunDurationSeconds: DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS,
});
const RAW_ARG_DEFAULTS = Object.freeze({
  ...PLAN_DEFAULTS, help: false, plan: false, validate: false, project: null, machineType: null,
  bootDiskSizeGbRaw: null, maxRunDurationSecondsRaw: null, validatorMaxRunDurationSecondsRaw: null,
  imageName: null, recipeCommit: null, image: null, sshUser: null, sshPublicKeyFile: null,
  sshKey: null, containerImage: null, containerCommand: null,
});
const VALIDATE_OPTION_DEFAULTS = Object.freeze({
  zone: DEFAULT_ZONE, machineType: DEFAULT_VALIDATOR_MACHINE_TYPE,
  bootDiskSizeGb: DEFAULT_BOOT_DISK_SIZE_GB, bootDiskType: DEFAULT_BOOT_DISK_TYPE,
  containerImage: null, containerCommand: null,
});
const USAGE_TEXT = [
  'Usage: node scripts/build-gcp-bench-host-image.js [--plan|--dry-run] --project <p> [opts]',
  '       node scripts/build-gcp-bench-host-image.js --validate --project <p> ' +
    '--image <name> --ssh-user <u> --ssh-public-key-file <pub> --ssh-key <priv>',
  `Defaults: zone=${DEFAULT_ZONE} storage=${DEFAULT_STORAGE_LOCATION} ` +
    `machine=${DEFAULT_MACHINE_TYPE} (validate:${DEFAULT_VALIDATOR_MACHINE_TYPE}) ` +
    `disk=${DEFAULT_BOOT_DISK_SIZE_GB}GB ${DEFAULT_BOOT_DISK_TYPE} ` +
    `maxRun=${DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS}s ` +
    `(validate:${DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS}s)`,
].join(C.nl);

// Keep the relative './' literal so push-gate-unused-files.js resolves reachability.
const STARTUP_SCRIPT_URL = new URL('./gcp-bench-host-image-startup.sh', import.meta.url);
const STARTUP_SCRIPT_PATH = fileURLToPath(STARTUP_SCRIPT_URL);
const PREPARED_VALIDATION_STARTUP_SCRIPT = [
  '#!/usr/bin/env bash', 'set -euo pipefail',
  'systemctl is-active --quiet docker || systemctl start docker', '',
].join(C.nl);
const REMOTE_VALIDATION_PROBE_PYTHON = [
  'import glob, json, os, re, stat, subprocess, sys',
  'run = lambda c: subprocess.check_output(c, text=True, stderr=subprocess.STDOUT).strip()',
  'if subprocess.run(["systemctl", "is-active", "--quiet", "docker"]).returncode != 0: sys.exit(2)',
  'j = subprocess.run(["sudo", "-n", "journalctl", "-b", "-u", "google-startup-scripts.service", "--no-pager"], text=True, capture_output=True)',
  'if j.returncode != 0: raise SystemExit(f"journalctl failed: {j.stderr}")',
  'apt_re = re.compile(r"\\bapt(?:-get)?\\b")',
  'apt_hits = sum(1 for ln in j.stdout.splitlines() if "startup-script:" in ln and apt_re.search(ln))',
  'print(json.dumps({"dockerActive": True, ' +
    '"imageManifest": json.load(open("/etc/lagrange-bench-host-image.json", encoding="utf-8")), ' +
    '"tools": {"docker": run(["docker", "--version"]), "git": run(["git", "--version"]), ' +
    '"node": run(["/usr/local/bin/node", "--version"]), "npm": run(["/usr/local/bin/npm", "--version"]), ' +
    '"curl": run(["curl", "--version"]).splitlines()[0]}, ' +
    '"machineId": open("/etc/machine-id", encoding="utf-8").read().strip(), ' +
    '"bootId": open("/proc/sys/kernel/random/boot_id", encoding="utf-8").read().strip(), ' +
    '"sshHostPublicKeys": sorted(glob.glob("/etc/ssh/ssh_host_*_key.pub")), ' +
    '"dockerSocketWorldWritable": bool(os.stat("/var/run/docker.sock").st_mode & stat.S_IWOTH), ' +
    '"dockerGroupPreGranted": "docker" in run(["id", "-Gn"]).split(), ' +
    '"aptInvocationsObserved": apt_hits}))',
].join(C.nl);

const roundScaled = (value, scale) => Math.round(value * scale) / scale;
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const delay = (durationMs) => new Promise((resolve) => setTimeout(resolve, durationMs));
const execCmd = (bin, timeout) => (args, opts = {}) =>
  execFileSync(bin, args, {encoding: C.encoding, timeout, ...opts});
const runGcloud = execCmd(GCLOUD.binary, C.commandTimeoutMs);
const runSshCommand = execCmd(C.sshBin, C.sshCommandTimeoutMs);
const recipeSha256 = (script) => createHash(C.hashAlg).update(script).digest(C.hashEnc);
const definitionHash = (script) => recipeSha256(script).slice(0, C.hashLen);
const shellQuote = (v) =>
  `${C.singleQuote}${String(v).split(C.singleQuote).join(C.escapedSingleQuote)}${C.singleQuote}`;

function optionValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith(C.optionPrefix)) throw new Error(`${flag} requires a value`);
  return value;
}

function parsePositiveIntOption(raw, flag) {
  if (typeof raw !== 'string' || !PATTERNS.positiveInt.test(raw)) {
    throw new Error(`${flag} must be a positive whole integer, got ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

function assertRequiredValidateFlags(raw) {
  for (const [field, flag] of REQUIRED_VALIDATE_FIELDS) {
    if (!raw[field]) throw new Error(`${flag} is required with --validate`);
  }
}

function validateParsedCombinations(raw) {
  if (raw.plan && raw.validate) throw new Error(ERRORS.planAndValidateConflict);
  if (!raw.project) throw new Error(ERRORS.projectRequired);
  if (raw.containerCommand && !raw.containerImage) {
    throw new Error(ERRORS.containerCommandRequiresImage);
  }
  if (raw.validate) assertRequiredValidateFlags(raw);
}

function resolveParsedBounds(raw) {
  const defaultDuration = raw.validate ?
    DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS : DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS;
  const maxRunDurationSeconds = raw.maxRunDurationSecondsRaw === null ? defaultDuration :
    parseGcpVmMaxRunDurationSeconds(raw.maxRunDurationSecondsRaw, C.lifetimeLabel);
  const valRaw = raw.validatorMaxRunDurationSecondsRaw;
  const validatorMaxRunDurationSeconds = valRaw === null ?
    DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS :
    parseGcpVmMaxRunDurationSeconds(valRaw, C.validatorLifetimeLabel);
  const bootDiskSizeGb = raw.bootDiskSizeGbRaw === null ?
    DEFAULT_BOOT_DISK_SIZE_GB : parsePositiveIntOption(raw.bootDiskSizeGbRaw, C.bootDiskSizeFlag);
  return {maxRunDurationSeconds, validatorMaxRunDurationSeconds, bootDiskSizeGb};
}

function finalizeParsedArgs(raw) {
  if (raw.help) return {...raw, maxRunDurationSeconds: DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS};
  validateParsedCombinations(raw);
  const bounds = resolveParsedBounds(raw);
  const defaultMachine = raw.validate ? DEFAULT_VALIDATOR_MACHINE_TYPE : DEFAULT_MACHINE_TYPE;
  const {bootDiskSizeGbRaw: _b, maxRunDurationSecondsRaw: _m,
    validatorMaxRunDurationSecondsRaw: _v, ...rest} = raw;
  return {...rest, ...bounds, machineType: raw.machineType || defaultMachine};
}

function parseArgs(argv = []) {
  const raw = {...RAW_ARG_DEFAULTS};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (Object.hasOwn(BOOLEAN_FLAGS, flag)) raw[BOOLEAN_FLAGS[flag]] = true;
    else if (Object.hasOwn(VALUE_FLAGS, flag)) {
      raw[VALUE_FLAGS[flag]] = optionValue(argv, index, flag);
      index += 1;
    } else throw new Error(`Unknown argument: ${flag}`);
  }
  return finalizeParsedArgs(raw);
}

const defaultImageName = (script, now = new Date()) =>
  `${IMAGE_NAME_PREFIX}-${now.toISOString().slice(0, C.isoDateEnd).replaceAll(C.hyphen, '')}` +
  `-${definitionHash(script)}`;

function resolveGitHeadCommit() {
  const out = execFileSync(C.gitBin, GIT_REV_PARSE_HEAD, {
    encoding: C.encoding, timeout: C.gitTimeoutMs,
  }).trim();
  if (!out) throw new Error(ERRORS.gitCommitMissing);
  return out;
}

function resolveRecipeInfo(args, hooks = {}) {
  const startupScript = hooks.startupScript ?? fs.readFileSync(STARTUP_SCRIPT_PATH, C.encoding);
  const fullSha = recipeSha256(startupScript);
  const commitFn = hooks.resolveRecipeCommit || resolveGitHeadCommit;
  const commit = (args.recipeCommit || commitFn()).trim();
  const shortCommit = commit.slice(0, C.shortCommitLen).toLowerCase();
  if (!PATTERNS.gcpLabelValue.test(shortCommit)) throw new Error(`Invalid recipe commit label value: ${shortCommit}`);
  return {
    startupScript, sha256: fullSha,
    definitionHash: fullSha.slice(0, C.hashLen), commit, shortCommit,
  };
}

function assertCloudProvisionAuthorized(project, env = process.env) {
  const decision = authorizeAction({
    action: ACTION.PROVISION_CLOUD_HOSTS,
    signal: {action: ACTION.PROVISION_CLOUD_HOSTS, project: env[C.cloudAuthEnv]},
    context: {project},
  });
  if (!isAuthorized(decision)) {
    throw new Error(`${C.refusedPrefix}${project} is ${decision.outcome}: ${decision.because}`);
  }
}

function requireRate(table, key, kind) {
  if (!Object.hasOwn(table, key)) throw new Error(`No published europe-north1 rate configured for ${kind} ${key}`);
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

function buildCostEstimate(cfg) {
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
  const incidentalSubtotalUsd = roundScaled(
    PRICING.incidentalEgressGb * PRICING.incidentalEgressUsdPerGb +
      PRICING.incidentalOverheadAllowanceUsd, C.usdScale,
  );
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
      subtotalUsd: incidentalSubtotalUsd,
    },
    oneTimeBuildAndValidateUpperBoundUsd: roundScaled(
      temporaryBuilderVmAndBootDisk.subtotalUsd + temporaryValidationVmAndBootDisk.subtotalUsd +
        incidentalSubtotalUsd, C.usdScale,
    ),
    retainedMonthlyStorageUsd: retainedMonthlyUsd,
  };
}

function pickDefined(source, defaults) {
  const merged = {...defaults};
  for (const key of Object.keys(defaults)) {
    if (source[key] !== undefined && source[key] !== null) merged[key] = source[key];
  }
  return merged;
}

function buildBenchHostImagePlan(args, hooks = {}) {
  const recipe = resolveRecipeInfo(args, hooks);
  const merged = pickDefined(args, PLAN_DEFAULTS);
  const imageName = args.imageName || defaultImageName(recipe.startupScript, hooks.nowDate);
  const cfg = {
    ...merged, project: args.project, imageName, builderMaxRunSeconds: args.maxRunDurationSeconds,
    validatorMaxRunSeconds: merged.validatorMaxRunDurationSeconds,
  };
  return {
    mode: C.modePlan, project: cfg.project, imageName, imageFamily: IMAGE_FAMILY,
    recipeSha256: recipe.sha256, recipeDefinitionHash: recipe.definitionHash,
    recipeCommit: recipe.commit, sourceImage: cfg.sourceImage,
    sourceImageFamily: cfg.sourceImageFamily, sourceImageProject: cfg.sourceImageProject,
    zone: cfg.zone, storageLocation: cfg.storageLocation, machineType: cfg.machineType,
    validatorMachineType: cfg.validatorMachineType, bootDiskSizeGb: cfg.bootDiskSizeGb,
    bootDiskType: cfg.bootDiskType,
    builderLifetimeArgs: [...gcpVmLifetimeGcloudArgs(cfg.builderMaxRunSeconds, C.lifetimeLabel)],
    validatorLifetimeArgs: [
      ...gcpVmLifetimeGcloudArgs(cfg.validatorMaxRunSeconds, C.validatorLifetimeLabel),
    ],
    costEstimate: buildCostEstimate(cfg),
  };
}

function describeResource({kind, name, project, zone, formatFlag}, runCommand) {
  const args = [GCLOUD.compute, kind, GCLOUD.describe, name, GCLOUD.projectFlag, project];
  if (zone) args.push(GCLOUD.zoneFlag, zone);
  args.push(formatFlag);
  try {
    return JSON.parse(runCommand(args));
  } catch (error) {
    if (PATTERNS.notFound.test(`${error?.message || ''}\n${error?.stderr || ''}`)) return null;
    throw error;
  }
}

function removeOwnedInstanceAndVerifyAbsent(target, runCommand) {
  const {project, zone, instanceName, expectedPurpose} = target;
  const instDesc = {
    kind: GCLOUD.instances, name: instanceName, project, zone, formatFlag: GCLOUD.instanceFormat,
  };
  const existing = describeResource(instDesc, runCommand);
  if (existing) {
    if (existing?.labels?.[LABEL.purpose] !== expectedPurpose) {
      throw new Error(
        `Refusing to delete existing instance ${instanceName}: ` +
        `missing ${LABEL.purpose}=${expectedPurpose} label`,
      );
    }
    runCommand([
      GCLOUD.compute, GCLOUD.instances, GCLOUD.delete, instanceName,
      GCLOUD.projectFlag, project, GCLOUD.zoneFlag, zone, GCLOUD.deleteDisks, GCLOUD.quiet,
    ]);
  }
  if (describeResource(instDesc, runCommand)) {
    throw new Error(`Instance ${instanceName} is still present after cleanup`);
  }
  const diskDesc = {
    kind: GCLOUD.disks, name: instanceName, project, zone, formatFlag: GCLOUD.diskFormat,
  };
  if (describeResource(diskDesc, runCommand)) {
    throw new Error(`Boot disk ${instanceName} is still present after cleanup`);
  }
  return Boolean(existing);
}

function resolveSourceImage(options, runCommand) {
  const subcommand = options.sourceImage ? GCLOUD.describe : GCLOUD.describeFromFamily;
  const target = options.sourceImage || options.sourceImageFamily;
  const parsed = JSON.parse(runCommand([
    GCLOUD.compute, GCLOUD.images, subcommand, target,
    GCLOUD.projectFlag, options.sourceImageProject, GCLOUD.sourceImageFormat,
  ]));
  if (parsed?.status !== C.readyStatus || !parsed?.name || !parsed?.id) {
    throw new Error(`Source image ${target} in ${options.sourceImageProject} is not READY or missing name/id`);
  }
  return {
    name: parsed.name, id: String(parsed.id),
    family: parsed.family || options.sourceImageFamily, status: parsed.status,
  };
}

function assertReusableImage(image, imageName, expectedHash) {
  const ok = image.family === IMAGE_FAMILY && image.status === C.readyStatus &&
    image.labels?.[LABEL.purpose] === IMAGE_PURPOSE &&
    image.labels?.[LABEL.definition] === expectedHash && Boolean(image.id);
  if (!ok) {
    throw new Error(
      `Image ${imageName} exists but does not match family ${IMAGE_FAMILY}, ` +
      `status ${C.readyStatus}, purpose ${IMAGE_PURPOSE}, and definition ${expectedHash}`,
    );
  }
}

const buildRuntimeHooks = (hooks) => ({
  runCommand: hooks.runCommand || runGcloud, runSsh: hooks.runSsh || runSshCommand,
  sleep: hooks.sleep || delay, now: hooks.now || Date.now,
  pollIntervalMs: hooks.pollIntervalMs ?? C.pollIntervalMs,
  buildTimeoutMs: hooks.buildTimeoutMs ?? C.buildTimeoutMs,
  validationPollIntervalMs: hooks.validationPollIntervalMs ?? C.validationPollIntervalMs,
  validationTimeoutMs: hooks.validationTimeoutMs ?? C.validationTimeoutMs,
});

async function pollUntil({timeoutMs, intervalMs, runtime, check, timeoutMessage}) {
  const deadline = runtime.now() + timeoutMs;
  let lastError = null;
  while (runtime.now() < deadline) {
    try {
      const value = check();
      if (value !== undefined) return value;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    await runtime.sleep(intervalMs);
  }
  throw new Error(`${timeoutMessage}${lastError ? `: ${lastError.message}` : ''}`);
}

const buildVmCreateArgs = (spec) => [
  GCLOUD.compute, GCLOUD.instances, GCLOUD.create, spec.instanceName,
  GCLOUD.projectFlag, spec.project, GCLOUD.zoneFlag, spec.zone,
  GCLOUD.machineTypeFlag, spec.machineType, `${GCLOUD.imageEq}${spec.imageName}`,
  `${GCLOUD.imageProjectEq}${spec.imageProject}`,
  `${GCLOUD.bootDiskSizeEq}${spec.bootDiskSizeGb}${C.gbSuffix}`,
  `${GCLOUD.bootDiskTypeEq}${spec.bootDiskType}`, ...spec.lifetimeArgs,
  `${GCLOUD.labelsEq}${LABEL.purpose}=${spec.purpose}`, `${GCLOUD.metadataEq}${spec.metadata}`,
  `${GCLOUD.metadataFromFileEq}${META.startupScript}=${spec.startupScriptPath}`, GCLOUD.quiet,
];

function requireReadyImage(project, name, runCommand, errMsg) {
  const img = describeResource(
    {kind: GCLOUD.images, name, project, formatFlag: GCLOUD.formatJson}, runCommand,
  );
  if (!img || img.name !== name || img.status !== C.readyStatus || !img.id) {
    throw new Error(errMsg);
  }
  return img;
}

function stopBuilderAndCreateImage(options, recipe, runCommand) {
  runCommand([
    GCLOUD.compute, GCLOUD.instances, GCLOUD.stop, options.builderName,
    GCLOUD.projectFlag, options.project, GCLOUD.zoneFlag, options.zone, GCLOUD.quiet,
  ]);
  const labels = [
    `${LABEL.purpose}=${IMAGE_PURPOSE}`, `${LABEL.os}=${C.imageOsLabel}`,
    `${LABEL.node}=${C.imageNodeLabel}`, `${LABEL.definition}=${recipe.definitionHash}`,
    `${LABEL.recipeCommit}=${recipe.shortCommit}`,
  ].join(C.comma);
  runCommand([
    GCLOUD.compute, GCLOUD.images, GCLOUD.create, options.imageName,
    GCLOUD.projectFlag, options.project, GCLOUD.sourceDiskFlag, options.builderName,
    GCLOUD.sourceDiskZoneFlag, options.zone, GCLOUD.familyFlag, IMAGE_FAMILY,
    GCLOUD.storageLocationFlag, options.storageLocation, `${GCLOUD.labelsEq}${labels}`,
    `${GCLOUD.descriptionEq}${C.imageDescription}`, GCLOUD.quiet,
  ]);
  return requireReadyImage(
    options.project, options.imageName, runCommand,
    `Created image ${options.imageName} could not be verified as READY with an id`,
  );
}

async function runWithCleanup(label, cleanupAction, body) {
  let result = null;
  let primaryError = null;
  try {
    result = await body();
  } catch (error) {
    primaryError = error;
  }
  let cleanupError = null;
  try {
    cleanupAction();
  } catch (error) {
    cleanupError = error;
  }
  if (primaryError) {
    if (cleanupError) process.stderr.write(`${label} cleanup failed: ${cleanupError.message}\n`);
    throw primaryError;
  }
  if (cleanupError) throw cleanupError;
  return result;
}

const formatBuildResult = (img, options, recipe, src, reused) => ({
  imageName: img.name || options.imageName, imageId: String(img.id), imageFamily: IMAGE_FAMILY,
  storageLocation: options.storageLocation, recipeSha256: recipe.sha256,
  recipeCommit: recipe.commit, sourceImage: src.name, sourceImageId: src.id,
  builderCleaned: true, reused,
});

async function runBuilderLifecycle(options, resolvedSource, recipe, lifetimeArgs, runtime) {
  const metadata = [
    `${META.sourceImage}=${resolvedSource.name}`, `${META.sourceImageId}=${resolvedSource.id}`,
    `${META.recipeSha256}=${recipe.sha256}`, `${META.recipeCommit}=${recipe.commit}`,
  ].join(C.comma);
  runtime.runCommand(buildVmCreateArgs({
    ...options, instanceName: options.builderName, imageName: resolvedSource.name,
    imageProject: options.sourceImageProject, lifetimeArgs, purpose: BUILDER_PURPOSE,
    metadata, startupScriptPath: STARTUP_SCRIPT_PATH,
  }));
  await pollUntil({
    timeoutMs: runtime.buildTimeoutMs, intervalMs: runtime.pollIntervalMs, runtime,
    timeoutMessage: `Builder ${options.builderName} did not report ${READY_MARKER} within ${runtime.buildTimeoutMs}ms`,
    check: () => runtime.runCommand([
      GCLOUD.compute, GCLOUD.instances, GCLOUD.serialOut, options.builderName,
      GCLOUD.projectFlag, options.project, GCLOUD.zoneFlag, options.zone, GCLOUD.serialPort1,
    ]).includes(READY_MARKER) ? true : undefined,
  });
  return stopBuilderAndCreateImage(options, recipe, runtime.runCommand);
}

async function buildBenchHostImage(args, hooks = {}) {
  if (!args?.project) throw new Error(ERRORS.projectRequired);
  const builderLifetimeArgs = gcpVmLifetimeGcloudArgs(args.maxRunDurationSeconds, C.lifetimeLabel);
  assertCloudProvisionAuthorized(args.project, hooks.env || process.env);
  const recipe = resolveRecipeInfo(args, hooks);
  const runtime = buildRuntimeHooks(hooks);
  const imageName = args.imageName || defaultImageName(recipe.startupScript, hooks.nowDate);
  const options = {
    ...pickDefined(args, BUILD_OPTION_DEFAULTS),
    project: args.project, imageName, builderName: `${imageName}${C.builderSuffix}`,
  };
  const cleanup = {
    project: options.project, zone: options.zone,
    instanceName: options.builderName, expectedPurpose: BUILDER_PURPOSE,
  };
  const resolvedSource = resolveSourceImage(options, runtime.runCommand);
  const existing = describeResource({
    kind: GCLOUD.images, name: imageName, project: options.project, formatFlag: GCLOUD.imageFormat,
  }, runtime.runCommand);
  if (existing) {
    assertReusableImage(existing, imageName, recipe.definitionHash);
    removeOwnedInstanceAndVerifyAbsent(cleanup, runtime.runCommand);
    return formatBuildResult(existing, options, recipe, resolvedSource, true);
  }
  removeOwnedInstanceAndVerifyAbsent(cleanup, runtime.runCommand);
  const createdImage = await runWithCleanup(
    C.builderCleanupLabel,
    () => removeOwnedInstanceAndVerifyAbsent(cleanup, runtime.runCommand),
    () => runBuilderLifecycle(options, resolvedSource, recipe, builderLifetimeArgs, runtime),
  );
  return formatBuildResult(createdImage, options, recipe, resolvedSource, false);
}

function readRequiredSshKeys(pubPath, privPath) {
  if (!pubPath || !fs.existsSync(pubPath)) throw new Error(`SSH public key file does not exist: ${pubPath}`);
  const pubKey = fs.readFileSync(pubPath, C.encoding).trim();
  if (!pubKey || pubKey.includes(C.nl)) throw new Error(`SSH public key file must contain one non-empty line: ${pubPath}`);
  if (!privPath || !fs.existsSync(privPath)) throw new Error(`SSH private key file does not exist: ${privPath}`);
  fs.accessSync(privPath, fs.constants.R_OK);
  return pubKey;
}

const buildSshArgs = ({sshUser, sshKey, hostIp, knownHostsPath, remoteCommand}) => [
  ...SSH_FLAGS.staticOptions, SSH_FLAGS.opt, `${SSH_FLAGS.knownHostsPrefix}${knownHostsPath}`,
  SSH_FLAGS.key, sshKey, `${sshUser}@${hostIp}`, remoteCommand,
];

function assertProbeToolsAndDocker(probe) {
  if (probe?.dockerActive !== true) throw new Error(ERRORS.dockerNotActive);
  const tools = probe.tools || {};
  const required = [tools.docker, tools.git, tools.node, tools.npm, tools.curl];
  if (required.some((value) => !isNonEmptyString(value))) throw new Error(ERRORS.toolsMissing);
  if (tools.node !== NODE_VERSION) throw new Error(`Validator host Node.js mismatch: expected ${NODE_VERSION}, got ${tools.node}`);
}

function assertProbeIdentityAndHygiene(probe) {
  if (probe.imageManifest?.schema !== C.imageManifestSchema) {
    throw new Error(`Validator host /etc/lagrange-bench-host-image.json missing schema ${C.imageManifestSchema}`);
  }
  const hasIds = isNonEmptyString(probe.machineId) && isNonEmptyString(probe.bootId);
  if (!hasIds) throw new Error(ERRORS.identityMissing);
  const hasKeys = Array.isArray(probe.sshHostPublicKeys) && probe.sshHostPublicKeys.length > 0;
  if (!hasKeys) throw new Error(ERRORS.sshKeysMissing);
  const d19Ok = probe.dockerSocketWorldWritable === false && probe.dockerGroupPreGranted === false;
  if (!d19Ok) throw new Error(ERRORS.d19Violation);
  if (probe.aptInvocationsObserved !== 0) {
    throw new Error(`Validator host observed ${probe.aptInvocationsObserved} apt invocation(s) during boot`);
  }
}

function runOptionalContainerCheck(spec, runSsh) {
  if (!spec.containerImage) return null;
  const grantCmd = `${C.grantDockerPrefix}${shellQuote(spec.sshUser)}${C.grantDockerSuffix}`;
  runSsh(buildSshArgs({...spec, remoteCommand: grantCmd}));
  const quotedImage = shellQuote(spec.containerImage);
  const runSegment = spec.containerCommand ?
    `${C.dockerRunPrefix}${quotedImage}${C.space}` +
      spec.containerCommand.trim().split(PATTERNS.whitespace).map(shellQuote).join(C.space) :
    `${C.dockerRunPrefix}${C.dockerRunDefaultEntrypoint}${quotedImage}${C.dockerRunDefaultCmd}`;
  const containerCmd = `${C.dockerPullPrefix}${quotedImage} && ${runSegment}`;
  const output = runSsh(buildSshArgs({...spec, remoteCommand: containerCmd})).trim();
  return {image: spec.containerImage, command: spec.containerCommand || C.containerSmokeOk, output};
}

async function runValidatorSession(ctx, runtime) {
  const {options, imageDesc, sshPublicKey, validatorLifetimeArgs, startupPath, knownHostsPath} =
    ctx;
  const createStartedAtMs = runtime.now();
  runtime.runCommand(buildVmCreateArgs({
    ...options, instanceName: options.validatorName, imageName: imageDesc.name,
    imageProject: options.project, lifetimeArgs: validatorLifetimeArgs, purpose: VALIDATOR_PURPOSE,
    metadata: `${META.sshKeys}=${options.sshUser}:${sshPublicKey}`, startupScriptPath: startupPath,
  }));
  const createdVm = describeResource({
    kind: GCLOUD.instances, name: options.validatorName,
    project: options.project, zone: options.zone, formatFlag: GCLOUD.formatJson,
  }, runtime.runCommand);
  const hostIp = createdVm?.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP?.trim();
  if (!hostIp) throw new Error(`Validator VM ${options.validatorName} has no external IP address`);
  const remoteCommand = `${C.remoteProbePrefix}${shellQuote(REMOTE_VALIDATION_PROBE_PYTHON)}`;
  const sshCtx = {sshUser: options.sshUser, sshKey: options.sshKey, hostIp, knownHostsPath};
  const probe = await pollUntil({
    timeoutMs: runtime.validationTimeoutMs, intervalMs: runtime.validationPollIntervalMs, runtime,
    timeoutMessage: `Validator VM ${hostIp} did not pass SSH readiness probe within ${runtime.validationTimeoutMs}ms`,
    check: () => JSON.parse(runtime.runSsh(buildSshArgs({...sshCtx, remoteCommand}))),
  });
  const elapsedSec = roundScaled(
    (runtime.now() - createStartedAtMs) / C.msPerSecond, C.secondsScale,
  );
  assertProbeToolsAndDocker(probe);
  assertProbeIdentityAndHygiene(probe);
  const containerCheck = runOptionalContainerCheck({
    ...sshCtx, containerImage: options.containerImage, containerCommand: options.containerCommand,
  }, runtime.runSsh);
  return {probe, elapsedSec, containerCheck};
}

function validateValidationInputs(args) {
  if (!args?.project) throw new Error(ERRORS.projectRequired);
  assertRequiredValidateFlags(args);
  if (!PATTERNS.sshUser.test(args.sshUser)) throw new Error(`Invalid --ssh-user: ${args.sshUser}`);
  return {
    validatorLifetimeArgs: gcpVmLifetimeGcloudArgs(args.maxRunDurationSeconds, C.lifetimeLabel),
    sshPublicKey: readRequiredSshKeys(args.sshPublicKeyFile, args.sshKey),
  };
}

async function validateBenchHostImage(args, hooks = {}) {
  const {validatorLifetimeArgs, sshPublicKey} = validateValidationInputs(args);
  assertCloudProvisionAuthorized(args.project, hooks.env || process.env);
  if (PATTERNS.aptCommand.test(PREPARED_VALIDATION_STARTUP_SCRIPT)) {
    throw new Error(ERRORS.preparedStartupHasApt);
  }
  const runtime = buildRuntimeHooks(hooks);
  const imageDesc = requireReadyImage(
    args.project, args.image, runtime.runCommand,
    `Image ${args.image} in ${args.project} is not READY or does not exist`,
  );
  const suffix = hooks.validatorSuffix || randomBytes(C.validatorRandomBytes).toString(C.hashEnc);
  const maxPrefix = C.maxGceNameLen - C.validatorMarker.length - suffix.length;
  const validatorName =
    `${imageDesc.name.slice(0, maxPrefix).replace(PATTERNS.trailingHyphens, '')}${C.validatorMarker}${suffix}`;
  const options = {
    ...pickDefined(args, VALIDATE_OPTION_DEFAULTS),
    project: args.project, sshUser: args.sshUser, sshKey: args.sshKey, validatorName,
  };
  const cleanupTarget = {
    project: options.project, zone: options.zone,
    instanceName: validatorName, expectedPurpose: VALIDATOR_PURPOSE,
  };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), C.tempDirPrefix));
  const startupPath = path.join(tempDir, C.preparedStartupFile);
  const knownHostsPath = path.join(tempDir, C.knownHostsFile);
  fs.writeFileSync(startupPath, PREPARED_VALIDATION_STARTUP_SCRIPT, C.encoding);
  const session = await runWithCleanup(
    C.validatorCleanupLabel,
    () => {
      fs.rmSync(tempDir, {recursive: true, force: true});
      removeOwnedInstanceAndVerifyAbsent(cleanupTarget, runtime.runCommand);
    },
    () => runValidatorSession({
      options, imageDesc, sshPublicKey, validatorLifetimeArgs, startupPath, knownHostsPath,
    }, runtime),
  );
  const {dockerActive: _d, ...probeFields} = session.probe;
  return {
    mode: C.modeValidate, imageName: imageDesc.name, imageId: String(imageDesc.id), validatorName,
    zone: options.zone, machineType: options.machineType, readyElapsedSeconds: session.elapsedSec,
    preparedStartupAptFree: true, ...probeFields, containerCheck: session.containerCheck,
    validatorCleaned: true,
  };
}

async function main(argv = process.argv.slice(C.cliArgOffset)) {
  const args = parseArgs(argv);
  if (args.help) return process.stdout.write(`${USAGE_TEXT}\n`);
  const result = args.plan ? buildBenchHostImagePlan(args) :
    await (args.validate ? validateBenchHostImage(args) : buildBenchHostImage(args));
  process.stdout.write(`${JSON.stringify(result, null, C.jsonIndent)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`GCP bench host image operation failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

export {
  BUILDER_PURPOSE, DEFAULT_BOOT_DISK_SIZE_GB, DEFAULT_BOOT_DISK_TYPE,
  DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS, DEFAULT_MACHINE_TYPE,
  DEFAULT_SOURCE_IMAGE_FAMILY, DEFAULT_SOURCE_IMAGE_PROJECT, DEFAULT_STORAGE_LOCATION,
  DEFAULT_VALIDATOR_MACHINE_TYPE, DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS,
  DEFAULT_ZONE, IMAGE_FAMILY, IMAGE_PURPOSE, NODE_VERSION,
  PREPARED_VALIDATION_STARTUP_SCRIPT, READY_MARKER, STARTUP_SCRIPT_PATH, VALIDATOR_PURPOSE,
  buildBenchHostImage, buildBenchHostImagePlan, defaultImageName, definitionHash,
  parseArgs, recipeSha256, validateBenchHostImage,
};
