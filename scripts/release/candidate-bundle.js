/**
 * Single-pass deterministic release candidate preparation and strict
 * byte-verification loader.
 *
 * Pre-tag `prepare` builds and qualifies every release artifact once using a
 * commit-anchored `BUILD_DATE`, writes `dist/release-candidate/artifact-manifest.json`
 * (`lagrange-release-artifact-report/v1`), and computes `bundleSha256`.
 *
 * Post-tag `publish` reloads the exact qualified bundle cited by
 * `release-artifact-v1`, re-hashes every byte on disk, loads the archived
 * Docker image and verifies its OCI `Id` and `RootFS` digest, and fails closed
 * on any missing or drifted byte with zero silent rebuild fallback.
 */

import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import {createGzip} from 'node:zlib';

import {refuseUnderProbe} from '../../src/test-helpers/probe-guard.js';
import {execGit} from '../checks/git-invocation.js';
import {
  OUTCOME as PROOF_OUTCOME,
  PROOF,
  defaultProducer,
  describeCandidate,
  recordProof,
  resolveProof,
} from '../proof-authority.js';
import {releaseChannel} from './channel-ordering.js';
import {
  ARTIFACT_REPORT_SCHEMA,
  artifactReportProblems,
  computeBundleDigest,
} from './artifact-proof-validator.js';

const CFG = Object.freeze({
  ENCODING: 'utf8', JSON_INDENT: 2, NL: '\n', SPACE: ' ', COMMA_SPACE: ', ',
  SHA256: 'sha256', SHA512: 'sha512', HEX: 'hex', BASE64: 'base64',
  SHA256_PREFIX: 'sha256:', SHA512_PREFIX: 'sha512-', SHORT_DIGEST_LEN: 12,
  DEFAULT_REMOTE: 'origin', DEFAULT_DOCKER_IMAGE: 'docker.io/psvensson/lagrange',
  DEFAULT_STAGE_DIR: 'dist/release-candidate', DEFAULT_RUN_ID: 'local',
  PLATFORM: 'linux/amd64', MAX_OUTPUT_BYTES: 32 * 1024 * 1024,
  PACKAGE_JSON: 'package.json', CHART_SOURCE_DIR: 'charts/lagrange-node', DIST_DIR: 'dist',
  WIN32: 'win32', NPM_WIN: 'npm.cmd', NPM_POSIX: 'npm', DOCKER_BIN: 'docker', HELM_BIN: 'helm',
  RELEASE_NOTES_SCRIPT: 'scripts/release-notes.js',
  RELEASE_NPM_SCRIPT: 'scripts/release-npm-package.js',
  RELEASE_DOCKER_SMOKE_SCRIPT: 'scripts/release-docker-smoke.js',
  CHECKSUM_SEP: '  ', ARTIFACT_PREFIX: 'release-candidate', NAME_SEP: '-',
  DOCKER_ARCHIVE_PREFIX: 'docker-image-', DOCKER_ARCHIVE_SUFFIX: '.tar.gz',
  NPM_TARBALL_PREFIX: 'npm/lagrange-server-', HELM_CHART_PREFIX: 'lagrange-node-',
  TARBALL_SUFFIX: '.tgz', BUILD_DATE_FMT: '--format=%cI', ERR_NAME: 'CandidateBundleError',
  STDIO_IGNORE: 'ignore', STDIO_PIPE: 'pipe', EVENT_DATA: 'data', EVENT_ERROR: 'error',
  EVENT_CLOSE: 'close', DOT: '.',
});

const NPM_BIN = process.platform === CFG.WIN32 ? CFG.NPM_WIN : CFG.NPM_POSIX;
const NODE_BIN = process.execPath;
const CHECKSUM_LINE_PATTERN = /^([0-9a-f]{64})\s{2}(.+)$/u;

const CMD = Object.freeze({
  GIT_SHOW: 'show', GIT_SILENT: '-s',
  DOCKER_SAVE: 'save', DOCKER_LOAD: 'load', DOCKER_LOAD_INPUT: '-i',
  DOCKER_IMAGE: 'image', DOCKER_INSPECT: 'inspect',
  DOCKER_BUILDX: 'buildx', DOCKER_BUILD: 'build', DOCKER_FLAG_LOAD: '--load',
  DOCKER_FLAG_PROVENANCE_FALSE: '--provenance=false', DOCKER_FLAG_SBOM_FALSE: '--sbom=false',
  DOCKER_FLAG_PLATFORM: '--platform', DOCKER_FLAG_TAG: '--tag',
  DOCKER_FLAG_BUILD_ARG: '--build-arg',
  NOTES_MODE: '--mode', NOTES_CHECK: 'check', NOTES_RENDER: 'notes', NOTES_OVERVIEW: 'overview',
  FLAG_VERSION: '--version', FLAG_OUTPUT: '--output', FLAG_GIT_HEAD: '--git-head',
  FLAG_RECEIPT_FILE: '--receipt-file', FLAG_IMAGE: '--image', FLAG_REVISION: '--revision',
  FLAG_JSON: '--json', MODE_LOCAL: 'local',
  NPM_VERIFY: 'verify', NPM_RUN: 'run', BUILD_BUNDLE: 'build:bundle', BUILD_SEA: 'build:sea',
  HELM_PACKAGE: 'package', HELM_DEST: '--destination',
});

const DIGEST_LABEL = Object.freeze({
  NPM_SHA512: 'npm tarball sha512', NPM_SHA256: 'npm tarball sha256',
  LAGRANGE: 'lagrange binary', LAGRANGE_CLI: 'lagrange-cli binary',
  HELM_CHART: 'helm chart', SHA256SUMS: 'SHA256SUMS',
  DOCKER_ARCHIVE: 'docker archive', RELEASE_NOTES: 'release notes',
  DOCKERHUB_OVERVIEW: 'dockerhub overview', MANIFEST_BUNDLE: 'manifest bundleSha256',
  MANIFEST_COMPUTED_BUNDLE: 'manifest computed bundleSha256',
  COMPUTED_BUNDLE: 'computed bundleSha256',
});

const MANIFEST_FIELD = Object.freeze({
  SCHEMA: 'schema', CANDIDATE_SHA: 'candidate.sha', CANDIDATE_TREE: 'candidate.tree',
  CANDIDATE_CLEAN: 'candidate.clean', VERSION: 'version', CHANNEL: 'channel',
  DIST_TAG: 'distTag', PRERELEASE: 'prerelease', BUNDLE_RUN_ID: 'bundle.runId',
  BUNDLE_ARTIFACT_NAME: 'bundle.artifactName',
});

const MSG = Object.freeze({
  ROOTFS_EMPTY: 'Docker image RootFS.Layers must be non-empty',
  CLEAN_CHECKOUT_REQUIRED: 'prepare requires a clean checkout of a valid commit SHA',
  PROOF_SUMMARY_INVALID: 'release-artifact-v1 receipt does not carry a valid artifact summary',
  ARTIFACT_STORE_UNWIRED:
    'release-artifact-v1 is proven but no artifactStore.download is wired to verify retained bytes',
  PROBE_PREPARE: 'release candidate preparation',
  PROBE_LOAD: 'release Docker image load',
});

const BUNDLE_FILE = Object.freeze({
  MANIFEST: 'artifact-manifest.json',
  RELEASE_NOTES: 'release-notes.md',
  DOCKERHUB_OVERVIEW: 'DOCKERHUB.md',
  SHA256SUMS: 'SHA256SUMS',
  LAGRANGE_BIN: 'lagrange',
  LAGRANGE_CLI_BIN: 'lagrange-cli',
  NPM_DIR: 'npm',
  NPM_RECEIPT: '.npm-candidate-receipt.json',
});

const BUNDLE_ERROR = Object.freeze({
  ARTIFACT_BYTES_UNAVAILABLE: 'ARTIFACT_BYTES_UNAVAILABLE',
  ARTIFACT_DIGEST_MISMATCH: 'ARTIFACT_DIGEST_MISMATCH',
  DOCKER_IDENTITY_MISMATCH: 'DOCKER_IDENTITY_MISMATCH',
  PREPARE_FAILED: 'PREPARE_FAILED',
  PROOF_UNAVAILABLE: 'PROOF_UNAVAILABLE',
});

const PREPARE_OUTCOME = Object.freeze({
  PREPARED: 'PREPARED',
  PREPARED_REUSED: 'PREPARED_REUSED',
});

class CandidateBundleError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = CFG.ERR_NAME;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function sha256Buffer(buffer) {
  const hex = createHash(CFG.SHA256).update(buffer).digest(CFG.HEX);
  return `${CFG.SHA256_PREFIX}${hex}`;
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

function sha512IntegrityFile(filePath) {
  const digest = createHash(CFG.SHA512)
    .update(fs.readFileSync(filePath))
    .digest(CFG.BASE64);
  return `${CFG.SHA512_PREFIX}${digest}`;
}

function computeRootFsDigest(layers) {
  if (!Array.isArray(layers) || layers.length === 0) {
    throw new CandidateBundleError(BUNDLE_ERROR.DOCKER_IDENTITY_MISMATCH, MSG.ROOTFS_EMPTY);
  }
  const body = layers.join(CFG.NL);
  const hex = createHash(CFG.SHA256).update(body).digest(CFG.HEX);
  return `${CFG.SHA256_PREFIX}${hex}`;
}

function candidateAssetSpec(version) {
  return {
    npmTarball: `${CFG.NPM_TARBALL_PREFIX}${version}${CFG.TARBALL_SUFFIX}`,
    lagrange: BUNDLE_FILE.LAGRANGE_BIN,
    lagrangeCli: BUNDLE_FILE.LAGRANGE_CLI_BIN,
    helmChart: `${CFG.HELM_CHART_PREFIX}${version}${CFG.TARBALL_SUFFIX}`,
    sha256sums: BUNDLE_FILE.SHA256SUMS,
    dockerArchive: `${CFG.DOCKER_ARCHIVE_PREFIX}${version}${CFG.DOCKER_ARCHIVE_SUFFIX}`,
    releaseNotes: BUNDLE_FILE.RELEASE_NOTES,
    dockerhubOverview: BUNDLE_FILE.DOCKERHUB_OVERVIEW,
  };
}

function artifactBundleName(sha, bundleSha256) {
  const hex = String(bundleSha256 || '').replace(CFG.SHA256_PREFIX, '');
  const shortDigest = hex.slice(0, CFG.SHORT_DIGEST_LEN);
  return `${CFG.ARTIFACT_PREFIX}${CFG.NAME_SEP}${sha}${CFG.NAME_SEP}${shortDigest}`;
}

function buildSha256SumsContent(entries) {
  const lines = entries.map(({file, sha256}) =>
    `${sha256.replace(CFG.SHA256_PREFIX, '')}${CFG.CHECKSUM_SEP}${file}`);
  return `${lines.join(CFG.NL)}${CFG.NL}`;
}

function parseSha256Sums(content) {
  const lines = String(content || '').split(CFG.NL).map((line) => line.trim()).filter(Boolean);
  const parsed = [];
  for (const line of lines) {
    const match = CHECKSUM_LINE_PATTERN.exec(line);
    if (!match) {
      throw new CandidateBundleError(
        BUNDLE_ERROR.ARTIFACT_DIGEST_MISMATCH,
        `malformed SHA256SUMS line: ${line}`,
      );
    }
    parsed.push({sha256: `${CFG.SHA256_PREFIX}${match[1]}`, file: match[2]});
  }
  return parsed;
}

function runSyncChecked(command, args, {cwd, env} = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: env || process.env,
    encoding: CFG.ENCODING,
    maxBuffer: CFG.MAX_OUTPUT_BYTES,
  });
  if (result.status !== 0) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.PREPARE_FAILED,
      `${command} ${args.join(CFG.SPACE)} failed (${result.status}): ` +
        `${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

function commitTimestamp(root, sha) {
  return execGit([CMD.GIT_SHOW, CMD.GIT_SILENT, CFG.BUILD_DATE_FMT, sha], {cwd: root})
    .toString(CFG.ENCODING)
    .trim();
}

async function saveDockerArchive(imageRef, archivePath) {
  const child = spawn(CFG.DOCKER_BIN, [CMD.DOCKER_SAVE, imageRef], {
    stdio: [CFG.STDIO_IGNORE, CFG.STDIO_PIPE, CFG.STDIO_PIPE],
  });
  let stderr = '';
  child.stderr.on(CFG.EVENT_DATA, (chunk) => {
    stderr += chunk.toString(CFG.ENCODING);
  });
  const exitPromise = new Promise((resolveExit, rejectExit) => {
    child.on(CFG.EVENT_ERROR, rejectExit);
    child.on(CFG.EVENT_CLOSE, (code) => resolveExit(code));
  });
  await pipeline(child.stdout, createGzip(), fs.createWriteStream(archivePath));
  const exitCode = await exitPromise;
  if (exitCode !== 0) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.PREPARE_FAILED,
      `docker save ${imageRef} failed (${exitCode}): ${stderr}`,
    );
  }
}

function defaultDockerLoader() {
  return {
    loadArchive(archivePath) {
      runSyncChecked(CFG.DOCKER_BIN, [CMD.DOCKER_LOAD, CMD.DOCKER_LOAD_INPUT, archivePath]);
    },
    inspectImage(imageRef) {
      const stdout = runSyncChecked(
        CFG.DOCKER_BIN, [CMD.DOCKER_IMAGE, CMD.DOCKER_INSPECT, imageRef],
      );
      const parsed = JSON.parse(stdout);
      if (!Array.isArray(parsed) || parsed.length !== 1) {
        throw new CandidateBundleError(
          BUNDLE_ERROR.DOCKER_IDENTITY_MISMATCH,
          `docker image inspect did not return one object for ${imageRef}`,
        );
      }
      return parsed[0];
    },
  };
}

function defaultBuildSteps({root, stageDir, version, sha, buildDate, dockerImage}) {
  const spec = candidateAssetSpec(version);
  const imageRef = `${dockerImage}:${version}`;
  return {
    renderNotes() {
      const notesArgs = (mode) => [
        CFG.RELEASE_NOTES_SCRIPT, CMD.NOTES_MODE, mode, CMD.FLAG_VERSION, version,
      ];
      runSyncChecked(NODE_BIN, notesArgs(CMD.NOTES_CHECK), {cwd: root});
      const notes = runSyncChecked(NODE_BIN, notesArgs(CMD.NOTES_RENDER), {cwd: root});
      const overview = runSyncChecked(NODE_BIN, notesArgs(CMD.NOTES_OVERVIEW), {cwd: root});
      fs.writeFileSync(path.join(stageDir, spec.releaseNotes), notes, CFG.ENCODING);
      fs.writeFileSync(path.join(stageDir, spec.dockerhubOverview), overview, CFG.ENCODING);
    },
    buildNpm() {
      const npmOut = path.join(stageDir, BUNDLE_FILE.NPM_DIR);
      fs.mkdirSync(npmOut, {recursive: true});
      const receiptPath = path.join(stageDir, BUNDLE_FILE.NPM_RECEIPT);
      runSyncChecked(NODE_BIN, [
        CFG.RELEASE_NPM_SCRIPT, CMD.NPM_VERIFY, CMD.FLAG_OUTPUT, npmOut,
        CMD.FLAG_GIT_HEAD, sha, CMD.FLAG_RECEIPT_FILE, receiptPath,
      ], {cwd: root});
      fs.rmSync(receiptPath, {force: true});
    },
    buildSea() {
      runSyncChecked(NPM_BIN, [CMD.NPM_RUN, CMD.BUILD_BUNDLE], {cwd: root});
      runSyncChecked(NPM_BIN, [CMD.NPM_RUN, CMD.BUILD_SEA], {cwd: root});
      fs.copyFileSync(
        path.join(root, CFG.DIST_DIR, spec.lagrange), path.join(stageDir, spec.lagrange),
      );
      fs.copyFileSync(
        path.join(root, CFG.DIST_DIR, spec.lagrangeCli), path.join(stageDir, spec.lagrangeCli),
      );
    },
    buildHelm() {
      runSyncChecked(
        CFG.HELM_BIN, [CMD.HELM_PACKAGE, CFG.CHART_SOURCE_DIR, CMD.HELM_DEST, stageDir],
        {cwd: root},
      );
    },
    async buildAndQualifyDocker() {
      runSyncChecked(CFG.DOCKER_BIN, [
        CMD.DOCKER_BUILDX, CMD.DOCKER_BUILD, CMD.DOCKER_FLAG_LOAD,
        CMD.DOCKER_FLAG_PROVENANCE_FALSE, CMD.DOCKER_FLAG_SBOM_FALSE,
        CMD.DOCKER_FLAG_PLATFORM, CFG.PLATFORM, CMD.DOCKER_FLAG_TAG, imageRef,
        CMD.DOCKER_FLAG_BUILD_ARG, `VERSION=${version}`,
        CMD.DOCKER_FLAG_BUILD_ARG, `VCS_REF=${sha}`,
        CMD.DOCKER_FLAG_BUILD_ARG, `BUILD_DATE=${buildDate}`,
        CFG.DOT,
      ], {cwd: root});
      const smokeOut = runSyncChecked(NODE_BIN, [
        CFG.RELEASE_DOCKER_SMOKE_SCRIPT, CMD.FLAG_IMAGE, imageRef, CMD.FLAG_VERSION, version,
        CMD.FLAG_REVISION, sha, CMD.NOTES_MODE, CMD.MODE_LOCAL, CMD.FLAG_JSON,
      ], {cwd: root});
      const smokeReceipt = JSON.parse(smokeOut);
      const imageId = smokeReceipt?.artifactIdentity?.imageId;
      const rootFsDigest = smokeReceipt?.artifactIdentity?.rootFsDigest;
      await saveDockerArchive(imageRef, path.join(stageDir, spec.dockerArchive));
      return {imageRef, imageId, rootFsDigest};
    },
  };
}

function hashStagedArtifacts({stageDir, version, dockerIdentity}) {
  const spec = candidateAssetSpec(version);
  const lagrangeSha256 = sha256File(path.join(stageDir, spec.lagrange));
  const lagrangeCliSha256 = sha256File(path.join(stageDir, spec.lagrangeCli));
  const helmSha256 = sha256File(path.join(stageDir, spec.helmChart));
  const npmFile = path.join(stageDir, spec.npmTarball);
  const npmSha256 = sha256File(npmFile);
  const npmSha512 = sha512IntegrityFile(npmFile);

  const sumsEntries = [
    {file: spec.lagrange, sha256: lagrangeSha256},
    {file: spec.lagrangeCli, sha256: lagrangeCliSha256},
    {file: spec.helmChart, sha256: helmSha256},
    {file: spec.npmTarball, sha256: npmSha256},
  ];
  const sumsPath = path.join(stageDir, spec.sha256sums);
  fs.writeFileSync(sumsPath, buildSha256SumsContent(sumsEntries), CFG.ENCODING);

  return {
    npmTarball: {file: spec.npmTarball, sha512: npmSha512, sha256: npmSha256},
    seaBinaries: {
      lagrange: {file: spec.lagrange, sha256: lagrangeSha256},
      lagrangeCli: {file: spec.lagrangeCli, sha256: lagrangeCliSha256},
    },
    helmChart: {file: spec.helmChart, sha256: helmSha256},
    sha256sums: {file: spec.sha256sums, sha256: sha256File(sumsPath)},
    dockerImage: {
      imageRef: dockerIdentity.imageRef,
      archiveFile: spec.dockerArchive,
      archiveSha256: sha256File(path.join(stageDir, spec.dockerArchive)),
      imageId: dockerIdentity.imageId,
      rootFsDigest: dockerIdentity.rootFsDigest,
    },
    notes: {
      releaseNotesFile: spec.releaseNotes,
      releaseNotesSha256: sha256File(path.join(stageDir, spec.releaseNotes)),
      dockerhubOverviewFile: spec.dockerhubOverview,
      dockerhubOverviewSha256: sha256File(path.join(stageDir, spec.dockerhubOverview)),
    },
  };
}

function buildArtifactManifest({
  candidate, version, channelInfo, producer, runId, artifactName, artifacts,
}) {
  const bundleSha256 = computeBundleDigest({sha: candidate.sha, version, artifacts});
  const resolvedArtifactName = artifactName || artifactBundleName(candidate.sha, bundleSha256);
  return {
    schema: ARTIFACT_REPORT_SCHEMA,
    candidate: {sha: candidate.sha, tree: candidate.tree, clean: candidate.clean === true},
    version,
    channel: channelInfo.channel,
    distTag: channelInfo.distTag,
    prerelease: channelInfo.prerelease,
    producer,
    bundle: {
      bundleSha256,
      runId: String(runId || CFG.DEFAULT_RUN_ID),
      artifactName: resolvedArtifactName,
    },
    artifacts,
  };
}

function resolveProvenArtifactSummary(resolved) {
  if (resolved.outcome === PROOF_OUTCOME.UNAVAILABLE) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.PROOF_UNAVAILABLE,
      `artifact proof authority unavailable: ${resolved.because}`,
    );
  }
  if (resolved.outcome !== PROOF_OUTCOME.PROVEN) return null;
  const summary = resolved.receipt && resolved.receipt.execution &&
    resolved.receipt.execution.summary;
  if (!summary || !summary.bundle || !summary.bundle.bundleSha256 || !summary.artifacts) {
    throw new CandidateBundleError(BUNDLE_ERROR.PROOF_UNAVAILABLE, MSG.PROOF_SUMMARY_INVALID);
  }
  return summary;
}

async function tryReuseExistingArtifactProof({
  sha, remote, root, stageDir, proofAuthority, artifactStore,
}) {
  const resolved = proofAuthority.resolve({
    proofId: PROOF.RELEASE_ARTIFACT, sha, remote, cwd: root,
  });
  const summary = resolveProvenArtifactSummary(resolved);
  if (!summary) return null;
  if (!artifactStore || typeof artifactStore.download !== 'function') {
    throw new CandidateBundleError(
      BUNDLE_ERROR.ARTIFACT_BYTES_UNAVAILABLE, MSG.ARTIFACT_STORE_UNWIRED,
    );
  }
  const downloaded = await artifactStore.download({
    runId: summary.bundle.runId, artifactName: summary.bundle.artifactName,
    destDir: stageDir, receipt: resolved.receipt, objectSha: resolved.objectSha,
  });
  const bundleDir = (downloaded && downloaded.bundleDir) || stageDir;
  if (!bundleDir || !fs.existsSync(bundleDir)) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.ARTIFACT_BYTES_UNAVAILABLE,
      `downloaded candidate bundle directory is unavailable: ${String(bundleDir || '')}`,
    );
  }
  verifyCandidateBundleOnDisk({
    bundleDir,
    artifactProofReceipt: resolved.receipt,
    expectedSha: sha,
  });
  return {
    outcome: PREPARE_OUTCOME.PREPARED_REUSED, reused: true, sha, version: summary.version,
    bundleSha256: summary.bundle.bundleSha256, artifactName: summary.bundle.artifactName,
    runId: summary.bundle.runId, proofObjectSha: resolved.objectSha, manifest: summary,
  };
}

function readPackageVersion(root) {
  const raw = fs.readFileSync(path.join(root, CFG.PACKAGE_JSON), CFG.ENCODING);
  return String(JSON.parse(raw).version || '');
}

function defaultPrepareOptions(root) {
  return {
    root,
    stageDir: path.resolve(root, CFG.DEFAULT_STAGE_DIR),
    remote: CFG.DEFAULT_REMOTE,
    dockerImage: CFG.DEFAULT_DOCKER_IMAGE,
    runId: process.env.GITHUB_RUN_ID || CFG.DEFAULT_RUN_ID,
    artifactName: null,
    recordProofAfter: false,
    producer: defaultProducer(),
    candidate: null,
    version: null,
    buildDate: null,
    steps: null,
    proofAuthority: {resolve: resolveProof, record: recordProof},
    artifactStore: null,
  };
}

function resolvePrepareConfig(options) {
  const root = options.root || process.cwd();
  const merged = {...defaultPrepareOptions(root), ...options, root};
  merged.candidate = merged.candidate || describeCandidate({cwd: root});
  merged.recordProofAfter = merged.recordProofAfter === true;
  return merged;
}

function persistAndMaybeRecordManifest(config, manifest) {
  const validation = artifactReportProblems(manifest, {
    sha: config.candidate.sha, tree: config.candidate.tree,
  });
  if (validation.problems.length > 0) {
    const codes = validation.problems.map((p) => p.code).join(CFG.COMMA_SPACE);
    throw new CandidateBundleError(
      BUNDLE_ERROR.PREPARE_FAILED,
      `generated artifact manifest failed validation: ${codes}`,
      validation.problems,
    );
  }
  const manifestPath = path.join(config.stageDir, BUNDLE_FILE.MANIFEST);
  const body = `${JSON.stringify(manifest, null, CFG.JSON_INDENT)}${CFG.NL}`;
  fs.writeFileSync(manifestPath, body, CFG.ENCODING);
  const proofResult = config.recordProofAfter ?
    config.proofAuthority.record({
      proofId: PROOF.RELEASE_ARTIFACT, sha: config.candidate.sha,
      remote: config.remote, cwd: config.root, producer: config.producer, report: manifest,
    }) :
    null;
  return {manifestPath, proofObjectSha: proofResult ? proofResult.objectSha : null};
}

/**
 * Deterministic single-pass `prepare` orchestrator. Builds and qualifies all
 * release candidate artifacts once, writes `artifact-manifest.json`, and
 * optionally records `release-artifact-v1`.
 */
async function prepareCandidateBundle(options = {}) {
  if (options.env) refuseUnderProbe(MSG.PROBE_PREPARE, options.env);
  refuseUnderProbe(MSG.PROBE_PREPARE);
  const config = resolvePrepareConfig(options);
  if (!config.candidate?.sha || !config.candidate.clean) {
    throw new CandidateBundleError(BUNDLE_ERROR.PREPARE_FAILED, MSG.CLEAN_CHECKOUT_REQUIRED);
  }
  const reused = await tryReuseExistingArtifactProof({
    sha: config.candidate.sha, remote: config.remote, root: config.root,
    stageDir: config.stageDir, proofAuthority: config.proofAuthority,
    artifactStore: config.artifactStore,
  });
  if (reused) return reused;

  const version = config.version || readPackageVersion(config.root);
  const channelInfo = releaseChannel(version);
  const buildDate = config.buildDate || commitTimestamp(config.root, config.candidate.sha);
  fs.mkdirSync(config.stageDir, {recursive: true});

  const build = config.steps || defaultBuildSteps({
    root: config.root, stageDir: config.stageDir, version,
    sha: config.candidate.sha, buildDate, dockerImage: config.dockerImage,
  });
  await build.renderNotes();
  await build.buildNpm();
  await build.buildSea();
  await build.buildHelm();
  const dockerIdentity = await build.buildAndQualifyDocker();

  const artifacts = hashStagedArtifacts({stageDir: config.stageDir, version, dockerIdentity});
  const manifest = buildArtifactManifest({
    candidate: config.candidate, version, channelInfo, producer: config.producer,
    runId: config.runId, artifactName: config.artifactName, artifacts,
  });
  const {manifestPath, proofObjectSha} = persistAndMaybeRecordManifest(config, manifest);
  return {
    outcome: PREPARE_OUTCOME.PREPARED, reused: false, sha: config.candidate.sha,
    version, buildDate, stageDir: config.stageDir, manifestPath,
    bundleSha256: manifest.bundle.bundleSha256, artifactName: manifest.bundle.artifactName,
    runId: manifest.bundle.runId, manifest, proofObjectSha,
  };
}

function assertFilePresent(bundleDir, relativeFile) {
  const fullPath = path.join(bundleDir, relativeFile);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.ARTIFACT_BYTES_UNAVAILABLE,
      `required candidate artifact missing: ${relativeFile}`,
    );
  }
  return fullPath;
}

function assertDigestEquals(label, actual, expected) {
  if (actual !== expected) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.ARTIFACT_DIGEST_MISMATCH,
      `${label} digest mismatch: expected ${expected}, got ${actual}`,
    );
  }
}

function verifySha256SumsEntries(bundleDir, sumsPath, expectedMap) {
  const entries = parseSha256Sums(fs.readFileSync(sumsPath, CFG.ENCODING));
  const seen = new Map();
  for (const entry of entries) {
    const filePath = assertFilePresent(bundleDir, entry.file);
    assertDigestEquals(`SHA256SUMS entry ${entry.file}`, sha256File(filePath), entry.sha256);
    seen.set(entry.file, entry.sha256);
  }
  for (const [file, expectedSha256] of Object.entries(expectedMap)) {
    if (!seen.has(file)) {
      throw new CandidateBundleError(
        BUNDLE_ERROR.ARTIFACT_DIGEST_MISMATCH,
        `SHA256SUMS does not cover required asset ${file}`,
      );
    }
    assertDigestEquals(`SHA256SUMS manifest entry ${file}`, seen.get(file), expectedSha256);
  }
}

function verifyBundleFilesOnDisk(bundleDir, summary) {
  const {artifacts} = summary;
  const npmPath = assertFilePresent(bundleDir, artifacts.npmTarball.file);
  const lagrangePath = assertFilePresent(bundleDir, artifacts.seaBinaries.lagrange.file);
  const lagrangeCliPath = assertFilePresent(bundleDir, artifacts.seaBinaries.lagrangeCli.file);
  const helmPath = assertFilePresent(bundleDir, artifacts.helmChart.file);
  const sumsPath = assertFilePresent(bundleDir, artifacts.sha256sums.file);
  const dockerArchivePath = assertFilePresent(bundleDir, artifacts.dockerImage.archiveFile);
  const releaseNotesPath = assertFilePresent(bundleDir, artifacts.notes.releaseNotesFile);
  const overviewPath = assertFilePresent(bundleDir, artifacts.notes.dockerhubOverviewFile);

  const checks = [
    [DIGEST_LABEL.NPM_SHA512, sha512IntegrityFile(npmPath), artifacts.npmTarball.sha512],
    [DIGEST_LABEL.NPM_SHA256, sha256File(npmPath), artifacts.npmTarball.sha256],
    [DIGEST_LABEL.LAGRANGE, sha256File(lagrangePath), artifacts.seaBinaries.lagrange.sha256],
    [DIGEST_LABEL.LAGRANGE_CLI, sha256File(lagrangeCliPath),
      artifacts.seaBinaries.lagrangeCli.sha256],
    [DIGEST_LABEL.HELM_CHART, sha256File(helmPath), artifacts.helmChart.sha256],
    [DIGEST_LABEL.SHA256SUMS, sha256File(sumsPath), artifacts.sha256sums.sha256],
    [DIGEST_LABEL.DOCKER_ARCHIVE, sha256File(dockerArchivePath),
      artifacts.dockerImage.archiveSha256],
    [DIGEST_LABEL.RELEASE_NOTES, sha256File(releaseNotesPath),
      artifacts.notes.releaseNotesSha256],
    [DIGEST_LABEL.DOCKERHUB_OVERVIEW, sha256File(overviewPath),
      artifacts.notes.dockerhubOverviewSha256],
  ];
  for (const [label, actual, expected] of checks) {
    assertDigestEquals(label, actual, expected);
  }

  verifySha256SumsEntries(bundleDir, sumsPath, {
    [artifacts.seaBinaries.lagrange.file]: artifacts.seaBinaries.lagrange.sha256,
    [artifacts.seaBinaries.lagrangeCli.file]: artifacts.seaBinaries.lagrangeCli.sha256,
    [artifacts.helmChart.file]: artifacts.helmChart.sha256,
    [artifacts.npmTarball.file]: artifacts.npmTarball.sha256,
  });
  return {
    npmTarball: npmPath, lagrange: lagrangePath, lagrangeCli: lagrangeCliPath,
    helmChart: helmPath, sha256sums: sumsPath, dockerArchive: dockerArchivePath,
    releaseNotes: releaseNotesPath, dockerhubOverview: overviewPath,
  };
}

function verifyLoadedDockerImage(dockerArchivePath, dockerImage, dockerLoader) {
  dockerLoader.loadArchive(dockerArchivePath);
  const inspected = dockerLoader.inspectImage(dockerImage.imageRef);
  const actualImageId = String(inspected?.Id || '');
  if (actualImageId !== dockerImage.imageId) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.DOCKER_IDENTITY_MISMATCH,
      `loaded Docker image Id mismatch: expected ${dockerImage.imageId}, got ${actualImageId}`,
    );
  }
  const actualRootFs = computeRootFsDigest(inspected?.RootFS?.Layers);
  if (actualRootFs !== dockerImage.rootFsDigest) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.DOCKER_IDENTITY_MISMATCH,
      `loaded Docker RootFS mismatch: expected ${dockerImage.rootFsDigest}, got ${actualRootFs}`,
    );
  }
}

function assertManifestField(label, actual, expected) {
  if (actual !== expected) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.ARTIFACT_DIGEST_MISMATCH,
      `artifact-manifest.json ${label} mismatch: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

function verifyManifestMetadataFields(onDiskManifest, summary) {
  const manifest = onDiskManifest || {};
  const candidate = manifest.candidate || {};
  const bundle = manifest.bundle || {};
  const fields = [
    [MANIFEST_FIELD.SCHEMA, manifest.schema, ARTIFACT_REPORT_SCHEMA],
    [MANIFEST_FIELD.CANDIDATE_SHA, candidate.sha, summary.sha],
    [MANIFEST_FIELD.CANDIDATE_CLEAN, candidate.clean, true],
    [MANIFEST_FIELD.VERSION, manifest.version, summary.version],
    [MANIFEST_FIELD.CHANNEL, manifest.channel, summary.channel],
    [MANIFEST_FIELD.DIST_TAG, manifest.distTag, summary.distTag],
    [MANIFEST_FIELD.PRERELEASE, manifest.prerelease, summary.prerelease],
    [MANIFEST_FIELD.BUNDLE_RUN_ID, String(bundle.runId ?? ''), String(summary.bundle.runId)],
    [MANIFEST_FIELD.BUNDLE_ARTIFACT_NAME, bundle.artifactName, summary.bundle.artifactName],
  ];
  if (summary.tree !== undefined) {
    fields.push([MANIFEST_FIELD.CANDIDATE_TREE, candidate.tree, summary.tree]);
  }
  for (const [label, actual, expected] of fields) assertManifestField(label, actual, expected);
}

function readAndVerifyOnDiskManifest(bundleDir, summary) {
  const manifestPath = assertFilePresent(bundleDir, BUNDLE_FILE.MANIFEST);
  let onDiskManifest;
  try {
    onDiskManifest = JSON.parse(fs.readFileSync(manifestPath, CFG.ENCODING));
  } catch (error) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.ARTIFACT_DIGEST_MISMATCH,
      `artifact-manifest.json is malformed: ${error.message}`,
    );
  }
  verifyManifestMetadataFields(onDiskManifest, summary);
  const expectedDigest = summary.bundle.bundleSha256;
  assertDigestEquals(
    DIGEST_LABEL.MANIFEST_BUNDLE, onDiskManifest?.bundle?.bundleSha256, expectedDigest,
  );
  assertDigestEquals(
    DIGEST_LABEL.MANIFEST_COMPUTED_BUNDLE,
    computeBundleDigest({
      sha: onDiskManifest.candidate.sha,
      version: onDiskManifest.version,
      artifacts: onDiskManifest.artifacts,
    }),
    expectedDigest,
  );
  assertDigestEquals(
    DIGEST_LABEL.COMPUTED_BUNDLE,
    computeBundleDigest({sha: summary.sha, version: summary.version, artifacts: summary.artifacts}),
    expectedDigest,
  );
  return onDiskManifest;
}

/**
 * Canonical on-disk byte-verification of a staged/downloaded candidate bundle
 * against its immutable `release-artifact-v1` proof receipt (without Docker load).
 */
function validateExpectedBundleSummary(summary, expectedSha, expectedVersion) {
  if (!summary || !summary.bundle || !summary.bundle.bundleSha256 || !summary.artifacts) {
    throw new CandidateBundleError(BUNDLE_ERROR.PROOF_UNAVAILABLE, MSG.PROOF_SUMMARY_INVALID);
  }
  if (expectedSha && summary.sha !== expectedSha) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.ARTIFACT_DIGEST_MISMATCH,
      `artifact proof sha mismatch: expected ${expectedSha}, got ${summary.sha}`,
    );
  }
  if (expectedVersion && summary.version !== expectedVersion) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.ARTIFACT_DIGEST_MISMATCH,
      `artifact proof version mismatch: expected ${expectedVersion}, got ${summary.version}`,
    );
  }
}

function verifyCandidateBundleOnDisk({
  bundleDir, artifactProofReceipt, expectedSha = null, expectedVersion = null,
}) {
  const summary = artifactProofReceipt?.execution?.summary;
  validateExpectedBundleSummary(summary, expectedSha, expectedVersion);
  if (!bundleDir || !fs.existsSync(bundleDir)) {
    throw new CandidateBundleError(
      BUNDLE_ERROR.ARTIFACT_BYTES_UNAVAILABLE,
      `candidate bundle directory is unavailable: ${String(bundleDir || '')}`,
    );
  }
  const onDiskManifest = readAndVerifyOnDiskManifest(bundleDir, summary);
  const paths = verifyBundleFilesOnDisk(bundleDir, summary);
  return {
    bundleDir, manifest: onDiskManifest, summary, paths,
    verifiedCandidate: {
      npmTarballSha512: summary.artifacts.npmTarball.sha512,
      dockerImageId: summary.artifacts.dockerImage.imageId,
      dockerRootFsDigest: summary.artifacts.dockerImage.rootFsDigest,
      sha256sumsDigest: summary.artifacts.sha256sums.sha256,
    },
  };
}

/**
 * Strict byte-verification loader for `publish`. Re-hashes every artifact byte
 * on disk against `release-artifact-v1` and verifies the loaded Docker image.
 */
function verifyAndLoadCandidateBundle({
  bundleDir, artifactProofReceipt, expectedSha = null, expectedVersion = null,
  dockerLoader = defaultDockerLoader(), env = process.env,
}) {
  if (env) refuseUnderProbe(MSG.PROBE_LOAD, env);
  refuseUnderProbe(MSG.PROBE_LOAD);
  const verified = verifyCandidateBundleOnDisk({
    bundleDir, artifactProofReceipt, expectedSha, expectedVersion,
  });
  verifyLoadedDockerImage(
    verified.paths.dockerArchive, verified.summary.artifacts.dockerImage, dockerLoader,
  );
  return verified;
}

export {
  BUNDLE_ERROR, BUNDLE_FILE, CandidateBundleError, PREPARE_OUTCOME, artifactBundleName,
  buildSha256SumsContent, candidateAssetSpec, computeRootFsDigest, parseSha256Sums,
  prepareCandidateBundle, sha256File, sha512IntegrityFile, verifyAndLoadCandidateBundle,
  verifyCandidateBundleOnDisk,
};
