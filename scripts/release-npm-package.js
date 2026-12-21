#!/usr/bin/env node

import {spawn, spawnSync} from 'node:child_process';
import {
  assertRuntimeJourneyReceipt, buildIsolatedConsumerEnv, buildVerifiedPackageReceipt,
  createIsolatedConsumerDirs, verifyConsumerNegativeControls, verifyInstalledCliBins,
  verifyInstalledImportsAndAssets, verifyInstalledRuntime, verifyInstalledServiceBuildPipeline,
  verifyTarballEntriesAndExpectations,
} from './npm-runtime-smoke.js';
import {refuseUnderProbe} from '../src/test-helpers/probe-guard.js';

import {spawnGit} from './checks/git-invocation.js';
import {normalizeRepositoryUrl, releaseChannel} from './release/channel-ordering.js';
import {RECONCILE_OUTCOME, reconcileReleasePublication} from './release/channel-reconciler.js';
import {createLivePublishAdapters} from './release/live-adapters.js';
import {scaleByMachineFactor} from './test-machine-factor.js';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = resolve(SCRIPT_DIRECTORY, '..');
const PACKAGE_NAME = 'lagrange-server';
const PRODUCT_NAME = 'lagrange';
const REGISTRY_URL = 'https://registry.npmjs.org/';
const BASE_COMMAND_TIMEOUT_MS = 120000;
const COMMAND_TIMEOUT_MS = scaleByMachineFactor(BASE_COMMAND_TIMEOUT_MS);
const BASE_NPM_INSTALL_TIMEOUT_MS = 180000;
const NPM_INSTALL_TIMEOUT_MS = scaleByMachineFactor(BASE_NPM_INSTALL_TIMEOUT_MS);
const COMMAND_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
const NPM_PROCESSING_NOTICE = /being processed and may take a few minutes/iu;
const REGISTRY_MISMATCH_MESSAGE_PREFIX =
  'published registry state did not match the candidate: ';
const NPM_COMMAND = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const TEXT_ENCODING = 'utf8';
const ARGUMENT_SEPARATOR = ' ';
const RELEASE_ERROR_NAME = 'NpmReleaseError';
const DEFAULT_REMOTE = 'origin';
const DEFAULT_REPOSITORY = 'psvensson/lagrange';
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const PACKAGE_ROOT_EXPORT = '.';
const PUBLIC_API_MAIN = 'src/public-api.js';
const PUBLIC_API_EXPORT = './src/public-api.js';
const LAGRANGE_BIN_PATH = './src/sea-entry.js';
const ADMIN_BIN_NAME = 'lagrange-admin';
const ADMIN_BIN_PATH = './src/cli/bin/lagrange-admin.js';
const PACKAGE_SOURCE_PATH = 'src/';
const PACKAGE_WIT_PATH = 'wit/';
const COMPONENTIZE_DEPENDENCY = '@bytecodealliance/componentize-js';
const DISTRIBUTED_SQL_KEYWORD = 'distributed-sql';
const PUBLIC_ACCESS = 'public';
const PACKAGE_JSON_FILENAME = 'package.json';
const CONSUMER_PACKAGE_NAME = 'lagrange-server-install-smoke';
const MODULE_PACKAGE_TYPE = 'module';
const TAR_COMMAND = 'tar';
const AUTHORIZE_OPTION = 'authorize-version';
const SHA_OPTION = 'sha';
const BUNDLE_DIR_OPTION = 'bundle-dir';
const REMOTE_OPTION = 'remote';
const TARBALL_OPTION = 'tarball';
const NOTHING_AUTHORIZED_ERROR =
  'publish requires --authorize-version naming the version to publish';
const LEGACY_TARBALL_BYPASS_ERROR =
  'direct --tarball or positional-string npm publish bypass is retired; ' +
  'publish through release-preflight.js publish / reconcileReleasePublication ' +
  'with --authorize-version, --sha, and --bundle-dir';
const PUBLISH_SHA_REQUIRED_ERROR =
  'publish requires --sha naming the full 40-character commit SHA';
const PUBLISH_BUNDLE_REQUIRED_ERROR =
  'publish requires --bundle-dir pointing to the verified release candidate bundle';
const NPM_OUTPUT_EXCERPT_CHARS = 2000;
const NPM_OUTPUT_LABEL = '; npm said: ';
const NPM_OUTPUT_EMPTY = '(npm printed nothing)';
const RELEASE_COMMAND = Object.freeze({
  VERIFY: 'verify', PUBLISH: 'publish', CHANNEL: 'channel',
});
const VERSION_OPTION = 'version';
const RECEIPT_FILE_OPTION = 'receipt-file';
const COMMAND_ARGUMENT = Object.freeze({
  TAR_EXTRACT_GZIP: '-xzf', TAR_DIRECTORY: '-C', NPM_INSTALL: 'install',
  NPM_NO_AUDIT: '--no-audit', NPM_NO_FUND: '--no-fund',
  NPM_NO_PACKAGE_LOCK: '--package-lock=false', NPM_CACHE: '--cache',
  NODE_MODULE_INPUT: '--input-type=module', NODE_EVAL: '--eval', OPTION_PREFIX: '--',
  DRY_RUN: '--dry-run', DATA_DIR: '--data-dir',
  SERVICE_SUBCOMMAND: 'service', SERVICE_INIT: 'init', SERVICE_GENERATE: 'generate',
  SERVICE_BUILD: 'build', SERVICE_SMOKE_DIR: 'service-smoke',
});
const MANIFEST_ERROR = Object.freeze({
  LOCK_VERSION: 'package-lock.json root version must match package.json',
  MAIN: 'package.json main must expose src/public-api.js',
  EXPORT: 'package.json root export must expose src/public-api.js',
  LAGRANGE_BIN: 'package.json must retain the lagrange executable',
  ADMIN_BIN: 'package.json must retain the lagrange-admin executable',
  FILES: 'package.json files must explicitly include src/',
  WIT_FILES: 'package.json files must explicitly include wit/',
  COMPONENTIZE_DEP:
    'package.json dependencies must include @bytecodealliance/componentize-js',
  AUTHOR: 'package.json author must be non-empty',
  HOMEPAGE: 'package.json homepage must be non-empty',
  BUGS: 'package.json bugs.url must be non-empty',
  KEYWORDS: 'package.json keywords must identify the distributed SQL package',
  ACCESS: 'package.json publishConfig.access must be public',
  PROVENANCE: 'package.json publishConfig.provenance must be true',
  ONE_ARTIFACT: 'expected one packed artifact',
  PACKED_VERSION: 'packed artifact version must match package.json',
  GIT_HEAD: 'candidate tarball must contain a full gitHead',
});
const DRY_RUN_ERROR = 'installed lagrange --dry-run did not complete';
const DRY_RUN_DATA_DIRECTORY = 'data';
const DRY_RUN_HOST_ID = 'npm-package-verify-host';
const AMBIENT_HOST_ID_ENV_VARS = Object.freeze(['NODE_HOST_ID', 'LAGRANGE_HOST_ID']);
const EMBEDDED_DATA_DIRECTORY = 'embedded-data';
const EMBEDDED_LOG_SUFFIX = '.runtime-smoke.log';
const PACKAGE_PROBE_ACTION = 'npm packaging or installed consumer verification';
const CLI_USAGE =
  'usage: release-npm-package.js verify [--output DIR] [--git-head SHA] [--receipt-file FILE] ' +
  'or publish --authorize-version VERSION --sha SHA --bundle-dir DIR [--remote REMOTE] ' +
  'or channel --version VERSION';

const RELEASE_OUTCOME = Object.freeze({
  PACKAGE_VERIFIED: 'PACKAGE_VERIFIED', NAME_AVAILABLE: 'NAME_AVAILABLE',
  VERSION_ABSENT: 'VERSION_ABSENT', ALREADY_PUBLISHED_MATCH: 'ALREADY_PUBLISHED_MATCH',
  PUBLISHED_MATCH: 'PUBLISHED_MATCH', OCCUPIED_FOREIGN: 'OCCUPIED_FOREIGN',
  VERSION_CONTENT_CONFLICT: 'VERSION_CONTENT_CONFLICT',
  VERSION_COMMIT_CONFLICT: 'VERSION_COMMIT_CONFLICT',
  PACKAGE_MANIFEST_INVALID: 'PACKAGE_MANIFEST_INVALID', PACK_FAILED: 'PACK_FAILED',
  INSTALL_FAILED: 'INSTALL_FAILED', IMPORT_FAILED: 'IMPORT_FAILED',
  BIN_FAILED: 'BIN_FAILED', CLI_FAILED: 'CLI_FAILED', RUNTIME_FAILED: 'RUNTIME_FAILED',
  AUTH_UNAVAILABLE: 'AUTH_UNAVAILABLE', OWNERSHIP_DENIED: 'OWNERSHIP_DENIED',
  REGISTRY_UNAVAILABLE: 'REGISTRY_UNAVAILABLE', PUBLISH_FAILED: 'PUBLISH_FAILED',
  PARTIAL_RELEASE_CONFLICT: 'PARTIAL_RELEASE_CONFLICT',
  AUTHORIZATION_REFUSED: RECONCILE_OUTCOME.AUTHORIZATION_REFUSED,
  PUBLISH_EXITED_WITHOUT_VERSION: 'PUBLISH_EXITED_WITHOUT_VERSION',
  PUBLISH_ACCEPTED_PENDING_AVAILABILITY: 'PUBLISH_ACCEPTED_PENDING_AVAILABILITY',
});

class NpmReleaseError extends Error {
  constructor(code, message, cause = undefined) {
    super(message, {cause});
    this.code = code;
    this.name = RELEASE_ERROR_NAME;
  }
}

function commandFailureMessage(command, args, result) {
  return commandLineFailureMessage(`${command} ${args.join(ARGUMENT_SEPARATOR)}`, result);
}

function commandLineFailureMessage(commandLine, result) {
  return `${commandLine} failed with status ${result.status}` +
    `\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd || REPOSITORY_ROOT,
    encoding: TEXT_ENCODING,
    env: options.env || process.env,
    maxBuffer: COMMAND_OUTPUT_MAX_BYTES,
    timeout: options.timeout || COMMAND_TIMEOUT_MS,
  });
}

function runChecked(command, args, options = {}, errorCode = RELEASE_OUTCOME.PACK_FAILED) {
  const result = run(command, args, options);
  if (result.status !== 0) {
    throw new NpmReleaseError(
      errorCode,
      commandFailureMessage(command, args, result),
    );
  }
  return result.stdout;
}

function withoutAmbientHostIdentity(env = process.env) {
  const sanitized = {...env};
  for (const key of AMBIENT_HOST_ID_ENV_VARS) delete sanitized[key];
  return sanitized;
}

function buildInstalledDryRunInvocation(lagrangeBin, temporaryRoot, installDirectory,
  env = process.env) {
  return {
    command: lagrangeBin,
    args: [COMMAND_ARGUMENT.DRY_RUN, COMMAND_ARGUMENT.DATA_DIR,
      join(temporaryRoot, DRY_RUN_DATA_DIRECTORY)],
    options: {
      cwd: installDirectory,
      env: {...withoutAmbientHostIdentity(env), NODE_HOST_ID: DRY_RUN_HOST_ID},
    },
  };
}

function launchInstalledRuntimeWithoutAmbientHostIdentity(command, args, options = {},
  spawnProcess = spawn) {
  return spawnProcess(command, args, {
    ...options, env: withoutAmbientHostIdentity(options.env ?? process.env),
  });
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, TEXT_ENCODING));
}

function assertManifestCondition(condition, message) {
  if (!condition) {
    throw new NpmReleaseError(
      RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID,
      message,
    );
  }
}

function validatePackageStructure(packageJson, packageLock) {
  const rootLock = packageLock.packages?.[''];
  assertManifestCondition(packageJson.name === PACKAGE_NAME,
    `package.json name must be ${PACKAGE_NAME}`);
  assertManifestCondition(packageLock.name === PACKAGE_NAME,
    `package-lock.json name must be ${PACKAGE_NAME}`);
  assertManifestCondition(rootLock?.name === PACKAGE_NAME,
    `package-lock.json root package name must be ${PACKAGE_NAME}`);
  assertManifestCondition(rootLock?.version === packageJson.version,
    MANIFEST_ERROR.LOCK_VERSION);
  assertManifestCondition(packageJson.main === PUBLIC_API_MAIN,
    MANIFEST_ERROR.MAIN);
  assertManifestCondition(
    packageJson.exports?.[PACKAGE_ROOT_EXPORT] === PUBLIC_API_EXPORT,
    MANIFEST_ERROR.EXPORT,
  );
  assertManifestCondition(packageJson.bin?.lagrange === LAGRANGE_BIN_PATH,
    MANIFEST_ERROR.LAGRANGE_BIN);
  assertManifestCondition(
    packageJson.bin?.[ADMIN_BIN_NAME] === ADMIN_BIN_PATH,
    MANIFEST_ERROR.ADMIN_BIN,
  );
  assertManifestCondition(Array.isArray(packageJson.files) &&
    packageJson.files.includes(PACKAGE_SOURCE_PATH),
  MANIFEST_ERROR.FILES);
  assertManifestCondition(Array.isArray(packageJson.files) &&
    packageJson.files.includes(PACKAGE_WIT_PATH),
  MANIFEST_ERROR.WIT_FILES);
  assertManifestCondition(
    Boolean(packageJson.dependencies?.[COMPONENTIZE_DEPENDENCY]),
    MANIFEST_ERROR.COMPONENTIZE_DEP,
  );
}

function validatePublicationMetadata(packageJson) {
  assertManifestCondition(Boolean(packageJson.author),
    MANIFEST_ERROR.AUTHOR);
  assertManifestCondition(Boolean(packageJson.homepage),
    MANIFEST_ERROR.HOMEPAGE);
  assertManifestCondition(Boolean(packageJson.bugs?.url),
    MANIFEST_ERROR.BUGS);
  assertManifestCondition(packageJson.keywords?.includes(DISTRIBUTED_SQL_KEYWORD),
    MANIFEST_ERROR.KEYWORDS);
  assertManifestCondition(packageJson.publishConfig?.access === PUBLIC_ACCESS,
    MANIFEST_ERROR.ACCESS);
  assertManifestCondition(packageJson.publishConfig?.provenance === true,
    MANIFEST_ERROR.PROVENANCE);
  assertManifestCondition(packageJson.publishConfig?.registry === REGISTRY_URL,
    `package.json publishConfig.registry must be ${REGISTRY_URL}`);
}

async function validateWorkspaceManifest() {
  const packageJson = await readJson(join(REPOSITORY_ROOT, 'package.json'));
  const packageLock = await readJson(join(REPOSITORY_ROOT, 'package-lock.json'));
  validatePackageStructure(packageJson, packageLock);
  validatePublicationMetadata(packageJson);
  return packageJson;
}

function parsePackOutput(output) {
  try {
    const parsed = JSON.parse(output);
    if (!Array.isArray(parsed) || parsed.length !== 1) {
      throw new Error(MANIFEST_ERROR.ONE_ARTIFACT);
    }
    return parsed[0];
  } catch (error) {
    throw new NpmReleaseError(
      RELEASE_OUTCOME.PACK_FAILED,
      `npm pack did not return one JSON artifact: ${error.message}`,
      error,
    );
  }
}

function resolveGitHead(explicitGitHead) {
  const gitHead = explicitGitHead || headCommit();
  if (!/^[0-9a-f]{40}$/u.test(gitHead)) {
    throw new NpmReleaseError(
      RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID,
      `git head must be a full 40-character commit hash, received ${gitHead}`,
    );
  }
  return gitHead;
}

// Git is started by the git invocation owner, never through `run`.
function headCommit() {
  const args = ['rev-parse', 'HEAD'];
  const result = spawnGit(args, {
    cwd: REPOSITORY_ROOT,
    encoding: TEXT_ENCODING,
    env: process.env,
    timeout: COMMAND_TIMEOUT_MS,
  });
  if (result.status !== 0) {
    throw new NpmReleaseError(RELEASE_OUTCOME.PACK_FAILED,
      commandLineFailureMessage(`git ${args.join(ARGUMENT_SEPARATOR)}`, result));
  }
  return result.stdout.trim();
}

async function buildNpmPackage(options = {}) {
  refuseUnderProbe(PACKAGE_PROBE_ACTION);
  const packageJson = await validateWorkspaceManifest();
  const gitHead = resolveGitHead(options.gitHead);
  const outputDirectory = resolve(
    options.outputDirectory || join(REPOSITORY_ROOT, 'dist/npm'),
  );
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'lagrange-npm-pack-'));
  const preliminaryDirectory = join(temporaryRoot, 'preliminary');
  const stagingDirectory = join(temporaryRoot, 'staging');
  await Promise.all([
    mkdir(outputDirectory, {recursive: true}),
    mkdir(preliminaryDirectory),
    mkdir(stagingDirectory),
  ]);
  try {
    const preliminary = parsePackOutput(runChecked(NPM_COMMAND, [
      'pack',
      '--json',
      '--ignore-scripts',
      '--pack-destination',
      preliminaryDirectory,
    ]));
    const preliminaryTarball = join(preliminaryDirectory, preliminary.filename);
    const extractArguments = [
      COMMAND_ARGUMENT.TAR_EXTRACT_GZIP,
      preliminaryTarball,
      COMMAND_ARGUMENT.TAR_DIRECTORY,
      stagingDirectory,
    ];
    runChecked(TAR_COMMAND, extractArguments);
    const stagedPackageRoot = join(stagingDirectory, 'package');
    const stagedManifestPath = join(stagedPackageRoot, 'package.json');
    const stagedManifest = await readJson(stagedManifestPath);
    stagedManifest.gitHead = gitHead;
    await writeFile(
      stagedManifestPath,
      `${JSON.stringify(stagedManifest, null, 2)}\n`,
      TEXT_ENCODING,
    );
    const packed = parsePackOutput(runChecked(NPM_COMMAND, [
      'pack',
      '--json',
      '--ignore-scripts',
      '--pack-destination',
      outputDirectory,
    ], {cwd: stagedPackageRoot}));
    assertManifestCondition(packed.name === PACKAGE_NAME,
      `packed artifact name must be ${PACKAGE_NAME}`);
    assertManifestCondition(packed.version === packageJson.version,
      MANIFEST_ERROR.PACKED_VERSION);
    return {
      ...packed,
      gitHead,
      tarballPath: join(outputDirectory, packed.filename),
    };
  } finally {
    await rm(temporaryRoot, {recursive: true, force: true});
  }
}

async function verifyInstalledPackage(packed) {
  refuseUnderProbe(PACKAGE_PROBE_ACTION);
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'lagrange-npm-install-'));
  const {installDirectory, cacheDirectory, isolatedEnv} =
    await createIsolatedConsumerDirs(temporaryRoot);
  try {
    await verifyTarballIdentity(packed.tarballPath, {
      version: packed.version, gitHead: packed.gitHead, integrity: packed.integrity,
    });
    await writeFile(join(installDirectory, PACKAGE_JSON_FILENAME), `${JSON.stringify({
      name: CONSUMER_PACKAGE_NAME, private: true, type: MODULE_PACKAGE_TYPE,
    }, null, 2)}\n`, TEXT_ENCODING);
    runChecked(NPM_COMMAND, [
      COMMAND_ARGUMENT.NPM_INSTALL, COMMAND_ARGUMENT.NPM_NO_AUDIT,
      COMMAND_ARGUMENT.NPM_NO_FUND, COMMAND_ARGUMENT.NPM_NO_PACKAGE_LOCK,
      COMMAND_ARGUMENT.NPM_CACHE, cacheDirectory, packed.tarballPath,
    ], {
      cwd: installDirectory, env: isolatedEnv, timeout: NPM_INSTALL_TIMEOUT_MS,
    }, RELEASE_OUTCOME.INSTALL_FAILED);
    const installedPackageRoot = await realpath(
      join(installDirectory, 'node_modules', PACKAGE_NAME),
    );
    verifyInstalledImportsAndAssets({
      installDirectory, packageName: PACKAGE_NAME, version: packed.version,
      env: isolatedEnv, runChecked, importErrorCode: RELEASE_OUTCOME.IMPORT_FAILED,
    });
    const {lagrangeBin} = await verifyInstalledCliBins({
      installDirectory, installedPackageRoot, productName: PRODUCT_NAME,
      version: packed.version, env: isolatedEnv, runChecked,
      binErrorCode: RELEASE_OUTCOME.BIN_FAILED,
      createImportError: (msg) => new NpmReleaseError(RELEASE_OUTCOME.IMPORT_FAILED, msg),
      createBinError: (msg) => new NpmReleaseError(RELEASE_OUTCOME.BIN_FAILED, msg),
    });
    const dryRun = buildInstalledDryRunInvocation(
      lagrangeBin, temporaryRoot, installDirectory, isolatedEnv,
    );
    const dryRunOutput = runChecked(dryRun.command, dryRun.args, dryRun.options,
      RELEASE_OUTCOME.CLI_FAILED);
    if (!/Dry run completed/u.test(dryRunOutput)) {
      throw new NpmReleaseError(RELEASE_OUTCOME.CLI_FAILED, DRY_RUN_ERROR);
    }
    let runtimeReceipt = null;
    try {
      runtimeReceipt = await verifyInstalledRuntime(
        installDirectory, join(temporaryRoot, EMBEDDED_DATA_DIRECTORY),
        packed.tarballPath + EMBEDDED_LOG_SUFFIX,
        launchInstalledRuntimeWithoutAmbientHostIdentity, isolatedEnv,
      );
    } catch (error) {
      throw new NpmReleaseError(RELEASE_OUTCOME.RUNTIME_FAILED, error.message, error);
    }
    assertRuntimeJourneyReceipt(
      runtimeReceipt, (msg) => new NpmReleaseError(RELEASE_OUTCOME.RUNTIME_FAILED, msg),
    );
    await verifyInstalledServiceBuildPipeline({
      lagrangeBin, serviceDirectory: join(temporaryRoot, COMMAND_ARGUMENT.SERVICE_SMOKE_DIR),
      installDirectory, env: isolatedEnv, runChecked, cliErrorCode: RELEASE_OUTCOME.CLI_FAILED,
      createError: (msg) => new NpmReleaseError(RELEASE_OUTCOME.CLI_FAILED, msg),
    });
    const cliNegativeControls = await verifyConsumerNegativeControls({
      lagrangeBin, temporaryRoot, installDirectory, env: isolatedEnv,
      dryRunArgs: dryRun.args, hostId: DRY_RUN_HOST_ID, run,
      createError: (msg) => new NpmReleaseError(RELEASE_OUTCOME.CLI_FAILED, msg),
    });
    return buildVerifiedPackageReceipt(packed, runtimeReceipt, cliNegativeControls);
  } finally {
    await rm(temporaryRoot, {recursive: true, force: true});
  }
}

async function buildAndVerifyNpmPackage(options = {}) {
  const packed = await buildNpmPackage(options);
  return verifyInstalledPackage(packed);
}

async function verifyTarballIdentity(tarballPath, expected = {}) {
  const candidate = await inspectTarball(tarballPath);
  return verifyTarballEntriesAndExpectations({
    candidate, expected, runChecked, tarCommand: TAR_COMMAND,
    packErrorCode: RELEASE_OUTCOME.PACK_FAILED, assertCondition: assertManifestCondition,
  });
}

async function inspectTarball(tarballPath) {
  const manifestText = runChecked(
    'tar',
    ['-xOf', resolve(tarballPath), 'package/package.json'],
    {},
    RELEASE_OUTCOME.PACK_FAILED,
  );
  const manifest = JSON.parse(manifestText);
  assertManifestCondition(manifest.name === PACKAGE_NAME,
    `candidate tarball name must be ${PACKAGE_NAME}`);
  assertManifestCondition(/^[0-9a-f]{40}$/u.test(manifest.gitHead || ''),
    MANIFEST_ERROR.GIT_HEAD);
  const contents = await readFile(resolve(tarballPath));
  const integrity = `sha512-${createHash('sha512').update(contents).digest('base64')}`;
  return {
    gitHead: manifest.gitHead,
    integrity,
    manifest,
    tarballPath: resolve(tarballPath),
  };
}

function classifyRegistryState(candidate, registryMetadata) {
  if (!registryMetadata) {
    return RELEASE_OUTCOME.NAME_AVAILABLE;
  }
  const candidateRepository = normalizeRepositoryUrl(candidate.manifest.repository);
  const registryRepository = normalizeRepositoryUrl(registryMetadata.repository);
  if (!candidateRepository || candidateRepository !== registryRepository) {
    return RELEASE_OUTCOME.OCCUPIED_FOREIGN;
  }
  const publishedVersion = registryMetadata.versions?.[candidate.manifest.version];
  if (!publishedVersion) {
    return RELEASE_OUTCOME.VERSION_ABSENT;
  }
  if (publishedVersion.dist?.integrity !== candidate.integrity) {
    return RELEASE_OUTCOME.VERSION_CONTENT_CONFLICT;
  }
  if (publishedVersion.gitHead !== candidate.gitHead) {
    return RELEASE_OUTCOME.VERSION_COMMIT_CONFLICT;
  }
  return RELEASE_OUTCOME.ALREADY_PUBLISHED_MATCH;
}

/**
 * What to say when the registry does not show the candidate after a publish
 * that exited 0: the classification the registry gave, and npm's own output.
 * @param {string} classification registry classification after publish
 * @param {{stdout?: string, stderr?: string, status?: number}} publishResult
 * @return {{outcome: string, message: string}}
 */
function describePublishMismatch(classification, publishResult = {}) {
  const printed = `${publishResult.stdout || ''}\n${publishResult.stderr || ''}`.trim();
  const excerpt = printed.length === 0 ?
    NPM_OUTPUT_EMPTY : printed.slice(-NPM_OUTPUT_EXCERPT_CHARS);
  const exitedClean = publishResult.status === 0;
  const absent = classification === RELEASE_OUTCOME.VERSION_ABSENT;
  const stillProcessing = NPM_PROCESSING_NOTICE.test(printed);
  let outcome = RELEASE_OUTCOME.PARTIAL_RELEASE_CONFLICT;
  if (exitedClean && absent) {
    outcome = stillProcessing ?
      RELEASE_OUTCOME.PUBLISH_ACCEPTED_PENDING_AVAILABILITY :
      RELEASE_OUTCOME.PUBLISH_EXITED_WITHOUT_VERSION;
  }
  return {
    outcome,
    message: `${REGISTRY_MISMATCH_MESSAGE_PREFIX}${classification}` +
      `${NPM_OUTPUT_LABEL}${excerpt}`,
  };
}

/**
 * Consolidated release publication entry point. Rejects legacy direct-tarball
 * and positional-string bypass attempts and delegates strictly through
 * `reconcileReleasePublication` (durable proofs, verified bundle, channel
 * ordering, and ActionAuthority across all channels).
 * @param {Object} options
 * @return {Promise<Object>}
 */
function validatePublishOptions(options) {
  if (typeof options === 'string') {
    throw new NpmReleaseError(
      RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID, LEGACY_TARBALL_BYPASS_ERROR,
    );
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new NpmReleaseError(RELEASE_OUTCOME.AUTHORIZATION_REFUSED, NOTHING_AUTHORIZED_ERROR);
  }
  if (options.tarball || options.tarballPath) {
    throw new NpmReleaseError(
      RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID, LEGACY_TARBALL_BYPASS_ERROR,
    );
  }
  if (!options.authorizedVersion) {
    throw new NpmReleaseError(RELEASE_OUTCOME.AUTHORIZATION_REFUSED, NOTHING_AUTHORIZED_ERROR);
  }
  if (!options.sha || !FULL_SHA_PATTERN.test(String(options.sha))) {
    throw new NpmReleaseError(RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID, PUBLISH_SHA_REQUIRED_ERROR);
  }
  if (!options.bundleDir) {
    throw new NpmReleaseError(
      RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID, PUBLISH_BUNDLE_REQUIRED_ERROR,
    );
  }
}

async function publishNpmPackage(options) {
  validatePublishOptions(options);
  const root = options.root || REPOSITORY_ROOT;
  const remote = options.remote || DEFAULT_REMOTE;
  const repository = options.repository || DEFAULT_REPOSITORY;
  const adapters = options.adapters || createLivePublishAdapters({root, remote, repository});
  return reconcileReleasePublication({
    authorizedVersion: options.authorizedVersion,
    sha: options.sha,
    bundleDir: resolve(root, options.bundleDir),
    remote,
    root,
    packageName: options.packageName || PACKAGE_NAME,
    repository,
    dockerRepo: options.dockerRepo || DEFAULT_REPOSITORY,
    adapters,
  });
}

function parseArguments(argv) {
  const [providedCommand, ...tokens] = argv;
  const command = providedCommand || RELEASE_COMMAND.VERIFY;
  const options = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith(COMMAND_ARGUMENT.OPTION_PREFIX) ||
      index + 1 >= tokens.length) {
      throw new NpmReleaseError(
        RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID,
        `invalid argument ${token}`,
      );
    }
    options[token.slice(2)] = tokens[index + 1];
    index += 1;
  }
  return {command, options};
}

async function main() {
  const {command, options} = parseArguments(process.argv.slice(2));
  if (command === RELEASE_COMMAND.VERIFY) {
    const packed = await buildAndVerifyNpmPackage({
      gitHead: options['git-head'], outputDirectory: options.output});
    const receipt = {
      outcome: RELEASE_OUTCOME.PACKAGE_VERIFIED, name: packed.name, version: packed.version,
      filename: packed.filename, tarballPath: packed.tarballPath, size: packed.size,
      unpackedSize: packed.unpackedSize, entryCount: packed.entryCount,
      integrity: packed.integrity, tarballSha512: packed.tarballSha512, gitHead: packed.gitHead,
      journeySteps: packed.journeySteps, negativeControls: packed.negativeControls,
    };
    const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
    if (options[RECEIPT_FILE_OPTION]) {
      await mkdir(dirname(resolve(options[RECEIPT_FILE_OPTION])), {recursive: true});
      await writeFile(resolve(options[RECEIPT_FILE_OPTION]), serialized, TEXT_ENCODING);
    }
    process.stdout.write(serialized);
    return;
  }
  if (command === RELEASE_COMMAND.CHANNEL && options[VERSION_OPTION]) {
    console.log(JSON.stringify(releaseChannel(options[VERSION_OPTION]), null, 2));
    return;
  }
  if (command === RELEASE_COMMAND.PUBLISH) {
    if (options[TARBALL_OPTION]) {
      throw new NpmReleaseError(
        RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID, LEGACY_TARBALL_BYPASS_ERROR,
      );
    }
    const result = await publishNpmPackage({
      authorizedVersion: options[AUTHORIZE_OPTION],
      sha: options[SHA_OPTION],
      bundleDir: options[BUNDLE_DIR_OPTION],
      remote: options[REMOTE_OPTION],
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  throw new NpmReleaseError(RELEASE_OUTCOME.PACKAGE_MANIFEST_INVALID, CLI_USAGE);
}

const isMainModule = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMainModule) {
  main().catch((error) => {
    console.error(JSON.stringify({
      outcome: error.code || RELEASE_OUTCOME.PUBLISH_FAILED,
      message: error.message,
    }, null, 2));
    process.exitCode = 1;
  });
}

export {
  DRY_RUN_HOST_ID, NpmReleaseError, PACKAGE_NAME, RELEASE_OUTCOME,
  buildAndVerifyNpmPackage, buildInstalledDryRunInvocation, buildIsolatedConsumerEnv,
  buildNpmPackage, classifyRegistryState, describePublishMismatch, inspectTarball,
  launchInstalledRuntimeWithoutAmbientHostIdentity, normalizeRepositoryUrl,
  publishNpmPackage, releaseChannel, validatePackageStructure,
  validateWorkspaceManifest, verifyInstalledPackage, verifyTarballIdentity,
  withoutAmbientHostIdentity,
};
