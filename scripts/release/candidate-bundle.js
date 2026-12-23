/**
 * Production Docker, SEA, Helm, and npm build/load adapter for single-pass
 * deterministic release candidate preparation and strict byte verification.
 *
 * Delegates pure/offline verification and injectable orchestration to
 * `./candidate-bundle-core.js`, keeping real toolchain/Docker spawns strictly
 * on the production entrypoint side of the caller boundary.
 */

import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import {createGzip} from 'node:zlib';

import {refuseUnderProbe} from '../../src/test-helpers/probe-guard.js';
import {
  BUNDLE_ERROR,
  BUNDLE_FILE,
  CandidateBundleError,
  candidateAssetSpec,
  prepareCandidateBundleWithSteps,
  sha512IntegrityFile,
  verifyAndLoadCandidateBundleWithLoader,
  verifyCandidateBundleOnDisk,
} from './candidate-bundle-core.js';
import {releaseChannel} from './channel-ordering.js';

const CFG = Object.freeze({
  ENCODING: 'utf8', SPACE: ' ', PLATFORM: 'linux/amd64', MAX_OUTPUT_BYTES: 32 * 1024 * 1024,
  CHART_SOURCE_DIR: 'charts/lagrange-node', DIST_DIR: 'dist',
  WIN32: 'win32', NPM_WIN: 'npm.cmd', NPM_POSIX: 'npm', DOCKER_BIN: 'docker', HELM_BIN: 'helm',
  RELEASE_NOTES_SCRIPT: 'scripts/release-notes.js',
  RELEASE_NPM_SCRIPT: 'scripts/release-npm-package.js',
  RELEASE_DOCKER_SMOKE_SCRIPT: 'scripts/release-docker-smoke.js',
  STDIO_IGNORE: 'ignore', STDIO_PIPE: 'pipe', EVENT_DATA: 'data', EVENT_ERROR: 'error',
  EVENT_CLOSE: 'close', DOT: '.',
});

const NPM_BIN = process.platform === CFG.WIN32 ? CFG.NPM_WIN : CFG.NPM_POSIX;
const NODE_BIN = process.execPath;

const CMD = Object.freeze({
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

const MSG = Object.freeze({
  PROBE_PREPARE: 'release candidate preparation',
  NPM_INTEGRITY_EMPTY: 'packed npm tarball failed sha512 integrity verification',
  SHA256SUMS_REQUIRED: 'prepared artifact manifest must cover canonical SHA256SUMS',
});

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
      const integrity = sha512IntegrityFile(path.join(stageDir, spec.npmTarball));
      if (!integrity) {
        throw new CandidateBundleError(BUNDLE_ERROR.PREPARE_FAILED, MSG.NPM_INTEGRITY_EMPTY);
      }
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

/**
 * Production deterministic single-pass `prepare` orchestrator. Builds and
 * qualifies all release candidate artifacts once with real toolchain adapters,
 * writes `artifact-manifest.json`, and optionally records `release-artifact-v1`.
 */
async function prepareCandidateBundle(options = {}) {
  if (options.env) refuseUnderProbe(MSG.PROBE_PREPARE, options.env);
  refuseUnderProbe(MSG.PROBE_PREPARE);
  const prepared = await prepareCandidateBundleWithSteps({
    ...options,
    resolveChannel: (version) => releaseChannel(version),
    steps: options.steps || defaultBuildSteps,
  });
  if (prepared.manifest?.artifacts?.sha256sums?.file !== BUNDLE_FILE.SHA256SUMS) {
    throw new CandidateBundleError(BUNDLE_ERROR.PREPARE_FAILED, MSG.SHA256SUMS_REQUIRED);
  }
  return prepared;
}

/**
 * Production strict byte-verification loader for `publish`. Re-hashes every
 * artifact byte on disk against `release-artifact-v1` and verifies the loaded
 * Docker image through the real Docker CLI loader by default.
 */
function verifyAndLoadCandidateBundle({
  bundleDir, artifactProofReceipt, expectedSha = null, expectedVersion = null,
  dockerLoader = defaultDockerLoader(), env = process.env,
}) {
  return verifyAndLoadCandidateBundleWithLoader({
    bundleDir, artifactProofReceipt, expectedSha, expectedVersion, dockerLoader, env,
  });
}

export {
  BUNDLE_ERROR,
  CandidateBundleError,
  prepareCandidateBundle,
  verifyAndLoadCandidateBundle,
  verifyCandidateBundleOnDisk,
};
