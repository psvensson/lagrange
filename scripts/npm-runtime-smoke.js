// The npm publication proof owns the installed public runtime's process and
// output lifetime. A child exit alone does not release inherited stdio pipes.
import {access, mkdir, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {join, sep} from 'node:path';
import {NPM_RUNTIME_MARKER, runInstalledRuntimeProcess,
  runtimeOutputLog, runtimeOutputText} from './npm-runtime-process.js';
import {scaleByMachineFactor} from './test-machine-factor.js';
import {refuseUnderProbe} from '../src/test-helpers/probe-guard.js';

const CONSUMER_FILE = '.lagrange-runtime-smoke.mjs';
const CONSUMER_SOURCE = new URL('./npm-runtime-smoke-consumer.js', import.meta.url);
const BASE_SQL_TIMEOUT_MS = 60000;
const ERROR_EXCERPT_CHARS = 8000;
const PROBE_ACTION = 'an installed embedded runtime';
const SETTLED_REJECTED = 'rejected';
const TEXT_ENCODING = 'utf8';
const SPACE_SEPARATOR = ' ';
const LINE_SEPARATOR = '\n';
const STRIPPED_CONSUMER_ENV_VARS = Object.freeze([
  'NODE_PATH', 'NODE_OPTIONS', 'NODE_ENV', 'NODE_HOST_ID', 'LAGRANGE_HOST_ID',
  'NODE_ID', 'DATA_DIR', 'SEED_NODE_ADDRESS', 'INIT_CWD',
  'PARTITION_DEFAULT_REPLICA_COUNT', 'ADMIN_WS_HOST', 'ADMIN_ALLOW_INSECURE_EXTERNAL_BIND',
  'FORMATION_DECLARED_HOST_COUNT', 'REST_API_PORT', 'NODE_ADDRESS',
  'NPM_TOKEN', 'NODE_AUTH_TOKEN', 'ADMIN_WS_PORT', 'TRANSPORT_PORT',
  'TRANSPORT_WS_PORT', 'TRANSPORT_WS_HOST', 'PGPORT', 'PGHOST',
]);
const STRIPPED_CONSUMER_ENV_PREFIX =
  /^(?:LAGRANGE_|RAFT_|NPM_CONFIG_|npm_config_|npm_package_|npm_lifecycle_)/u;
const ISOLATED_DIR = Object.freeze({
  CONSUMER: 'consumer',
  NPM_CACHE: 'npm-cache',
  HOME: 'home',
  XDG_CONFIG: 'xdg-config',
  XDG_CACHE: 'xdg-cache',
  XDG_DATA: 'xdg-data',
  BAD_DATA_FILE: 'unwritable-data-dir-file',
});
const SERVICE_BUILD_OUTPUTS = Object.freeze([
  '.lagrange/component.wasm',
  '.lagrange/deployment/manifest.json',
]);
const REQUIRED_TARBALL_ENTRIES = Object.freeze([
  'package/package.json', 'package/src/public-api.js', 'package/src/sea-entry.js',
  'package/wit/world.wit', 'package/vendor/raft-rs-wasm/pkg/raft_wasm_bg.wasm',
]);
const REQUIRED_RUNTIME_RECEIPT_FIELDS = Object.freeze([
  'embeddedStartStop', 'foregroundSqlCommitRollback', 'foregroundFreshClient',
  'foregroundRestartReadback', 'nodeIdPersisted', 'invalidSqlRejected',
]);
const RESOLUTION_SCRIPT_LINES = Object.freeze({
  IMPORT_FS: 'import {realpathSync} from \'node:fs\';',
  IMPORT_PATH: 'import {sep} from \'node:path\';',
  IMPORT_URL: 'import {fileURLToPath, pathToFileURL} from \'node:url\';',
  CHECK_PREFIX: 'if (resolved !== root && !resolved.startsWith(root + sep)) process.exit(10);',
  SERVICE_URL: 'const serviceUrl = pathToFileURL(root + \'/src/admin/admin-test-run-service.js\');',
  IMPORT_SERVICE: 'const {AdminTestRunService} = await import(serviceUrl);',
  NEW_SERVICE: 'const service = new AdminTestRunService();',
  CHECK_DASHBOARD: 'if (!(await service.readDashboardPage()).includes(\'<!doctype html>\')) process.exit(12);',
  CHECK_PLAYBACK: 'if (!(await service.readPlaybackViewer()).includes(\'<!doctype html>\')) process.exit(13);',
});
const SMOKE_CLI = Object.freeze({
  NODE_MODULE_INPUT: '--input-type=module',
  NODE_EVAL: '--eval',
  NODE_MODULES_DIR: 'node_modules',
  BIN_DIR: '.bin',
  LAGRANGE_BIN: 'lagrange',
  ADMIN_BIN: 'lagrange-admin',
  LAGRANGE_LABEL: 'lagrange bin',
  ADMIN_LABEL: 'lagrange-admin bin',
  VERSION_FLAG: '--version',
  TAR_LIST_GZIP: '-tzf',
  SERVICE_CMD: 'service',
  SERVICE_SUBCOMMANDS: Object.freeze(['init', 'generate', 'build']),
  BAD_DATA_CONTENT: 'not-a-directory\n',
  EXPECTED_MISSING_HOST_TEXT: 'NODE_HOST_ID',
  EXPECTED_UNWRITABLE_DATA_TEXT: 'not writable',
  ERR_MISSING_HOST_ID: 'installed lagrange --dry-run did not fail with NODE_HOST_ID refusal',
  ERR_UNWRITABLE_DATA_DIR:
    'installed lagrange --dry-run did not fail with unwritable --data-dir refusal',
});

function buildIsolatedConsumerEnv(temporaryRoot, baseEnv = process.env) {
  const sanitized = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (STRIPPED_CONSUMER_ENV_VARS.includes(key)) continue;
    if (STRIPPED_CONSUMER_ENV_PREFIX.test(key)) continue;
    sanitized[key] = value;
  }
  sanitized.HOME = join(temporaryRoot, ISOLATED_DIR.HOME);
  sanitized.XDG_CONFIG_HOME = join(temporaryRoot, ISOLATED_DIR.XDG_CONFIG);
  sanitized.XDG_CACHE_HOME = join(temporaryRoot, ISOLATED_DIR.XDG_CACHE);
  sanitized.XDG_DATA_HOME = join(temporaryRoot, ISOLATED_DIR.XDG_DATA);
  sanitized.npm_config_cache = join(temporaryRoot, ISOLATED_DIR.NPM_CACHE);
  return sanitized;
}

async function createIsolatedConsumerDirs(temporaryRoot) {
  const installDirectory = join(temporaryRoot, ISOLATED_DIR.CONSUMER);
  const cacheDirectory = join(temporaryRoot, ISOLATED_DIR.NPM_CACHE);
  await Promise.all([
    mkdir(installDirectory),
    mkdir(cacheDirectory),
    mkdir(join(temporaryRoot, ISOLATED_DIR.HOME)),
    mkdir(join(temporaryRoot, ISOLATED_DIR.XDG_CONFIG)),
    mkdir(join(temporaryRoot, ISOLATED_DIR.XDG_CACHE)),
    mkdir(join(temporaryRoot, ISOLATED_DIR.XDG_DATA)),
  ]);
  return {installDirectory, cacheDirectory, isolatedEnv: buildIsolatedConsumerEnv(temporaryRoot)};
}

function assertRuntimeJourneyReceipt(runtimeReceipt, createError) {
  for (const field of REQUIRED_RUNTIME_RECEIPT_FIELDS) {
    if (!runtimeReceipt || runtimeReceipt[field] !== true) {
      throw createError(`installed runtime journey missing verified step: ${field}`);
    }
  }
}

function assertInstalledSubpath(actualPath, installedPackageRoot, label, createError) {
  const expectedPrefix = `${installedPackageRoot}${sep}`;
  if (actualPath !== installedPackageRoot && !actualPath.startsWith(expectedPrefix)) {
    throw createError(`${label} resolved outside the installed package: ${actualPath}`);
  }
}

function verifyInstalledImportsAndAssets({
  installDirectory, packageName, version, env, runChecked, importErrorCode,
}) {
  const resolutionScript = [
    RESOLUTION_SCRIPT_LINES.IMPORT_FS,
    RESOLUTION_SCRIPT_LINES.IMPORT_PATH,
    RESOLUTION_SCRIPT_LINES.IMPORT_URL,
    `const root = realpathSync('node_modules/${packageName}');`,
    `const resolved = realpathSync(fileURLToPath(import.meta.resolve('${packageName}')));`,
    RESOLUTION_SCRIPT_LINES.CHECK_PREFIX,
    `const api = await import('${packageName}');`,
    `if (api.VERSION !== '${version}') process.exit(11);`,
    RESOLUTION_SCRIPT_LINES.SERVICE_URL,
    RESOLUTION_SCRIPT_LINES.IMPORT_SERVICE,
    RESOLUTION_SCRIPT_LINES.NEW_SERVICE,
    RESOLUTION_SCRIPT_LINES.CHECK_DASHBOARD,
    RESOLUTION_SCRIPT_LINES.CHECK_PLAYBACK,
  ].join(SPACE_SEPARATOR);
  runChecked(
    process.execPath, [SMOKE_CLI.NODE_MODULE_INPUT, SMOKE_CLI.NODE_EVAL, resolutionScript],
    {cwd: installDirectory, env}, importErrorCode,
  );
}

async function verifyInstalledCliBins({
  installDirectory, installedPackageRoot, productName, version, env,
  runChecked, binErrorCode, createImportError, createBinError,
}) {
  const binDirectory = join(installDirectory, SMOKE_CLI.NODE_MODULES_DIR, SMOKE_CLI.BIN_DIR);
  const lagrangeBin = join(binDirectory, SMOKE_CLI.LAGRANGE_BIN);
  const adminBin = join(binDirectory, SMOKE_CLI.ADMIN_BIN);
  await Promise.all([access(lagrangeBin), access(adminBin)]);
  const [lagrangeTarget, adminTarget] = await Promise.all([
    realpath(lagrangeBin), realpath(adminBin),
  ]);
  assertInstalledSubpath(
    lagrangeTarget, installedPackageRoot, SMOKE_CLI.LAGRANGE_LABEL, createImportError,
  );
  assertInstalledSubpath(
    adminTarget, installedPackageRoot, SMOKE_CLI.ADMIN_LABEL, createImportError,
  );
  const versionOutput = runChecked(
    lagrangeBin, [SMOKE_CLI.VERSION_FLAG], {cwd: installDirectory, env}, binErrorCode,
  ).trim();
  if (versionOutput !== `${productName} v${version}`) {
    throw createBinError(`unexpected lagrange --version output: ${versionOutput}`);
  }
  const adminVersionOutput = runChecked(
    adminBin, [SMOKE_CLI.VERSION_FLAG], {cwd: installDirectory, env}, binErrorCode,
  ).trim();
  if (adminVersionOutput !== `lagrange-admin version ${version}`) {
    throw createBinError(`unexpected lagrange-admin --version output: ${adminVersionOutput}`);
  }
  return {lagrangeBin, adminBin};
}

async function verifyTarballEntriesAndExpectations({
  candidate, expected = {}, runChecked, tarCommand, packErrorCode, assertCondition,
}) {
  const entries = runChecked(
    tarCommand, [SMOKE_CLI.TAR_LIST_GZIP, candidate.tarballPath], {}, packErrorCode,
  ).split(LINE_SEPARATOR).map((line) => line.trim()).filter(Boolean);
  const entrySet = new Set(entries);
  for (const requiredEntry of REQUIRED_TARBALL_ENTRIES) {
    assertCondition(
      entrySet.has(requiredEntry),
      `candidate tarball missing required packaged file: ${requiredEntry}`,
    );
  }
  if (expected.version) {
    assertCondition(
      candidate.manifest.version === expected.version,
      `candidate tarball version ${candidate.manifest.version} does not match ${expected.version}`,
    );
  }
  if (expected.gitHead) {
    assertCondition(
      candidate.gitHead === expected.gitHead,
      `candidate tarball gitHead ${candidate.gitHead} does not match ${expected.gitHead}`,
    );
  }
  if (expected.integrity) {
    assertCondition(
      candidate.integrity === expected.integrity,
      `candidate tarball integrity ${candidate.integrity} does not match ${expected.integrity}`,
    );
  }
  return candidate;
}

async function verifyInstalledServiceBuildPipeline({
  lagrangeBin, serviceDirectory, installDirectory, env, runChecked, cliErrorCode, createError,
}) {
  for (const subcmd of SMOKE_CLI.SERVICE_SUBCOMMANDS) {
    runChecked(
      lagrangeBin, [SMOKE_CLI.SERVICE_CMD, subcmd, serviceDirectory],
      {cwd: installDirectory, env}, cliErrorCode,
    );
  }
  await verifyServiceBuildOutputs(serviceDirectory, createError);
}

async function verifyServiceBuildOutputs(serviceDirectory, createError) {
  for (const relativeOutput of SERVICE_BUILD_OUTPUTS) {
    const info = await stat(join(serviceDirectory, relativeOutput));
    if (!info.isFile() || info.size === 0) {
      throw createError(`installed service build missing non-empty ${relativeOutput}`);
    }
  }
}

function isCleanNonZeroCliResult(result) {
  return Boolean(result) && typeof result.status === 'number' && result.status > 0 &&
    !result.signal && !result.error;
}

function assertCliNegativeRefusal(result, expectedText, errMessage, createError) {
  const combined = `${result?.stdout || ''}${LINE_SEPARATOR}${result?.stderr || ''}`;
  if (!isCleanNonZeroCliResult(result) || !combined.includes(expectedText)) {
    throw createError(
      `${errMessage} (status=${result?.status}, signal=${result?.signal || ''}): ${combined}`,
    );
  }
}

async function verifyConsumerNegativeControls({
  lagrangeBin, temporaryRoot, installDirectory, env, dryRunArgs, hostId, run, createError,
}) {
  const missingHost = run(lagrangeBin, dryRunArgs, {cwd: installDirectory, env});
  assertCliNegativeRefusal(
    missingHost, SMOKE_CLI.EXPECTED_MISSING_HOST_TEXT, SMOKE_CLI.ERR_MISSING_HOST_ID, createError,
  );
  const badDataFile = join(temporaryRoot, ISOLATED_DIR.BAD_DATA_FILE);
  await writeFile(badDataFile, SMOKE_CLI.BAD_DATA_CONTENT, TEXT_ENCODING);
  const badDataDir = run(
    lagrangeBin, [dryRunArgs[0], dryRunArgs[1], badDataFile],
    {cwd: installDirectory, env: {...env, NODE_HOST_ID: hostId}},
  );
  assertCliNegativeRefusal(
    badDataDir, SMOKE_CLI.EXPECTED_UNWRITABLE_DATA_TEXT,
    SMOKE_CLI.ERR_UNWRITABLE_DATA_DIR, createError,
  );
  return {missingHostIdRefused: true, unwritableDataDirRefused: true};
}

function buildVerifiedPackageReceipt(packed, runtimeReceipt, cliNegativeControls) {
  return {
    ...packed,
    tarballSha512: packed.integrity,
    journeySteps: {
      isolatedInstall: true,
      apiImportAndAssets: true,
      binsAndVersion: true,
      dryRun: true,
      embeddedStartStop: runtimeReceipt.embeddedStartStop,
      foregroundSqlCommitRollback: runtimeReceipt.foregroundSqlCommitRollback,
      foregroundFreshClient: runtimeReceipt.foregroundFreshClient,
      foregroundRestartReadback: runtimeReceipt.foregroundRestartReadback,
      nodeIdPersisted: runtimeReceipt.nodeIdPersisted,
      serviceInitGenerateBuild: true,
    },
    negativeControls: {
      ...cliNegativeControls,
      invalidSqlRejected: runtimeReceipt.invalidSqlRejected,
    },
  };
}

/**
 * Exercise a fresh installed consumer through its public lifecycle, preserving
 * output beside the tarball. The launcher is the process boundary, injectable
 * for deterministic custody tests without another runtime execution path.
 * @param {string} directory Consumer installation directory.
 * @param {string} dataDir Fresh runtime storage directory.
 * @param {string} logFile Retained raw stdout/stderr path.
 * @param {Function} launch Process launcher.
 * @param {Object} [env] Isolated consumer environment variables.
 * @return {Promise<Object|null>} Journey receipt emitted by consumer, if any.
 */
async function verifyInstalledRuntime(directory, dataDir, logFile, launch, env = process.env) {
  refuseUnderProbe(PROBE_ACTION);
  const consumer = join(directory, CONSUMER_FILE);
  const output = [];
  let failure;
  let journeyReceipt = null;
  try {
    await writeFile(consumer, await readFile(CONSUMER_SOURCE));
    journeyReceipt = await runInstalledRuntimeProcess(directory, consumer, {
      dataDir,
      startedMarker: NPM_RUNTIME_MARKER.STARTED,
      stoppedMarker: NPM_RUNTIME_MARKER.STOPPED,
      journeyReceiptPrefix: NPM_RUNTIME_MARKER.JOURNEY_RECEIPT_PREFIX,
      sqlTimeoutMs: scaleByMachineFactor(BASE_SQL_TIMEOUT_MS),
    }, output, launch, env);
  } catch (error) {
    failure = new Error(`${error.message}\n${runtimeOutputText(output).slice(-ERROR_EXCERPT_CHARS)}`,
      {cause: error});
  }
  const cleanup = await Promise.allSettled([
    writeFile(logFile, runtimeOutputLog(output)), rm(consumer, {force: true}),
  ]);
  const failures = [failure, ...cleanup.filter((entry) => entry.status === SETTLED_REJECTED)
    .map((entry) => entry.reason)].filter(Boolean);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, failures[0].message);
  return journeyReceipt;
}

export {
  assertRuntimeJourneyReceipt,
  buildIsolatedConsumerEnv,
  buildVerifiedPackageReceipt,
  createIsolatedConsumerDirs,
  verifyConsumerNegativeControls,
  verifyInstalledCliBins,
  verifyInstalledImportsAndAssets,
  verifyInstalledRuntime,
  verifyInstalledServiceBuildPipeline,
  verifyServiceBuildOutputs,
  verifyTarballEntriesAndExpectations,
};
