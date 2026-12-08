// Read immutable local Git blobs without changing the checkout or inspecting the image.
import fs from 'node:fs';
import path from 'node:path';
import {execGit} from '../../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../../scripts/checks/git-process-environment.js';
import {measureCheckoutSourceFingerprint} from '../../../src/diagnostics/runtime-content-fingerprint.js';
import {computeContentRecordsFingerprint, FINGERPRINT_HEX_LENGTH} from
  '../../../src/diagnostics/source-fingerprint.js';
import {
  COMPARATIVE_PROFILES_BY_ID,
  COMPARATIVE_RESEARCH_PROFILE,
  researchProfileWithFormationWait,
  researchProfileWithSession,
} from './comparative-benchmark-campaign-manifest.js';
import {
  STOCK_UBUNTU_IMAGE_PROJECT,
  SUBSTRATE_KIND,
  VM_HOST_MODE,
} from './raw-observation-research-fields.js';
import {
  arrayFilter, arrayIncludes, arrayJoin, arrayMap, arrayPush, arraySome, bufferIndexOf, stringSplit,
  stringTrim,
} from './real-product-captured-intrinsics.js';
import {COMPARATIVE_TARGET} from './real-product-cluster-deployers.js';
import {deploymentFailure, DEPLOYMENT_FAILURE} from './real-product-deployment-contract.js';

export function localRevisionSourceFingerprint(root, revision) {
  const git = {cwd: root, env: gitProcessEnvironment()};
  try {
    if (!/^[a-f0-9]{7,64}$/iu.test(revision)) throw new Error('expected a Git revision SHA');
    const matches = arrayFilter(stringSplit(
      stringTrim(execGit(['rev-parse', '--disambiguate=' + revision], git).toString()), '\n'),
    Boolean);
    if (!matches.length) return null;
    if (matches.length !== 1) throw new Error('ambiguous revision');
    const commit = matches[0];
    if (stringTrim(execGit(['cat-file', '-t', commit], git).toString()) !== 'commit') {
      throw new Error('revision is not a commit');
    }
    const tree = execGit(['ls-tree', '-rz', commit + ':src'], git).toString('utf8');
    const entries = arrayFilter(arrayMap(arrayFilter(stringSplit(tree, '\0'), Boolean), (entry) => {
      const match = /^100(?:644|755) blob ([0-9a-f]+)\t([\s\S]+)$/u.exec(entry);
      if (!match) throw new Error('unsupported source tree entry');
      return {oid: match[1], relativePath: match[2]};
    }), ({relativePath}) => !arrayIncludes(stringSplit(relativePath, '/'), 'node_modules'));
    const output = execGit(['cat-file', '--batch'], {...git,
      input: arrayMap(entries, ({oid}) => oid + '\n').join('')});
    let offset = 0;
    const records = arrayMap(entries, ({oid, relativePath}) => {
      const end = bufferIndexOf(output, 10, offset);
      const [id, type, size] = stringSplit(output.toString('ascii', offset, end), ' ');
      if (id !== oid || type !== 'blob') throw new Error('incomplete revision source');
      const start = end + 1;
      const next = start + Number(size);
      if (output[next] !== 10) throw new Error('truncated revision source');
      offset = next + 1;
      return {relativePath, content: output.subarray(start, next)};
    });
    return computeContentRecordsFingerprint(records).slice(0, FINGERPRINT_HEX_LENGTH);
  } catch (error) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.IDENTITY_UNVERIFIED,
      'cannot verify requested image revision source', {revision, reason: error.message});
  }
}

const FULL_COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const PRODUCT_COMMIT_ABSENT = 'product_commit_absent';

/**
 * What a research plan declares about the product source it tests, read from the commit's
 * tree through the one fingerprint function above: the expected source fingerprint and the
 * package version of that commit. An absent commit is a typed refusal.
 * @param {string} root the repository holding the commit
 * @param {string} commit a full 40-hex commit id
 * @return {{declaredCommit: string, sourceFingerprintExpected: string, version: string}}
 */
export function productCommitProvenance(root, commit) {
  const git = {cwd: root, env: gitProcessEnvironment()};
  const fingerprint = FULL_COMMIT_PATTERN.test(commit) ?
    localRevisionSourceFingerprint(root, commit) : null;
  if (!fingerprint) {
    throw deploymentFailure(PRODUCT_COMMIT_ABSENT,
      `the product commit ${commit} is not a commit of the load generator repository`, {commit});
  }
  const version = JSON.parse(execGit(['show', `${commit}:package.json`], git).toString()).version;
  return {declaredCommit: commit, sourceFingerprintExpected: fingerprint, version};
}

const SEMVER_IMAGE_TAG_PATTERN = /:(\d+\.\d+\.\d+)$/u;
const SOURCE_FINGERPRINT_PATTERN = /^(?:sha256:[0-9a-f]{4,64}|[0-9a-f]{16,64})$/u;
const PACKAGE_JSON = 'package.json';
const UTF8 = 'utf8';

function verifyRequestedRevisionFingerprint(repoRoot, opts, lagrangeSrcFingerprint) {
  if (!opts.lagrangeRevision) return;
  const revisionFingerprint = localRevisionSourceFingerprint(repoRoot, opts.lagrangeRevision);
  const mismatch = revisionFingerprint ?
    revisionFingerprint !== lagrangeSrcFingerprint : !opts.lagrangeSrcFingerprint;
  if (!mismatch) return;
  throw deploymentFailure(DEPLOYMENT_FAILURE.IDENTITY_UNVERIFIED,
    revisionFingerprint ? 'requested image revision contradicts expected source fingerprint' :
      'external image revision requires an explicit source fingerprint',
    {revision: opts.lagrangeRevision, revisionFingerprint, lagrangeSrcFingerprint});
}

function resolveExpectedLagrangeVersion(repoRoot, opts) {
  if (opts.lagrangeVersion) return opts.lagrangeVersion;
  const tagMatch = SEMVER_IMAGE_TAG_PATTERN.exec(String(opts.lagrangeImage || ''));
  if (tagMatch) return tagMatch[1];
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, PACKAGE_JSON), UTF8));
  return pkg.version || null;
}

function isLagrangeTarget(targetId) {
  return targetId === COMPARATIVE_TARGET.LAGRANGE ||
    targetId === 'lagrange-5node-rf3' ||
    targetId === 'lagrange-7node-rf3';
}

export async function resolveCheckoutLagrangeProvenance(repoRoot, opts, manifest, product) {
  if (product) {
    return {lagrangeVersion: product.version,
      lagrangeSrcFingerprint: product.sourceFingerprintExpected,
      productCommit: product.declaredCommit};
  }
  if (!arraySome(manifest.targets, isLagrangeTarget)) {
    return {lagrangeVersion: opts.lagrangeVersion || null,
      lagrangeSrcFingerprint: opts.lagrangeSrcFingerprint || null};
  }
  const lagrangeVersion = resolveExpectedLagrangeVersion(repoRoot, opts);
  const lagrangeSrcFingerprint = opts.lagrangeSrcFingerprint ||
    await measureCheckoutSourceFingerprint(repoRoot);
  if (!lagrangeVersion || !SOURCE_FINGERPRINT_PATTERN.test(String(lagrangeSrcFingerprint || ''))) {
    throw deploymentFailure(
      DEPLOYMENT_FAILURE.IDENTITY_UNVERIFIED,
      'Lagrange campaign requires verified checkout version and source fingerprint provenance',
      {lagrangeVersion, lagrangeSrcFingerprint},
    );
  }
  verifyRequestedRevisionFingerprint(repoRoot, opts, lagrangeSrcFingerprint);
  return {lagrangeVersion, lagrangeSrcFingerprint};
}

export class UsageError extends Error {}

const RESEARCH_PROFILE = 'research';
const SCENARIO_B_RESEARCH_PROFILE = 'scenario-b-research';
const SCENARIO_B_V3_RESEARCH_PROFILE = 'scenario-b-v3-research';
const SCENARIO_B_RESEARCH_PROFILES = Object.freeze([
  SCENARIO_B_RESEARCH_PROFILE,
  SCENARIO_B_V3_RESEARCH_PROFILE,
]);
const RESEARCH_PROFILE_NAMES = Object.freeze([
  RESEARCH_PROFILE,
  SCENARIO_B_RESEARCH_PROFILE,
  SCENARIO_B_V3_RESEARCH_PROFILE,
]);

export function isResearchProfileName(profile) {
  return arrayIncludes(RESEARCH_PROFILE_NAMES, profile);
}

function resolveResearchBaseProfile(opts) {
  return opts.profileOverride ?? COMPARATIVE_PROFILES_BY_ID[opts.profile] ??
    COMPARATIVE_RESEARCH_PROFILE;
}
const GCP_TARGET = 'gcp';
const COMMA = ',';
const EMPTY = '';
const VM_HOST_MODES = Object.freeze([VM_HOST_MODE.STANDARD, VM_HOST_MODE.PREPARED]);
const GCP_IMAGE_TOKEN_RE = /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/u;
const GCP_PROJECT_TOKEN_RE = /^[a-z]([-a-z0-9.:]{0,61}[a-z0-9])?$/u;
const GCP_IMAGE_ID_RE = /^[0-9]+$/u;
const VM_FLAGS = Object.freeze([
  ['--vm-image-family', 'vmImageFamily'],
  ['--vm-image-project', 'vmImageProject'],
  ['--vm-boot-disk-size', 'vmBootDiskSize'],
  ['--vm-boot-disk-type', 'vmBootDiskType'],
  ['--vm-firewall-allow', 'vmFirewallAllow'],
]);
const PREPARED_VM_FLAGS = Object.freeze([
  ['--vm-image-name', 'vmImageName'],
  ['--vm-image-id', 'vmImageId'],
  ['--vm-image-project', 'vmImageProject'],
  ['--vm-boot-disk-size', 'vmBootDiskSize'],
  ['--vm-boot-disk-type', 'vmBootDiskType'],
  ['--vm-firewall-allow', 'vmFirewallAllow'],
]);

function parseCommaList(text) {
  return arrayFilter(arrayMap(stringSplit(String(text || EMPTY), COMMA),
    (part) => stringTrim(part)), Boolean);
}

function parseOptionalNumberFlag(raw) {
  if (raw === EMPTY || raw === null || raw === undefined) return undefined;
  const trimmed = stringTrim(String(raw));
  return trimmed === EMPTY ? Number.NaN : Number(trimmed);
}

const SWEEP_POINT_W_RE = /^w(\d+)@(\d+(?:\.\d+)?)x(\d+)$/iu;
const SWEEP_POINT_COLON_RE = /^(\d+):(\d+(?:\.\d+)?):(\d+)$/u;

function parseSingleSweepPointToken(token, index) {
  const match = SWEEP_POINT_W_RE.exec(token) || SWEEP_POINT_COLON_RE.exec(token);
  if (!match) {
    throw new UsageError(
      `--sweep-points[${index}]: expected w<workers>@<rate>x<decisions> or ` +
        `<workers>:<rate>:<decisions>, got ${JSON.stringify(token)}`,
    );
  }
  const workers = Number(match[1]);
  const offeredRatePerSec = Number(match[2]);
  const scheduledDecisions = Number(match[3]);
  if (!Number.isSafeInteger(workers) || workers < 1) {
    throw new UsageError(`--sweep-points[${index}]: workers must be >= 1, got ${token}`);
  }
  if (!Number.isFinite(offeredRatePerSec) || offeredRatePerSec <= 0) {
    throw new UsageError(`--sweep-points[${index}]: offered rate must be > 0, got ${token}`);
  }
  if (!Number.isSafeInteger(scheduledDecisions) || scheduledDecisions < 1 ||
      scheduledDecisions % workers !== 0) {
    throw new UsageError(
      `--sweep-points[${index}]: scheduled decisions (${scheduledDecisions}) must be a positive ` +
        `multiple of workers (${workers}) in ${token}`,
    );
  }
  return {workers, offeredRatePerSec, scheduledDecisions};
}

function parseSweepPointsCliFlag(raw) {
  if (raw === EMPTY || raw === null || raw === undefined) return undefined;
  const tokens = parseCommaList(raw);
  if (tokens.length === 0) {
    throw new UsageError('--sweep-points: requires at least one measurement point');
  }
  return arrayMap(tokens, (token, index) => parseSingleSweepPointToken(token, index));
}

function hasResearchSessionOrLoadFlags(opts) {
  return arraySome([
    opts.trialsRaw,
    opts.strategiesRaw,
    opts.sweepPointsRaw,
    opts.datasetProfileRaw,
    opts.sloP99MsRaw,
    opts.offeredRateRaw,
    opts.workersRaw,
    opts.measuredOperationsRaw,
    opts.measurementOpsPerWorkerRaw,
    opts.warmupOpsPerWorkerRaw,
  ], (val) => val !== EMPTY && val !== undefined);
}

function applyFormationWaitCliFlag(opts) {
  if (opts.formationWaitRaw === EMPTY) return;
  try {
    opts.profileOverride = researchProfileWithFormationWait(
      resolveResearchBaseProfile(opts),
      Number(opts.formationWaitRaw),
    );
  } catch (error) {
    throw new UsageError(`--formation-wait-seconds: ${error.message}`);
  }
}

function resolveCliDatasetProfileId(opts) {
  const hasDatasetProfile = opts.datasetProfileRaw !== EMPTY &&
    opts.datasetProfileRaw !== undefined;
  if (!hasDatasetProfile) return undefined;
  if (opts.profile !== SCENARIO_B_V3_RESEARCH_PROFILE) {
    throw new UsageError(
      '--dataset-profile is only supported with --profile scenario-b-v3-research',
    );
  }
  return stringTrim(String(opts.datasetProfileRaw));
}

function resolveCliSweepPoints(opts) {
  const hasSweepPoints = opts.sweepPointsRaw !== EMPTY && opts.sweepPointsRaw !== undefined;
  if (!hasSweepPoints) return undefined;
  if (!arrayIncludes(SCENARIO_B_RESEARCH_PROFILES, opts.profile)) {
    throw new UsageError(
      '--sweep-points is only supported with --profile scenario-b-research ' +
        'or --profile scenario-b-v3-research',
    );
  }
  return parseSweepPointsCliFlag(opts.sweepPointsRaw);
}

function applyResearchSessionCliFlags(opts) {
  applyFormationWaitCliFlag(opts);
  if (!hasResearchSessionOrLoadFlags(opts)) return;
  const strategies = opts.strategiesRaw !== EMPTY ? parseCommaList(opts.strategiesRaw) : undefined;
  if (opts.strategiesRaw !== EMPTY && strategies.length === 0) {
    throw new UsageError('--strategies: requires at least one strategy identifier');
  }
  const sweepPoints = resolveCliSweepPoints(opts);
  const datasetProfileId = resolveCliDatasetProfileId(opts);
  try {
    opts.profileOverride = researchProfileWithSession(
      resolveResearchBaseProfile(opts),
      {
        trials: parseOptionalNumberFlag(opts.trialsRaw),
        strategies,
        sweepPoints,
        datasetProfileId,
        sloP99Ms: parseOptionalNumberFlag(opts.sloP99MsRaw),
        offeredRatePerSec: parseOptionalNumberFlag(opts.offeredRateRaw),
        workers: parseOptionalNumberFlag(opts.workersRaw),
        measuredOperations: parseOptionalNumberFlag(opts.measuredOperationsRaw),
        measurementOperationsPerWorker: parseOptionalNumberFlag(opts.measurementOpsPerWorkerRaw),
        warmupOperationsPerWorker: parseOptionalNumberFlag(opts.warmupOpsPerWorkerRaw),
      },
    );
  } catch (error) {
    throw new UsageError(`research session/load options: ${error.message}`);
  }
}

function hasResearchOnlyFlags(opts) {
  return Boolean(opts.substrate || opts.singleHostName || opts.formationWaitRaw ||
    opts.productCommit || hasResearchSessionOrLoadFlags(opts));
}

function assertNoConflictingProductExpectations(opts) {
  if (opts.productCommit && (opts.lagrangeVersion || opts.lagrangeRevision ||
      opts.lagrangeSrcFingerprint)) {
    throw new UsageError('--product-commit is the one source of the expected version, revision ' +
      'and source fingerprint: not with --lagrange-version, --lagrange-revision or ' +
      '--lagrange-src-fingerprint');
  }
}

export function validateSubstrateOptions(opts) {
  if (!isResearchProfileName(opts.profile)) {
    if (hasResearchOnlyFlags(opts)) {
      throw new UsageError('--substrate, --single-host, --formation-wait-seconds, ' +
        '--product-commit, --trials and --strategies are only for --profile research, ' +
        '--profile scenario-b-research or --profile scenario-b-v3-research');
    }
    return;
  }
  assertNoConflictingProductExpectations(opts);
  const gcp = opts.executionTarget === GCP_TARGET;
  const rung = opts.substrate || (gcp ? SUBSTRATE_KIND.GCP : SUBSTRATE_KIND.MULTI_HOST);
  const allowed = gcp ? [SUBSTRATE_KIND.GCP] : [SUBSTRATE_KIND.MULTI_HOST,
    SUBSTRATE_KIND.SINGLE_HOST];
  if (!arrayIncludes(allowed, rung)) {
    throw new UsageError(`--substrate ${rung} is not a substrate of --execution-target ` +
      `${opts.executionTarget} (${arrayJoin(allowed, ', ')})`);
  }
  if ((rung === SUBSTRATE_KIND.SINGLE_HOST) !== Boolean(opts.singleHostName)) {
    throw new UsageError('--single-host <name> goes with --substrate lab-single-host, and only ' +
      'with it');
  }
  opts.substrate = rung;
  applyResearchSessionCliFlags(opts);
}

function validateVmHostModeFlag(hostMode) {
  if (hostMode && !arrayIncludes(VM_HOST_MODES, hostMode)) {
    throw new UsageError(
      `--vm-host-mode must be ${arrayJoin(VM_HOST_MODES, ' or ')}, got ${JSON.stringify(hostMode)}`,
    );
  }
}

function validatePreparedVmImageIdentity(opts) {
  const missing = [];
  if (!opts.vmImageName) arrayPush(missing, '--vm-image-name');
  if (!opts.vmImageId) arrayPush(missing, '--vm-image-id');
  if (!opts.vmImageProject) arrayPush(missing, '--vm-image-project');
  if (missing.length > 0) {
    throw new UsageError(`--vm-host-mode prepared requires ${arrayJoin(missing, ', ')}`);
  }
  if (opts.vmImageProject === STOCK_UBUNTU_IMAGE_PROJECT) {
    throw new UsageError(
      `--vm-host-mode prepared refuses stock OS project ${STOCK_UBUNTU_IMAGE_PROJECT}`,
    );
  }
}

function assertValidVmToken(value, pattern, flag, description) {
  if (value && !pattern.test(value)) {
    throw new UsageError(`${flag} must be ${description}, got ${JSON.stringify(value)}`);
  }
}

function validateVmImageTokenFormats(opts) {
  assertValidVmToken(opts.vmImageName, GCP_IMAGE_TOKEN_RE, '--vm-image-name', 'a valid GCP image name');
  assertValidVmToken(opts.vmImageId, GCP_IMAGE_ID_RE, '--vm-image-id', 'a numeric GCP image id');
  const strictProjectAndFamily = opts.vmHostMode === VM_HOST_MODE.PREPARED ||
    Boolean(opts.vmImageName || opts.vmImageId);
  if (!strictProjectAndFamily) return;
  assertValidVmToken(opts.vmImageProject, GCP_PROJECT_TOKEN_RE, '--vm-image-project',
    'a valid GCP project id');
  assertValidVmToken(opts.vmImageFamily, GCP_IMAGE_TOKEN_RE, '--vm-image-family',
    'a valid GCP image family');
}

function assertExactImageIdentityPair(opts) {
  const hasName = Boolean(opts.vmImageName);
  const hasId = Boolean(opts.vmImageId);
  if (hasName !== hasId) {
    throw new UsageError(
      '--vm-image-name and --vm-image-id must be given together with --vm-image-project',
    );
  }
  if ((hasName || hasId) && !opts.vmImageProject) {
    throw new UsageError('--vm-image-name and --vm-image-id require --vm-image-project');
  }
}

function assertUnmodedFamilyProjectPair(opts) {
  if (opts.vmHostMode || opts.vmImageName || opts.vmImageId) return;
  if (Boolean(opts.vmImageFamily) !== Boolean(opts.vmImageProject)) {
    throw new UsageError(
      '--vm-image-family and --vm-image-project name one image together; set both or neither',
    );
  }
}

function validateStandardVmImagePairing(opts, enforceFamilyProjectPair) {
  if (opts.vmHostMode !== VM_HOST_MODE.PREPARED && (opts.vmImageName || opts.vmImageId)) {
    throw new UsageError('--vm-image-name and --vm-image-id require --vm-host-mode prepared');
  }
  if (opts.vmHostMode === VM_HOST_MODE.STANDARD) {
    if (enforceFamilyProjectPair && (!opts.vmImageFamily || !opts.vmImageProject)) {
      throw new UsageError(
        '--vm-host-mode standard requires --vm-image-family and --vm-image-project',
      );
    }
    return;
  }
  if (enforceFamilyProjectPair) assertUnmodedFamilyProjectPair(opts);
}

export function validateVmImageOptions(opts, {enforceFamilyProjectPair = true} = {}) {
  const hostMode = opts.vmHostMode || EMPTY;
  validateVmHostModeFlag(hostMode);
  const hasPreparedFlags = arraySome([hostMode, opts.vmImageName, opts.vmImageId], Boolean);
  if (hasPreparedFlags && opts.executionTarget !== GCP_TARGET) {
    throw new UsageError(
      '--vm-host-mode, --vm-image-name and --vm-image-id are only for --execution-target gcp',
    );
  }
  assertExactImageIdentityPair(opts);
  if (hostMode === VM_HOST_MODE.PREPARED) validatePreparedVmImageIdentity(opts);
  validateStandardVmImagePairing(opts, enforceFamilyProjectPair);
  validateVmImageTokenFormats(opts);
}

export function validateProvisionOptions(opts) {
  if (opts.executionTarget !== GCP_TARGET) {
    throw new UsageError('--provision is only for --execution-target gcp (lab hosts are ' +
      'provisioned through the lab controller)');
  }
  if (opts.dryRun) throw new UsageError('--provision and --dry-run are separate invocations');
  validateVmHostModeFlag(opts.vmHostMode || EMPTY);
  const requiredFlags = opts.vmHostMode === VM_HOST_MODE.PREPARED ? PREPARED_VM_FLAGS : VM_FLAGS;
  const missing = arrayMap(
    arrayFilter(requiredFlags, ([, key]) => !opts[key]),
    ([flag]) => flag,
  );
  if (missing.length > 0) {
    throw new UsageError(`--provision needs ${arrayJoin(missing, ', ')} (how the hosts were ` +
      'created, as the create step printed), recorded for every host');
  }
  validateVmImageOptions(opts, {enforceFamilyProjectPair: false});
  if (!path.isAbsolute(opts.clientCheckout)) {
    throw new UsageError('--provision needs --client-checkout <absolute path> on the load ' +
      'generator');
  }
}
