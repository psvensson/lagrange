// Constants, pricing table, flag schemas, and remote probe definitions for
// scripts/build-gcp-bench-host-image.js.
import {fileURLToPath} from 'node:url';

export const IMAGE_FAMILY = 'lagrange-bench-host-ubuntu2404';
export const IMAGE_NAME_PREFIX = 'lagrange-bench-host-u2404';
export const IMAGE_PURPOSE = 'lagrange-bench-host';
export const BUILDER_PURPOSE = 'lagrange-bench-host-builder';
export const VALIDATOR_PURPOSE = 'lagrange-bench-host-validator';
export const READY_MARKER = 'LAGRANGE_GCP_BENCH_HOST_IMAGE_READY';
export const NODE_VERSION = 'v22.23.2';
export const DEFAULT_SOURCE_IMAGE_FAMILY = 'ubuntu-2404-lts-amd64';
export const DEFAULT_SOURCE_IMAGE_PROJECT = 'ubuntu-os-cloud';
export const DEFAULT_ZONE = 'europe-north1-a';
export const DEFAULT_STORAGE_LOCATION = 'eu';
export const DEFAULT_MACHINE_TYPE = 'e2-standard-2';
export const DEFAULT_VALIDATOR_MACHINE_TYPE = 'e2-standard-4';
export const DEFAULT_BOOT_DISK_SIZE_GB = 20;
export const DEFAULT_BOOT_DISK_TYPE = 'pd-ssd';
export const DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS = 1800;
export const DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS = 900;

export const C = Object.freeze({
  imageOsLabel: 'ubuntu-2404', imageNodeLabel: '22-23-2',
  imageManifestSchema: 'lagrange-bench-host-image/v1', builderMarker: '-b-',
  validatorMarker: '-val-', cloudAuthEnv: 'LAGRANGE_AUTHORIZE_CLOUD_PROJECT',
  spendLedgerEnv: 'LAGRANGE_GCP_SPEND_LEDGER',
  spendApprovalEnv: 'LAGRANGE_GCP_SPEND_APPROVAL',
  spendPlanSchema: 'lagrange-gcp-bench-host-image-spend-plan/v1',
  spendCampaignPrefix: 'gcp-bench-host-image', spendOpBuild: 'build',
  spendOpValidate: 'validate', spendOutcomeCompleted: 'completed-cleaned',
  spendOutcomeFailedCleaned: 'failed-cleaned',
  spendOutcomeCleanupIncomplete: 'cleanup-incomplete',
  spendAdmittedReason: 'admitted',
  spendNotFoundReason: 'not_found',
  validatorHostLabel: 'Validator host',
  cloneALabel: 'clone A',
  cloneBLabel: 'clone B',
  refusedPrefix: 'build-gcp-bench-host-image: creating hosts in ',
  lifetimeLabel: '--max-run-duration-seconds',
  validatorLifetimeLabel: '--validator-max-run-duration-seconds',
  bootDiskSizeFlag: '--boot-disk-size-gb', pollIntervalMs: 10000, buildTimeoutMs: 1200000,
  validationPollIntervalMs: 5000, validationTimeoutMs: 300000, commandTimeoutMs: 180000,
  sshCommandTimeoutMs: 120000, gitTimeoutMs: 15000, hashAlg: 'sha256', hashEnc: 'hex',
  sha256Prefix: 'sha256:', hashLen: 8, shortCommitLen: 12, isoDateEnd: 10,
  runIdRandomBytes: 4, maxGceNameLen: 63, secondsPerHour: 3600, hoursPerMonth: 730,
  msPerSecond: 1000, usdScale: 10000, centsScale: 100, minUsdCent: 0.01,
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

export const GIT_REV_PARSE_HEAD = Object.freeze(['rev-parse', 'HEAD']);

export const PATTERNS = Object.freeze({
  sshUser: /^[a-z_][a-z0-9_-]{0,31}$/u, positiveInt: /^[1-9][0-9]*$/u,
  gceName: /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u, recipeCommit: /^[a-zA-Z0-9._-]{1,64}$/u,
  gcpLabelValue: /^[a-z0-9_-]{1,63}$/u, runId: /^[a-z0-9]{4,16}$/u,
  sha256Fingerprint: /^sha256:[a-f0-9]{64}$/u, aptCommand: /\bapt(?:-get)?\b/u,
  readyMarkerLine: /^LAGRANGE_GCP_BENCH_HOST_IMAGE_READY\r?$/mu,
  notFound: /(?:was )?not found|HTTPError 404/iu, whitespace: /\s+/u, trailingHyphens: /-+$/u,
});

export const PRICING = Object.freeze({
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

export const GCLOUD = Object.freeze({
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

export const SSH_FLAGS = Object.freeze({
  opt: '-o', key: '-i', knownHostsPrefix: 'UserKnownHostsFile=',
  staticOptions: Object.freeze([
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '-o', 'ControlPersist=no', '-o', 'StrictHostKeyChecking=accept-new',
  ]),
});

export const META = Object.freeze({
  sourceImage: 'source-image', sourceImageId: 'source-image-id', recipeSha256: 'recipe-sha256',
  recipeCommit: 'recipe-commit', startupScript: 'startup-script', sshKeys: 'ssh-keys',
  blockProjectSshKeys: 'block-project-ssh-keys=TRUE', enableOsLogin: 'enable-oslogin=FALSE',
});

export const LABEL = Object.freeze({
  purpose: 'purpose', runId: 'run_id', os: 'os', node: 'node', definition: 'definition',
  recipeCommit: 'recipe_commit', sourceImage: 'source_image', sourceImageId: 'source_image_id',
});

export const ERRORS = Object.freeze({
  planAndValidateConflict: '--plan/--dry-run cannot be combined with --validate',
  projectRequired: '--project is required',
  containerCommandRequiresImage: '--container-command requires --container-image',
  compareValidationRequiresValidate: '--compare-validation-json requires --validate',
  gitCommitMissing: 'Could not resolve recipe commit from git rev-parse HEAD',
  preparedStartupHasApt: 'Prepared-image validation startup script must not invoke apt or apt-get',
  dockerNotActive: 'Validator host docker service is not active',
  toolsMissing: 'Validator host is missing one or more required tools',
  identityMissing: 'Validator host missing non-empty machine-id or boot_id',
  sshKeysMissing: 'Validator host missing generated SSH host public keys',
  sshKeyFingerprintsMissing: 'Validator host missing valid SHA-256 SSH host public key fingerprints',
  d19Violation: 'Validator host violated Docker socket/group D19 security hygiene',
  spendLedgerRequired: '--spend-ledger (or LAGRANGE_GCP_SPEND_LEDGER) is required before creating any GCP VM',
  spendApprovalRequired: '--spend-approval (or LAGRANGE_GCP_SPEND_APPROVAL) is required before creating any GCP VM',
  spendExplicitApprovalRequired: 'Explicit operator spend approval (approved=true, approvedBy) is required',
  spendAutoRetryForbidden: 'Automatic billable retries are forbidden',
  spendApprovalExpired: 'Operator spend approval has expired or is missing a valid expiresAt timestamp',
});

export const BOOLEAN_FLAGS = Object.freeze({
  '--help': 'help', '--plan': 'plan', '--dry-run': 'plan', '--validate': 'validate',
});

export const VALUE_FLAGS = Object.freeze({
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
  '--spend-ledger': 'spendLedger', '--spend-approval': 'spendApproval',
  '--compare-validation-json': 'compareValidationJson',
});

export const REQUIRED_VALIDATE_FIELDS = Object.freeze([
  ['image', '--image'], ['sshUser', '--ssh-user'],
  ['sshPublicKeyFile', '--ssh-public-key-file'], ['sshKey', '--ssh-key'],
]);

export const BUILD_OPTION_DEFAULTS = Object.freeze({
  zone: DEFAULT_ZONE, storageLocation: DEFAULT_STORAGE_LOCATION,
  machineType: DEFAULT_MACHINE_TYPE, bootDiskSizeGb: DEFAULT_BOOT_DISK_SIZE_GB,
  bootDiskType: DEFAULT_BOOT_DISK_TYPE, sourceImage: null,
  sourceImageFamily: DEFAULT_SOURCE_IMAGE_FAMILY, sourceImageProject: DEFAULT_SOURCE_IMAGE_PROJECT,
});

export const PLAN_DEFAULTS = Object.freeze({
  ...BUILD_OPTION_DEFAULTS, validatorMachineType: DEFAULT_VALIDATOR_MACHINE_TYPE,
  validatorMaxRunDurationSeconds: DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS,
});

export const RAW_ARG_DEFAULTS = Object.freeze({
  ...PLAN_DEFAULTS, help: false, plan: false, validate: false, project: null, machineType: null,
  bootDiskSizeGbRaw: null, maxRunDurationSecondsRaw: null, validatorMaxRunDurationSecondsRaw: null,
  imageName: null, recipeCommit: null, image: null, sshUser: null, sshPublicKeyFile: null,
  sshKey: null, containerImage: null, containerCommand: null, spendLedger: null,
  spendApproval: null, compareValidationJson: null,
});

export const VALIDATE_OPTION_DEFAULTS = Object.freeze({
  zone: DEFAULT_ZONE, machineType: DEFAULT_VALIDATOR_MACHINE_TYPE,
  bootDiskSizeGb: DEFAULT_BOOT_DISK_SIZE_GB, bootDiskType: DEFAULT_BOOT_DISK_TYPE,
  containerImage: null, containerCommand: null,
});

export const USAGE_TEXT = [
  'Usage: node scripts/build-gcp-bench-host-image.js [--plan|--dry-run] --project <p> ' +
    '[--spend-ledger <ledger> --spend-approval <approval>] [opts]',
  '       node scripts/build-gcp-bench-host-image.js --validate --project <p> ' +
    '--image <name> --ssh-user <u> --ssh-public-key-file <pub> --ssh-key <priv> ' +
    '--spend-ledger <ledger> --spend-approval <approval> [--compare-validation-json <path>]',
  `Defaults: zone=${DEFAULT_ZONE} storage=${DEFAULT_STORAGE_LOCATION} ` +
    `machine=${DEFAULT_MACHINE_TYPE} (validate:${DEFAULT_VALIDATOR_MACHINE_TYPE}) ` +
    `disk=${DEFAULT_BOOT_DISK_SIZE_GB}GB ${DEFAULT_BOOT_DISK_TYPE} ` +
    `maxRun=${DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS}s ` +
    `(validate:${DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS}s)`,
].join(C.nl);

// Keep the relative './' literal so push-gate-unused-files.js resolves reachability.
const STARTUP_SCRIPT_URL = new URL('./gcp-bench-host-image-startup.sh', import.meta.url);
export const STARTUP_SCRIPT_PATH = fileURLToPath(STARTUP_SCRIPT_URL);

export const PREPARED_VALIDATION_STARTUP_SCRIPT = [
  '#!/usr/bin/env bash', 'set -euo pipefail',
  'systemctl is-active --quiet docker || systemctl start docker', '',
].join(C.nl);

export const REMOTE_VALIDATION_PROBE_PYTHON = [
  'import glob, hashlib, json, os, re, shutil, stat, subprocess, sys',
  'run = lambda c: subprocess.check_output(c, text=True, stderr=subprocess.STDOUT).strip()',
  'st = run(["systemctl", "show", "-p", "ActiveState", "--value", "google-startup-scripts.service"])',
  'if st == "activating": sys.exit(3)',
  'if subprocess.run(["systemctl", "is-active", "--quiet", "docker"]).returncode != 0: sys.exit(2)',
  'req = ["docker", "git", "node", "npm", "curl", "tar", "ip", "tc", "ping", "awk"]',
  'missing = [t for t in req if shutil.which(t) is None]',
  'j = subprocess.run(["sudo", "-n", "journalctl", "-b", "-u", "google-startup-scripts.service", "--no-pager"], text=True, capture_output=True)',
  'if j.returncode != 0: raise SystemExit(f"journalctl failed: {j.stderr}")',
  'apt_re = re.compile(r"\\bapt(?:-get)?\\b")',
  'apt_hits = sum(1 for ln in j.stdout.splitlines() if "startup-script:" in ln and apt_re.search(ln))',
  'pub_paths = sorted(glob.glob("/etc/ssh/ssh_host_*_key.pub"))',
  'def _pub_fp(p):',
  '    parts = open(p, encoding="utf-8").read().strip().split()',
  '    return ("sha256:" + hashlib.sha256(" ".join(parts[:2]).encode("utf-8")).hexdigest()) if len(parts) >= 2 else ""',
  'pub_fps = {os.path.basename(p): _pub_fp(p) for p in pub_paths}',
  'print(json.dumps({"dockerActive": True, "missingTools": missing, ' +
    '"imageManifest": json.load(open("/etc/lagrange-bench-host-image.json", encoding="utf-8")), ' +
    '"tools": {"docker": run(["docker", "--version"]), "git": run(["git", "--version"]), ' +
    '"node": run(["node", "--version"]), "npm": run(["npm", "--version"]), ' +
    '"curl": run(["curl", "--version"]).splitlines()[0]}, ' +
    '"machineId": open("/etc/machine-id", encoding="utf-8").read().strip(), ' +
    '"bootId": open("/proc/sys/kernel/random/boot_id", encoding="utf-8").read().strip(), ' +
    '"sshHostPublicKeys": pub_paths, ' +
    '"sshHostPublicKeyFingerprints": pub_fps, ' +
    '"dockerSocketWorldWritable": bool(os.stat("/var/run/docker.sock").st_mode & stat.S_IWOTH), ' +
    '"dockerGroupPreGranted": "docker" in run(["id", "-Gn"]).split(), ' +
    '"aptInvocationsObserved": apt_hits}))',
].join(C.nl);
