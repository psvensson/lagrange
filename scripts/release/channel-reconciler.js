/**
 * Uniform 4-state release channel reconciler (`ABSENT`, `MATCHES_CANDIDATE`,
 * `CONFLICT`, `UNAVAILABLE`) across npm, Docker Hub, GitHub Releases, and
 * observed publication receipts. Enforces `ActionAuthority`, forbids blind
 * overwrite / `--clobber`, reconciles ambiguous 5xx/timeout responses against
 * live registries, and accepts injectable adapters for boundary testing.
 */

import path from 'node:path';

import {ACTION, authorizeAction, isAuthorized} from '../action-authority.js';
import {nextLagsLatest} from '../checks/release-publication-receipt.js';
import {OUTCOME as PROOF_OUTCOME, PROOF, resolveProof} from '../proof-authority.js';
import {normalizeRepositoryUrl} from '../release-npm-package.js';
import {
  BUNDLE_ERROR, computeRootFsDigest, verifyAndLoadCandidateBundle,
} from './candidate-bundle.js';

const CFG = Object.freeze({
  SHA256_PREFIX: 'sha256:', EMPTY: '', DEFAULT_PKG: 'lagrange-server',
  DEFAULT_REPO: 'psvensson/lagrange', DEFAULT_REMOTE: 'origin',
  LATEST: 'latest', TAG_PREFIX: 'v', RECEIPT_SCHEMA: 'release-publication-receipt/1',
  ERR_NAME: 'ReconcileError', OCI_VER: 'org.opencontainers.image.version',
  OCI_REV: 'org.opencontainers.image.revision', UNKNOWN: 'unknown', COMMA_SPACE: ', ',
  DIST_TAGS_KEY: 'dist-tags',
});

const ADAPTER_NAME = Object.freeze({
  NPM: 'npm', DOCKER: 'docker', GITHUB: 'github', RECEIPT_STORE: 'receiptStore',
});

const RECEIPT_CHANNELS = Object.freeze(['npm', 'docker', 'helm', 'github']);

const MSG = Object.freeze({
  DOCKER_CONFLICT_AFTER_PUSH: 'Docker tag conflicted after push',
  AUTHORIZE_VERSION_REQUIRED: 'publish requires --authorize-version naming the version to publish',
});

const PATTERNS = Object.freeze({
  AUTH_ERR: /ENEEDAUTH|E401|Unable to authenticate/iu,
  OWNERSHIP_ERR: /E403|forbidden|permission/iu,
});

const RECONCILE_STATE = Object.freeze({
  ABSENT: 'ABSENT', MATCHES_CANDIDATE: 'MATCHES_CANDIDATE',
  CONFLICT: 'CONFLICT', UNAVAILABLE: 'UNAVAILABLE',
});

const RECONCILE_OUTCOME = Object.freeze({
  PUBLISHED_COMPLETE: 'PUBLISHED_COMPLETE',
  ALREADY_PUBLISHED_COMPLETE: 'ALREADY_PUBLISHED_COMPLETE',
  ALREADY_PUBLISHED_MATCH: 'ALREADY_PUBLISHED_MATCH',
  PUBLISHED_MATCH: 'PUBLISHED_MATCH',
  PUBLISHED_MATCH_AFTER_AMBIGUOUS_RESPONSE: 'PUBLISHED_MATCH_AFTER_AMBIGUOUS_RESPONSE',
  PUBLISHED_CHANNEL_PENDING: 'PUBLISHED_CHANNEL_PENDING',
  PUBLISH_FAILED: 'PUBLISH_FAILED', AUTH_UNAVAILABLE: 'AUTH_UNAVAILABLE',
  OWNERSHIP_DENIED: 'OWNERSHIP_DENIED', OCCUPIED_FOREIGN: 'OCCUPIED_FOREIGN',
  VERSION_CONTENT_CONFLICT: 'VERSION_CONTENT_CONFLICT',
  VERSION_COMMIT_CONFLICT: 'VERSION_COMMIT_CONFLICT',
  NPM_PROVENANCE_MISSING: 'NPM_PROVENANCE_MISSING',
  DOCKER_TAG_CONFLICT: 'DOCKER_TAG_CONFLICT', DOCKER_PUSH_FAILED: 'DOCKER_PUSH_FAILED',
  GITHUB_RELEASE_ASSET_CONFLICT: 'GITHUB_RELEASE_ASSET_CONFLICT',
  GITHUB_RELEASE_COMMIT_CONFLICT: 'GITHUB_RELEASE_COMMIT_CONFLICT',
  GITHUB_RELEASE_FAILED: 'GITHUB_RELEASE_FAILED',
  RECEIPT_CONFLICT: 'RECEIPT_CONFLICT', AUTHORIZATION_REFUSED: 'AUTHORIZATION_REFUSED',
  PROOF_UNPROVEN: 'PROOF_UNPROVEN', CHANNEL_UNAVAILABLE: 'CHANNEL_UNAVAILABLE',
  ARTIFACT_BYTES_UNAVAILABLE: BUNDLE_ERROR.ARTIFACT_BYTES_UNAVAILABLE,
  ARTIFACT_DIGEST_MISMATCH: BUNDLE_ERROR.ARTIFACT_DIGEST_MISMATCH,
  DOCKER_IDENTITY_MISMATCH: BUNDLE_ERROR.DOCKER_IDENTITY_MISMATCH,
});

const BOUNDARY = Object.freeze({
  BEFORE_NPM_PUBLISH: 'before-npm-publish', AFTER_NPM_PUBLISH: 'after-npm-publish',
  BEFORE_DOCKER_VERSION_PUSH: 'before-docker-version-push',
  AFTER_DOCKER_VERSION_PUSH: 'after-docker-version-push',
  BEFORE_DOCKER_LATEST_PUSH: 'before-docker-latest-push',
  AFTER_DOCKER_LATEST_PUSH: 'after-docker-latest-push',
  BEFORE_GITHUB_DRAFT_CREATE: 'before-github-draft-create',
  BEFORE_GITHUB_ASSET_UPLOAD: 'before-github-asset-upload',
  AFTER_GITHUB_ASSET_UPLOAD: 'after-github-asset-upload',
  BEFORE_GITHUB_FINALIZE: 'before-github-finalize',
  AFTER_GITHUB_FINALIZE: 'after-github-finalize',
  BEFORE_RECEIPT: 'before-receipt', AFTER_RECEIPT: 'after-receipt',
});

const DETERMINISTIC_NPM_CODES = new Set([
  RECONCILE_OUTCOME.AUTH_UNAVAILABLE, RECONCILE_OUTCOME.OWNERSHIP_DENIED,
]);

class ReconcileError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = CFG.ERR_NAME;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function assertAuthorized(authority, request) {
  const decision = authority.authorizeAction(request);
  if (!authority.isAuthorized(decision)) {
    const why = decision?.because || decision?.requires || CFG.EMPTY;
    throw new ReconcileError(
      RECONCILE_OUTCOME.AUTHORIZATION_REFUSED,
      `${request.action} refused (${decision?.outcome || CFG.UNKNOWN}): ${why}`,
      decision,
    );
  }
}

function requireAdapter(adapter, name) {
  if (!adapter) {
    throw new ReconcileError(
      RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
      `missing required channel adapter: ${name}`,
    );
  }
  return adapter;
}

function npmVersionConflictCode(entry, candidate) {
  const dist = entry.dist || {};
  if (dist.integrity !== candidate.verifiedCandidate.npmTarballSha512) {
    return RECONCILE_OUTCOME.VERSION_CONTENT_CONFLICT;
  }
  if (entry.gitHead !== candidate.sha) {
    return RECONCILE_OUTCOME.VERSION_COMMIT_CONFLICT;
  }
  const hasAtt = Boolean(dist.attestations && typeof dist.attestations === 'object');
  if (!hasAtt) return RECONCILE_OUTCOME.NPM_PROVENANCE_MISSING;
  return null;
}

function observeNpmVersionEntry(entry, distTags, candidate) {
  const conflict = npmVersionConflictCode(entry, candidate);
  if (conflict) return {state: RECONCILE_STATE.CONFLICT, code: conflict};
  else if (distTags[candidate.distTag] !== candidate.version) {
    return {
      state: RECONCILE_STATE.CONFLICT, code: RECONCILE_OUTCOME.PUBLISHED_CHANNEL_PENDING, distTags,
    };
  }
  return {state: RECONCILE_STATE.MATCHES_CANDIDATE, distTags};
}

function observeNpmMetadata(candidate, metadata) {
  const expectedRepo = normalizeRepositoryUrl(candidate.repositoryUrl);
  const actualRepo = normalizeRepositoryUrl(metadata.repository);
  const entry = metadata.versions?.[candidate.version];
  if (!expectedRepo || expectedRepo !== actualRepo) {
    return {state: RECONCILE_STATE.CONFLICT, code: RECONCILE_OUTCOME.OCCUPIED_FOREIGN};
  } else if (!entry) {
    return {state: RECONCILE_STATE.ABSENT};
  }
  return observeNpmVersionEntry(entry, metadata[CFG.DIST_TAGS_KEY] || {}, candidate);
}

function observeNpmState(candidate, metadata) {
  return metadata ?
    observeNpmMetadata(candidate, metadata) :
    {state: RECONCILE_STATE.ABSENT};
}

function classifyNpmPublishError(error) {
  if (error?.code && DETERMINISTIC_NPM_CODES.has(error.code)) return error.code;
  const text = `${error?.message || CFG.EMPTY} ${error?.stdout || CFG.EMPTY} ` +
    `${error?.stderr || CFG.EMPTY}`;
  if (PATTERNS.AUTH_ERR.test(text)) return RECONCILE_OUTCOME.AUTH_UNAVAILABLE;
  if (PATTERNS.OWNERSHIP_ERR.test(text)) return RECONCILE_OUTCOME.OWNERSHIP_DENIED;
  return RECONCILE_OUTCOME.PUBLISH_FAILED;
}

async function readNpmMetadataChecked(npm, packageName) {
  try {
    return await npm.readMetadata(packageName);
  } catch (error) {
    throw new ReconcileError(
      RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, `npm unavailable: ${error.message}`,
    );
  }
}

async function observeNpmPostPublish(npm, candidate, context) {
  return npm.observePublishedCandidate ?
    npm.observePublishedCandidate(candidate, context) :
    readNpmMetadataChecked(npm, candidate.packageName);
}

async function reconcileNpmAfterAmbiguous(npm, candidate, publishError) {
  const code = classifyNpmPublishError(publishError);
  if (DETERMINISTIC_NPM_CODES.has(code)) {
    throw new ReconcileError(code, publishError.message || code);
  }
  const postMeta = await observeNpmPostPublish(npm, candidate, publishError);
  const observed = observeNpmState(candidate, postMeta);
  if (observed.state === RECONCILE_STATE.MATCHES_CANDIDATE) {
    return {
      state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: true,
      outcome: RECONCILE_OUTCOME.PUBLISHED_MATCH_AFTER_AMBIGUOUS_RESPONSE,
      distTags: observed.distTags,
    };
  } else if (observed.state === RECONCILE_STATE.CONFLICT) {
    throw new ReconcileError(
      observed.code, `npm conflict after ambiguous publish: ${observed.code}`,
    );
  }
  throw new ReconcileError(
    RECONCILE_OUTCOME.PUBLISH_FAILED,
    `npm publish failed and version remains absent: ${publishError.message || CFG.EMPTY}`,
  );
}

async function reconcileNpmChannel({
  candidate, authorizedVersion, npm, actionAuthority, onBoundary,
}) {
  const initialMeta = await readNpmMetadataChecked(npm, candidate.packageName);
  const initial = observeNpmState(candidate, initialMeta);
  if (initial.state === RECONCILE_STATE.MATCHES_CANDIDATE) {
    return {
      state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: false,
      outcome: RECONCILE_OUTCOME.ALREADY_PUBLISHED_MATCH, distTags: initial.distTags,
    };
  }
  if (initial.state === RECONCILE_STATE.CONFLICT) {
    throw new ReconcileError(initial.code, `npm pre-publish conflict: ${initial.code}`);
  }
  assertAuthorized(actionAuthority, {
    action: ACTION.PUBLISH_PACKAGE,
    signal: {action: ACTION.PUBLISH_PACKAGE, version: authorizedVersion},
    context: {version: candidate.version},
  });
  await onBoundary?.(BOUNDARY.BEFORE_NPM_PUBLISH, {candidate});
  let result;
  try {
    await npm.publish({
      tarballPath: candidate.paths.npmTarball, version: candidate.version,
      distTag: candidate.distTag, gitHead: candidate.sha,
      integrity: candidate.verifiedCandidate.npmTarballSha512, authorizedVersion,
    });
    const postMeta = await observeNpmPostPublish(npm, candidate, {status: 0});
    const post = observeNpmState(candidate, postMeta);
    if (post.state !== RECONCILE_STATE.MATCHES_CANDIDATE) {
      throw new ReconcileError(
        post.code || RECONCILE_OUTCOME.PUBLISH_FAILED,
        `npm publish did not converge (${post.code || post.state})`,
      );
    }
    result = {
      state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: true,
      outcome: RECONCILE_OUTCOME.PUBLISHED_MATCH, distTags: post.distTags,
    };
  } catch (error) {
    if (error instanceof ReconcileError) throw error;
    result = await reconcileNpmAfterAmbiguous(npm, candidate, error);
  }
  await onBoundary?.(BOUNDARY.AFTER_NPM_PUBLISH, {candidate, result});
  return result;
}

function observeDockerTag(candidate, remoteInfo) {
  if (!remoteInfo) return {state: RECONCILE_STATE.ABSENT};
  const labels = remoteInfo.labels || {};
  const expectedRootFs = candidate.verifiedCandidate.dockerRootFsDigest;
  let rootFsMatches = false;
  if (Array.isArray(remoteInfo.rootFsDiffIds) && remoteInfo.rootFsDiffIds.length > 0) {
    rootFsMatches = computeRootFsDigest(remoteInfo.rootFsDiffIds) === expectedRootFs;
  } else if (typeof remoteInfo.rootFsDigest === 'string') {
    rootFsMatches = remoteInfo.rootFsDigest === expectedRootFs;
  }
  const matches = remoteInfo.configDigest === candidate.verifiedCandidate.dockerImageId &&
    rootFsMatches &&
    labels[CFG.OCI_VER] === candidate.version &&
    labels[CFG.OCI_REV] === candidate.sha &&
    typeof remoteInfo.manifestDigest === 'string' &&
    remoteInfo.manifestDigest.startsWith(CFG.SHA256_PREFIX);
  return matches ?
    {state: RECONCILE_STATE.MATCHES_CANDIDATE, manifestDigest: remoteInfo.manifestDigest} :
    {state: RECONCILE_STATE.CONFLICT, code: RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT};
}

async function inspectDockerTagChecked(docker, imageRepo, tag) {
  try {
    return await docker.inspectRemoteTag(imageRepo, tag);
  } catch (error) {
    throw new ReconcileError(
      RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
      `Docker inspect failed for ${imageRepo}:${tag}: ${error.message}`,
    );
  }
}

async function captureError(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}

async function reconcileDockerVersionTag({
  candidate, authorizedTag, docker, actionAuthority, onBoundary,
}) {
  const initialInfo = await inspectDockerTagChecked(
    docker, candidate.dockerRepo, candidate.version,
  );
  const initial = observeDockerTag(candidate, initialInfo);
  if (initial.state === RECONCILE_STATE.MATCHES_CANDIDATE) {
    return {mutated: false, manifestDigest: initial.manifestDigest};
  }
  if (initial.state === RECONCILE_STATE.CONFLICT) {
    throw new ReconcileError(
      RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT,
      `Docker tag ${candidate.dockerRepo}:${candidate.version} has conflicting content`,
    );
  }
  assertAuthorized(actionAuthority, {
    action: ACTION.PUBLISH_CONTAINER_IMAGE,
    signal: {action: ACTION.PUBLISH_CONTAINER_IMAGE, tag: authorizedTag},
    context: {tag: candidate.tag},
  });
  await onBoundary?.(BOUNDARY.BEFORE_DOCKER_VERSION_PUSH, {candidate});
  const pushError = await captureError(
    () => docker.pushTag(candidate.dockerRepo, candidate.version),
  );
  const postInfo = await inspectDockerTagChecked(docker, candidate.dockerRepo, candidate.version);
  const post = observeDockerTag(candidate, postInfo);
  if (post.state === RECONCILE_STATE.MATCHES_CANDIDATE) {
    return {mutated: true, manifestDigest: post.manifestDigest, recovered: Boolean(pushError)};
  }
  if (post.state === RECONCILE_STATE.CONFLICT) {
    throw new ReconcileError(RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT, MSG.DOCKER_CONFLICT_AFTER_PUSH);
  }
  throw new ReconcileError(
    RECONCILE_OUTCOME.DOCKER_PUSH_FAILED,
    `Docker push failed for ${candidate.dockerRepo}:${candidate.version}: ${pushError?.message || RECONCILE_STATE.ABSENT}`,
  );
}

async function reconcileDockerLatestTag({
  candidate, authorizedTag, versionDigest, docker, actionAuthority, onBoundary,
}) {
  if (candidate.prerelease) return {mutated: false, latestDigest: null};
  if (docker.assertLatestMonotonic) await docker.assertLatestMonotonic(candidate.tag);
  const current = await inspectDockerTagChecked(docker, candidate.dockerRepo, CFG.LATEST);
  if (current?.manifestDigest === versionDigest) {
    return {mutated: false, latestDigest: versionDigest};
  }
  assertAuthorized(actionAuthority, {
    action: ACTION.PUBLISH_CONTAINER_IMAGE,
    signal: {action: ACTION.PUBLISH_CONTAINER_IMAGE, tag: authorizedTag},
    context: {tag: candidate.tag},
  });
  await onBoundary?.(BOUNDARY.BEFORE_DOCKER_LATEST_PUSH, {candidate, versionDigest});
  const pushError = await captureError(
    () => docker.pushLatest(candidate.dockerRepo, candidate.version),
  );
  const after = await inspectDockerTagChecked(docker, candidate.dockerRepo, CFG.LATEST);
  if (after?.manifestDigest === versionDigest) {
    return {mutated: true, latestDigest: versionDigest};
  }
  throw new ReconcileError(
    RECONCILE_OUTCOME.DOCKER_PUSH_FAILED,
    `Docker :latest did not converge to ${versionDigest}: ${pushError?.message || CFG.UNKNOWN}`,
  );
}

async function reconcileDockerChannel({
  candidate, authorizedTag, docker, actionAuthority, onBoundary,
}) {
  const versionResult = await reconcileDockerVersionTag({
    candidate, authorizedTag, docker, actionAuthority, onBoundary,
  });
  await onBoundary?.(BOUNDARY.AFTER_DOCKER_VERSION_PUSH, {candidate, versionResult});
  const latestResult = await reconcileDockerLatestTag({
    candidate, authorizedTag, versionDigest: versionResult.manifestDigest,
    docker, actionAuthority, onBoundary,
  });
  await onBoundary?.(BOUNDARY.AFTER_DOCKER_LATEST_PUSH, {candidate, latestResult});
  const descError = docker.updateDescription ?
    await captureError(() => docker.updateDescription({
      dockerRepo: candidate.dockerRepo, overviewPath: candidate.paths.dockerhubOverview,
    })) :
    null;
  return {
    state: RECONCILE_STATE.MATCHES_CANDIDATE,
    mutated: versionResult.mutated || latestResult.mutated,
    versionDigest: versionResult.manifestDigest,
    latestDigest: latestResult.latestDigest,
    ...(descError ? {descriptionWarning: descError.message} : {}),
  };
}

function expectedGitHubAssets(candidate) {
  const {artifacts} = candidate.summary;
  return [
    [artifacts.seaBinaries.lagrange, candidate.paths.lagrange],
    [artifacts.seaBinaries.lagrangeCli, candidate.paths.lagrangeCli],
    [artifacts.helmChart, candidate.paths.helmChart],
    [artifacts.npmTarball, candidate.paths.npmTarball],
    [artifacts.sha256sums, candidate.paths.sha256sums],
  ].map(([meta, filePath]) => ({name: path.basename(meta.file), filePath, sha256: meta.sha256}));
}

async function readGitHubChecked(fn, label) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ReconcileError) throw error;
    throw new ReconcileError(
      RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, `GitHub ${label} unavailable: ${error.message}`,
    );
  }
}

async function verifyRemoteGitHubAssets(release, expected, github) {
  const remoteByName = new Map((release.assets || []).map((asset) => [asset.name, asset]));
  const missingAssets = [];
  for (const asset of expected) {
    const remote = remoteByName.get(asset.name);
    if (!remote) {
      missingAssets.push(asset);
      continue;
    }
    const remoteSha = remote.sha256 ||
      await readGitHubChecked(() => github.getAssetSha256(release, remote), asset.name);
    if (remoteSha !== asset.sha256) {
      return {
        conflict: {
          code: RECONCILE_OUTCOME.GITHUB_RELEASE_ASSET_CONFLICT,
          detail: `asset ${asset.name} sha256 mismatch: expected ${asset.sha256}, got ${remoteSha}`,
        },
        missingAssets,
      };
    }
  }
  return {conflict: null, missingAssets};
}

async function inspectGitHubReleaseState({candidate, github}) {
  const release = await readGitHubChecked(() => github.getRelease(candidate.tag), candidate.tag);
  const expected = expectedGitHubAssets(candidate);
  if (!release) {
    return {state: RECONCILE_STATE.ABSENT, release: null, missingAssets: expected};
  } else if (release.commitSha && release.commitSha !== candidate.sha) {
    return {
      state: RECONCILE_STATE.CONFLICT,
      code: RECONCILE_OUTCOME.GITHUB_RELEASE_COMMIT_CONFLICT,
      detail: `release targets ${release.commitSha}, expected ${candidate.sha}`,
    };
  } else {
    const {conflict, missingAssets} = await verifyRemoteGitHubAssets(release, expected, github);
    const complete = !conflict && missingAssets.length === 0 && !release.isDraft &&
      Boolean(release.isPrerelease) === Boolean(candidate.prerelease);
    return conflict ?
      {state: RECONCILE_STATE.CONFLICT, code: conflict.code, detail: conflict.detail} :
      {
        state: complete ? RECONCILE_STATE.MATCHES_CANDIDATE : RECONCILE_STATE.ABSENT,
        release, missingAssets,
      };
  }
}

function authorizeGitHubRelease(actionAuthority, authorizedTag, candidateTag) {
  assertAuthorized(actionAuthority, {
    action: ACTION.CREATE_PUBLIC_RELEASE,
    signal: {action: ACTION.CREATE_PUBLIC_RELEASE, tag: authorizedTag},
    context: {tag: candidateTag},
  });
}

async function ensureDraftRelease({
  candidate, authorizedTag, github, actionAuthority, onBoundary,
}) {
  authorizeGitHubRelease(actionAuthority, authorizedTag, candidate.tag);
  await onBoundary?.(BOUNDARY.BEFORE_GITHUB_DRAFT_CREATE, {candidate});
  const createError = await captureError(() => github.createDraftRelease({
    tag: candidate.tag, title: `Lagrange ${candidate.tag}`,
    notesPath: candidate.paths.releaseNotes, prerelease: candidate.prerelease, sha: candidate.sha,
  }));
  const after = await inspectGitHubReleaseState({candidate, github});
  if (after.state === RECONCILE_STATE.CONFLICT) throw new ReconcileError(after.code, after.detail);
  if (!after.release) {
    throw new ReconcileError(
      RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
      `GitHub draft create failed: ${createError?.message || RECONCILE_STATE.ABSENT}`,
    );
  }
  return after;
}

async function uploadMissingAssets({
  candidate, authorizedTag, missingAssets, github, actionAuthority, onBoundary,
}) {
  if (missingAssets.length === 0) return false;
  authorizeGitHubRelease(actionAuthority, authorizedTag, candidate.tag);
  for (const asset of missingAssets) {
    await onBoundary?.(BOUNDARY.BEFORE_GITHUB_ASSET_UPLOAD, {candidate, assetName: asset.name});
    const uploadError = await captureError(() => github.uploadAsset({
      tag: candidate.tag, assetName: asset.name, filePath: asset.filePath,
    }));
    if (uploadError) {
      const check = await inspectGitHubReleaseState({candidate, github});
      if (check.state === RECONCILE_STATE.CONFLICT) {
        throw new ReconcileError(check.code, check.detail);
      }
      if ((check.missingAssets || []).some((entry) => entry.name === asset.name)) {
        throw new ReconcileError(
          RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
          `GitHub asset upload failed for ${asset.name}: ${uploadError.message}`,
        );
      }
    }
    await onBoundary?.(BOUNDARY.AFTER_GITHUB_ASSET_UPLOAD, {candidate, assetName: asset.name});
  }
  return true;
}

async function finalizeGitHubRelease({
  candidate, authorizedTag, github, actionAuthority, onBoundary,
}) {
  authorizeGitHubRelease(actionAuthority, authorizedTag, candidate.tag);
  await onBoundary?.(BOUNDARY.BEFORE_GITHUB_FINALIZE, {candidate});
  const editError = await captureError(() => github.finalizeRelease({
    tag: candidate.tag, title: `Lagrange ${candidate.tag}`,
    notesPath: candidate.paths.releaseNotes, prerelease: candidate.prerelease,
  }));
  const after = await inspectGitHubReleaseState({candidate, github});
  if (after.state === RECONCILE_STATE.CONFLICT) throw new ReconcileError(after.code, after.detail);
  if (after.state !== RECONCILE_STATE.MATCHES_CANDIDATE) {
    throw new ReconcileError(
      RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
      `GitHub release finalize failed: ${editError?.message || CFG.UNKNOWN}`,
    );
  }
  await onBoundary?.(BOUNDARY.AFTER_GITHUB_FINALIZE, {candidate, release: after.release});
  return after.release;
}

async function reconcileGitHubChannel({
  candidate, authorizedTag, github, actionAuthority, onBoundary,
}) {
  let state = await inspectGitHubReleaseState({candidate, github});
  if (state.state === RECONCILE_STATE.CONFLICT) throw new ReconcileError(state.code, state.detail);
  if (state.state === RECONCILE_STATE.MATCHES_CANDIDATE) {
    return {state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: false, release: state.release};
  }
  let mutated = false;
  if (!state.release) {
    state = await ensureDraftRelease({
      candidate, authorizedTag, github, actionAuthority, onBoundary,
    });
    mutated = true;
  }
  const uploaded = await uploadMissingAssets({
    candidate, authorizedTag, missingAssets: state.missingAssets,
    github, actionAuthority, onBoundary,
  });
  mutated = mutated || uploaded;
  const verified = await inspectGitHubReleaseState({candidate, github});
  if (verified.state === RECONCILE_STATE.CONFLICT) {
    throw new ReconcileError(verified.code, verified.detail);
  }
  if (verified.missingAssets.length > 0) {
    const names = verified.missingAssets.map((a) => a.name).join(CFG.COMMA_SPACE);
    throw new ReconcileError(
      RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED, `missing assets before finalize: ${names}`,
    );
  }
  const needsFinalize = verified.state !== RECONCILE_STATE.MATCHES_CANDIDATE;
  const release = needsFinalize ?
    await finalizeGitHubRelease({candidate, authorizedTag, github, actionAuthority, onBoundary}) :
    verified.release;
  return {state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: mutated || needsFinalize, release};
}

function receiptsMatchCandidate(existing, candidate) {
  if (!existing || typeof existing !== 'object') return false;
  const vc = existing.verifiedCandidate || {};
  const expected = candidate.verifiedCandidate;
  return existing.sha === candidate.sha && existing.version === candidate.version &&
    existing.tag === candidate.tag &&
    vc.npmTarballSha512 === expected.npmTarballSha512 &&
    vc.dockerImageId === expected.dockerImageId &&
    vc.dockerRootFsDigest === expected.dockerRootFsDigest &&
    vc.sha256sumsDigest === expected.sha256sumsDigest;
}

function receiptShowsAllFourPublished(receipt) {
  const pub = receipt?.published;
  if (!pub) return false;
  return RECEIPT_CHANNELS.every((key) => pub[key]?.published === true);
}

function buildNpmPublishedEntry(candidate, npmMeta) {
  const distTags = (npmMeta && npmMeta[CFG.DIST_TAGS_KEY]) || {};
  const npmTagsAtVersion = Object.entries(distTags)
    .filter(([, ver]) => ver === candidate.version).map(([tag]) => tag).sort();
  return {
    published: npmTagsAtVersion.length > 0, distTags: npmTagsAtVersion,
    latest: distTags.latest || null, next: distTags.next || null,
    nextLagging: nextLagsLatest(distTags.next, distTags.latest),
    url: `https://www.npmjs.com/package/${candidate.packageName}/v/${candidate.version}`,
  };
}

function buildDockerPublishedEntry(candidate, dockerVer, dockerLatest) {
  const versionDigest = dockerVer ? (dockerVer.manifestDigest || CFG.EMPTY) : CFG.EMPTY;
  const latestDigest = dockerLatest ? (dockerLatest.manifestDigest || null) : null;
  return {
    published: versionDigest !== CFG.EMPTY, digest: versionDigest, latestDigest,
    latestIsThisRelease: versionDigest !== CFG.EMPTY && latestDigest === versionDigest,
    url: `https://hub.docker.com/r/${candidate.dockerRepo}/tags?name=${candidate.version}`,
  };
}

function buildGitHubAndHelmEntries(candidate, ghRelease, ghLatestTag) {
  const assetNames = (ghRelease && Array.isArray(ghRelease.assets) ? ghRelease.assets : [])
    .map((asset) => asset.name);
  const helmAsset = path.basename(candidate.summary.artifacts.helmChart.file);
  return {
    helm: {
      published: assetNames.includes(helmAsset),
      url: `https://github.com/${candidate.repository}/releases/download/${candidate.tag}/${helmAsset}`,
    },
    github: {
      published: Boolean(ghRelease && ghRelease.url && !ghRelease.isDraft),
      prerelease: Boolean(ghRelease && ghRelease.isPrerelease === true),
      latest: ghLatestTag === candidate.tag, assets: assetNames,
      url: (ghRelease && ghRelease.url) || null,
    },
  };
}

async function buildObservedReceipt({candidate, proofs, npm, docker, github}) {
  const npmMeta = await readNpmMetadataChecked(npm, candidate.packageName);
  const dockerVer = await inspectDockerTagChecked(docker, candidate.dockerRepo, candidate.version);
  const dockerLatest = await inspectDockerTagChecked(docker, candidate.dockerRepo, CFG.LATEST);
  const ghRelease = await readGitHubChecked(() => github.getRelease(candidate.tag), candidate.tag);
  const ghLatestTag = github.getLatestTag ?
    await readGitHubChecked(() => github.getLatestTag(), CFG.LATEST) : null;
  const {helm, github: ghEntry} = buildGitHubAndHelmEntries(candidate, ghRelease, ghLatestTag);
  return {
    schema: CFG.RECEIPT_SCHEMA, tag: candidate.tag, sha: candidate.sha, version: candidate.version,
    prerelease: candidate.prerelease, intended: {distTag: candidate.distTag},
    verifiedCandidate: {...candidate.verifiedCandidate},
    proofs: {
      releaseFullObject: proofs.releaseFullObject,
      releaseArtifactObject: proofs.releaseArtifactObject,
    },
    observedAt: new Date().toISOString(),
    published: {
      npm: buildNpmPublishedEntry(candidate, npmMeta),
      docker: buildDockerPublishedEntry(candidate, dockerVer, dockerLatest),
      helm,
      github: ghEntry,
    },
  };
}

async function reconcileReceiptChannel({
  candidate, proofs, anyChannelMutated, npm, docker, github, receiptStore, onBoundary,
}) {
  await onBoundary?.(BOUNDARY.BEFORE_RECEIPT, {candidate});
  const existing = await receiptStore.readExisting(candidate.tag);
  if (existing && !receiptsMatchCandidate(existing, candidate)) {
    throw new ReconcileError(
      RECONCILE_OUTCOME.RECEIPT_CONFLICT,
      `existing receipt for ${candidate.tag} disagrees on sha or verifiedCandidate`,
    );
  }
  if (existing && !anyChannelMutated && receiptShowsAllFourPublished(existing)) {
    if (receiptStore.materializeLocal) await receiptStore.materializeLocal(candidate.tag, existing);
    return {
      state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: false,
      outcome: RECONCILE_OUTCOME.ALREADY_PUBLISHED_COMPLETE, receipt: existing,
    };
  }
  const receipt = await buildObservedReceipt({candidate, proofs, npm, docker, github});
  await receiptStore.writeReceipt(candidate.tag, receipt);
  await onBoundary?.(BOUNDARY.AFTER_RECEIPT, {candidate, receipt});
  return {
    state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: true,
    outcome: RECONCILE_OUTCOME.PUBLISHED_COMPLETE, receipt,
  };
}

function resolveRequiredProofs({sha, remote, root, proofAuthority}) {
  const full = proofAuthority.resolve({proofId: PROOF.RELEASE_FULL, sha, remote, cwd: root});
  if (full.outcome !== PROOF_OUTCOME.PROVEN) {
    throw new ReconcileError(
      RECONCILE_OUTCOME.PROOF_UNPROVEN,
      `${PROOF.RELEASE_FULL} is ${full.outcome}: ${full.because || CFG.UNKNOWN}`,
    );
  }
  const artifact = proofAuthority.resolve({
    proofId: PROOF.RELEASE_ARTIFACT, sha, remote, cwd: root,
  });
  if (artifact.outcome !== PROOF_OUTCOME.PROVEN) {
    throw new ReconcileError(
      RECONCILE_OUTCOME.PROOF_UNPROVEN,
      `${PROOF.RELEASE_ARTIFACT} is ${artifact.outcome}: ${artifact.because || CFG.UNKNOWN}`,
    );
  }
  return {
    releaseFullObject: full.objectSha,
    releaseArtifactObject: artifact.objectSha,
    artifactReceipt: artifact.receipt,
  };
}

function loadVerifiedCandidate({bundleDir, artifactReceipt, artifactStore}) {
  try {
    return artifactStore.loadAndVerify({bundleDir, artifactProofReceipt: artifactReceipt});
  } catch (error) {
    if (error instanceof ReconcileError) throw error;
    throw new ReconcileError(
      error.code || RECONCILE_OUTCOME.ARTIFACT_DIGEST_MISMATCH, error.message,
    );
  }
}

function resolvePublicationAdapters(adapters) {
  const safe = adapters || {};
  return {
    proofAuthority: safe.proofAuthority || {resolve: resolveProof},
    artifactStore: safe.artifactStore || {loadAndVerify: verifyAndLoadCandidateBundle},
    actionAuthority: safe.actionAuthority || {authorizeAction, isAuthorized},
    npm: requireAdapter(safe.npm, ADAPTER_NAME.NPM),
    docker: requireAdapter(safe.docker, ADAPTER_NAME.DOCKER),
    github: requireAdapter(safe.github, ADAPTER_NAME.GITHUB),
    receiptStore: requireAdapter(safe.receiptStore, ADAPTER_NAME.RECEIPT_STORE),
    onBoundary: safe.onBoundary || null,
  };
}

function buildCandidateContext(loaded, options) {
  const repository = options.repository || CFG.DEFAULT_REPO;
  return {
    sha: loaded.summary.sha, version: loaded.summary.version,
    tag: `${CFG.TAG_PREFIX}${loaded.summary.version}`, distTag: loaded.summary.distTag,
    prerelease: loaded.summary.prerelease,
    packageName: options.packageName || CFG.DEFAULT_PKG,
    repository, repositoryUrl: `https://github.com/${repository}`,
    dockerRepo: options.dockerRepo || CFG.DEFAULT_REPO,
    summary: loaded.summary, paths: loaded.paths, verifiedCandidate: loaded.verifiedCandidate,
  };
}

async function reconcileReleasePublication(options = {}) {
  const authorizedVersion = options.authorizedVersion;
  if (!authorizedVersion) {
    throw new ReconcileError(
      RECONCILE_OUTCOME.AUTHORIZATION_REFUSED, MSG.AUTHORIZE_VERSION_REQUIRED,
    );
  }
  const resolved = resolvePublicationAdapters(options.adapters);
  const proofs = resolveRequiredProofs({
    sha: options.sha, remote: options.remote || CFG.DEFAULT_REMOTE,
    root: options.root || process.cwd(), proofAuthority: resolved.proofAuthority,
  });
  const loaded = loadVerifiedCandidate({
    bundleDir: options.bundleDir, artifactReceipt: proofs.artifactReceipt,
    artifactStore: resolved.artifactStore,
  });
  const candidate = buildCandidateContext(loaded, options);
  const authorizedTag = `${CFG.TAG_PREFIX}${authorizedVersion}`;
  const npmResult = await reconcileNpmChannel({
    candidate, authorizedVersion, npm: resolved.npm, actionAuthority: resolved.actionAuthority,
    onBoundary: resolved.onBoundary,
  });
  const dockerResult = await reconcileDockerChannel({
    candidate, authorizedTag, docker: resolved.docker, actionAuthority: resolved.actionAuthority,
    onBoundary: resolved.onBoundary,
  });
  const githubResult = await reconcileGitHubChannel({
    candidate, authorizedTag, github: resolved.github, actionAuthority: resolved.actionAuthority,
    onBoundary: resolved.onBoundary,
  });
  const anyChannelMutated = Boolean(
    npmResult.mutated || dockerResult.mutated || githubResult.mutated,
  );
  const receiptResult = await reconcileReceiptChannel({
    candidate, proofs, anyChannelMutated, npm: resolved.npm, docker: resolved.docker,
    github: resolved.github, receiptStore: resolved.receiptStore, onBoundary: resolved.onBoundary,
  });
  return {
    ok: true, outcome: receiptResult.outcome, version: candidate.version,
    tag: candidate.tag, sha: candidate.sha, receipt: receiptResult.receipt,
    channels: {npm: npmResult, docker: dockerResult, github: githubResult, receipt: receiptResult},
  };
}

export {
  BOUNDARY, RECONCILE_OUTCOME, RECONCILE_STATE, ReconcileError,
  buildObservedReceipt, observeDockerTag, observeNpmState,
  reconcileDockerChannel, reconcileGitHubChannel, reconcileNpmChannel,
  reconcileReceiptChannel, reconcileReleasePublication,
};
