/**
 * Uniform 4-state release channel reconciler (`ABSENT`, `MATCHES_CANDIDATE`,
 * `CONFLICT`, `UNAVAILABLE`) across npm, Docker Hub, GitHub Releases, and
 * observed publication receipts. Enforces `ActionAuthority`, Phase 0
 * cross-channel pre-mutation checks, point-of-mutation ordering rechecks,
 * forbids blind overwrite / `--clobber`, and reconciles ambiguous responses.
 */

import path from 'node:path';

import {ACTION, authorizeAction, isAuthorized} from '../action-authority.js';
import {nextLagsLatest} from '../checks/release-publication-receipt.js';
import {OUTCOME as PROOF_OUTCOME, PROOF, resolveProof} from '../proof-authority.js';
import {
  BUNDLE_ERROR, computeRootFsDigest, verifyAndLoadCandidateBundle,
} from './candidate-bundle.js';
import {
  CHANNEL_OUTCOME, CHANNEL_STATE, DETERMINISTIC_NPM_CODES, ORDERING_OUTCOME,
  classifyNpmPublishError, evaluateChannelOrdering, observeNpmState,
  receiptShowsAllFourPublished, receiptsMatchCandidate,
} from './channel-ordering.js';

const CFG = Object.freeze({
  SHA256_PREFIX: 'sha256:', EMPTY: '', DEFAULT_PKG: 'lagrange-server',
  DEFAULT_REPO: 'psvensson/lagrange', DEFAULT_REMOTE: 'origin', LATEST: 'latest',
  TAG_PREFIX: 'v', RECEIPT_SCHEMA: 'release-publication-receipt/1', ERR_NAME: 'ReconcileError',
  OCI_VER: 'org.opencontainers.image.version', OCI_REV: 'org.opencontainers.image.revision',
  UNKNOWN: 'unknown', COMMA_SPACE: ', ', DIST_TAGS_KEY: 'dist-tags',
  VERSION_FIELD: 'version', TAG_FIELD: 'tag',
});

const ADAPTER_NAME = Object.freeze({
  RELEASE_TAGS: 'releaseTags', NPM: 'npm', DOCKER: 'docker',
  GITHUB: 'github', RECEIPT_STORE: 'receiptStore',
});

const MSG = Object.freeze({
  DOCKER_CONFLICT_AFTER_PUSH: 'Docker tag conflicted after push',
  DOCKER_LATEST_CONFLICT: 'Docker :latest claims candidate version with conflicting identity',
  AUTHORIZE_VERSION_REQUIRED: 'publish requires --authorize-version naming the version to publish',
  RELEASE_TAGS_METHOD_MISSING: 'releaseTags adapter missing listReleaseTags()',
  GITHUB_LATEST_METHOD_MISSING: 'github adapter missing getLatestTag()',
});

const RECONCILE_STATE = CHANNEL_STATE;

const RECONCILE_OUTCOME = Object.freeze({
  ...CHANNEL_OUTCOME, ...ORDERING_OUTCOME,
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
  BEFORE_DOCKER_OVERVIEW_PATCH: 'before-docker-overview-patch',
  BEFORE_GITHUB_DRAFT_CREATE: 'before-github-draft-create',
  BEFORE_GITHUB_ASSET_UPLOAD: 'before-github-asset-upload',
  AFTER_GITHUB_ASSET_UPLOAD: 'after-github-asset-upload',
  BEFORE_GITHUB_FINALIZE: 'before-github-finalize', AFTER_GITHUB_FINALIZE: 'after-github-finalize',
  BEFORE_RECEIPT: 'before-receipt', AFTER_RECEIPT: 'after-receipt',
});

class ReconcileError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = CFG.ERR_NAME;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function fail(code, message, details = undefined) {
  throw new ReconcileError(code, message, details);
}

function authorizeChannel(authority, action, field, authorizedValue, candidateValue) {
  const decision = authority.authorizeAction({
    action, signal: {action, [field]: authorizedValue}, context: {[field]: candidateValue},
  });
  if (!authority.isAuthorized(decision)) {
    const why = decision?.because || decision?.requires || CFG.EMPTY;
    fail(
      RECONCILE_OUTCOME.AUTHORIZATION_REFUSED,
      `${action} refused (${decision?.outcome || CFG.UNKNOWN}): ${why}`,
      decision,
    );
  }
}

function requireAdapter(adapter, name) {
  if (!adapter) fail(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, `missing channel adapter: ${name}`);
  return adapter;
}

async function readChannel(fn, label) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ReconcileError) throw error;
    fail(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, `${label} unavailable: ${error.message}`);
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

function readReleaseTagsChecked(releaseTags) {
  if (typeof releaseTags?.listReleaseTags !== 'function') {
    fail(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, MSG.RELEASE_TAGS_METHOD_MISSING);
  }
  return readChannel(() => releaseTags.listReleaseTags(), ADAPTER_NAME.RELEASE_TAGS);
}
const readNpmMetadataChecked = (npm, pkg) =>
  readChannel(() => npm.readMetadata(pkg), ADAPTER_NAME.NPM);
const inspectDockerTagChecked = (docker, repo, tag) =>
  readChannel(() => docker.inspectRemoteTag(repo, tag), `Docker inspect ${repo}:${tag}`);
function readGitHubLatestChecked(github) {
  if (typeof github?.getLatestTag !== 'function') {
    fail(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, MSG.GITHUB_LATEST_METHOD_MISSING);
  }
  return readChannel(() => github.getLatestTag(), `GitHub ${CFG.LATEST}`);
}
const readExistingReceiptChecked = (store, tag) =>
  readChannel(() => store.readExisting(tag), ADAPTER_NAME.RECEIPT_STORE);

function assertOrderingAllowed(candidate, snapshot) {
  const ordering = evaluateChannelOrdering({
    candidate: {version: candidate.version, prerelease: candidate.prerelease},
    ...snapshot,
  });
  if (!ordering.ok) fail(ordering.code, ordering.detail, ordering);
  return ordering;
}

async function recheckOrderingBeforeMutation({candidate, releaseTags, npm, docker, github}) {
  const tags = await readReleaseTagsChecked(releaseTags);
  const npmMeta = await readNpmMetadataChecked(npm, candidate.packageName);
  const dockerLatestInfo = await inspectDockerTagChecked(docker, candidate.dockerRepo, CFG.LATEST);
  const githubLatestTag = await readGitHubLatestChecked(github);
  assertOrderingAllowed(candidate, {
    releaseTags: tags, npmMeta, dockerLatestInfo, githubLatestTag,
  });
  return {npmMeta, dockerLatestInfo, githubLatestTag};
}

async function observeNpmPostPublish(npm, candidate, context) {
  return npm.observePublishedCandidate ?
    npm.observePublishedCandidate(candidate, context) :
    readNpmMetadataChecked(npm, candidate.packageName);
}

async function reconcileNpmAfterAmbiguous(npm, candidate, publishError) {
  const code = classifyNpmPublishError(publishError);
  if (DETERMINISTIC_NPM_CODES.has(code)) fail(code, publishError.message || code);
  const obs = observeNpmState(candidate, await observeNpmPostPublish(npm, candidate, publishError));
  if (obs.state === RECONCILE_STATE.MATCHES_CANDIDATE) {
    return {
      state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: true,
      outcome: RECONCILE_OUTCOME.PUBLISHED_MATCH_AFTER_AMBIGUOUS_RESPONSE, distTags: obs.distTags,
    };
  }
  if (obs.state === RECONCILE_STATE.CONFLICT) {
    fail(obs.code, `npm conflict after ambiguous publish: ${obs.code}`);
  }
  fail(RECONCILE_OUTCOME.PUBLISH_FAILED,
    `npm publish failed and version remains absent: ${publishError.message || CFG.EMPTY}`);
}

async function executeNpmPublish({candidate, authorizedVersion, npm}) {
  try {
    await npm.publish({
      tarballPath: candidate.paths.npmTarball, version: candidate.version,
      distTag: candidate.distTag, gitHead: candidate.sha,
      integrity: candidate.verifiedCandidate.npmTarballSha512, authorizedVersion,
    });
    const postMeta = await observeNpmPostPublish(npm, candidate, {status: 0});
    const post = observeNpmState(candidate, postMeta);
    if (post.state !== RECONCILE_STATE.MATCHES_CANDIDATE) {
      fail(post.code || RECONCILE_OUTCOME.PUBLISH_FAILED,
        `npm publish did not converge (${post.code || post.state})`);
    }
    return {
      state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: true,
      outcome: RECONCILE_OUTCOME.PUBLISHED_MATCH, distTags: post.distTags,
    };
  } catch (error) {
    if (error instanceof ReconcileError) throw error;
    return reconcileNpmAfterAmbiguous(npm, candidate, error);
  }
}

function matchedNpmResult(observed) {
  return {
    state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: false,
    outcome: RECONCILE_OUTCOME.ALREADY_PUBLISHED_MATCH, distTags: observed.distTags,
  };
}

async function reconcileNpmChannel({
  candidate, authorizedVersion, npm, actionAuthority, onBoundary, recheckOrdering,
}) {
  const initialMeta = await readNpmMetadataChecked(npm, candidate.packageName);
  const initial = observeNpmState(candidate, initialMeta);
  if (initial.state === RECONCILE_STATE.MATCHES_CANDIDATE) return matchedNpmResult(initial);
  if (initial.state === RECONCILE_STATE.CONFLICT) {
    fail(initial.code, `npm pre-publish conflict: ${initial.code}`);
  }
  authorizeChannel(
    actionAuthority, ACTION.PUBLISH_PACKAGE, CFG.VERSION_FIELD,
    authorizedVersion, candidate.version,
  );
  await onBoundary?.(BOUNDARY.BEFORE_NPM_PUBLISH, {candidate});
  const fresh = recheckOrdering ? await recheckOrdering() : null;
  const freshMeta = fresh ?
    fresh.npmMeta : await readNpmMetadataChecked(npm, candidate.packageName);
  const rechecked = observeNpmState(candidate, freshMeta);
  if (rechecked.state === RECONCILE_STATE.MATCHES_CANDIDATE) return matchedNpmResult(rechecked);
  if (rechecked.state === RECONCILE_STATE.CONFLICT) {
    fail(rechecked.code, `npm conflict before publish: ${rechecked.code}`);
  }
  const result = await executeNpmPublish({candidate, authorizedVersion, npm});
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
    rootFsMatches && labels[CFG.OCI_VER] === candidate.version &&
    labels[CFG.OCI_REV] === candidate.sha &&
    typeof remoteInfo.manifestDigest === 'string' &&
    remoteInfo.manifestDigest.startsWith(CFG.SHA256_PREFIX);
  return matches ?
    {state: RECONCILE_STATE.MATCHES_CANDIDATE, manifestDigest: remoteInfo.manifestDigest} :
    {state: RECONCILE_STATE.CONFLICT, code: RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT};
}

function assertDockerLatestNoConflict(candidate, dockerVerObs, dockerLatestInfo) {
  if (!dockerLatestInfo || dockerLatestInfo.labels?.[CFG.OCI_VER] !== candidate.version) return;
  const obs = observeDockerTag(candidate, dockerLatestInfo);
  if (obs.state !== RECONCILE_STATE.MATCHES_CANDIDATE) {
    fail(RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT, MSG.DOCKER_LATEST_CONFLICT);
  }
  if (dockerVerObs.state === RECONCILE_STATE.MATCHES_CANDIDATE &&
      dockerLatestInfo.manifestDigest !== dockerVerObs.manifestDigest) {
    fail(RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT, MSG.DOCKER_LATEST_CONFLICT);
  }
}

async function checkDockerVersionPresentOrConflict(candidate, docker) {
  const info = await inspectDockerTagChecked(docker, candidate.dockerRepo, candidate.version);
  const obs = observeDockerTag(candidate, info);
  if (obs.state === RECONCILE_STATE.MATCHES_CANDIDATE) {
    return {mutated: false, manifestDigest: obs.manifestDigest};
  }
  if (obs.state === RECONCILE_STATE.CONFLICT) {
    fail(
      RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT,
      `Docker tag ${candidate.dockerRepo}:${candidate.version} has conflicting content`,
    );
  }
  return null;
}

async function reconcileDockerVersionTag({
  candidate, authorizedTag, docker, actionAuthority, onBoundary, recheckOrdering,
}) {
  const existing = await checkDockerVersionPresentOrConflict(candidate, docker);
  if (existing) return existing;
  authorizeChannel(
    actionAuthority, ACTION.PUBLISH_CONTAINER_IMAGE, CFG.TAG_FIELD, authorizedTag, candidate.tag,
  );
  await onBoundary?.(BOUNDARY.BEFORE_DOCKER_VERSION_PUSH, {candidate});
  await recheckOrdering?.();
  const rechecked = await checkDockerVersionPresentOrConflict(candidate, docker);
  if (rechecked) return rechecked;
  const pushError = await captureError(
    () => docker.pushTag(candidate.dockerRepo, candidate.version),
  );
  const post = observeDockerTag(
    candidate, await inspectDockerTagChecked(docker, candidate.dockerRepo, candidate.version),
  );
  if (post.state === RECONCILE_STATE.MATCHES_CANDIDATE) {
    return {mutated: true, manifestDigest: post.manifestDigest, recovered: Boolean(pushError)};
  }
  if (post.state === RECONCILE_STATE.CONFLICT) {
    fail(RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT, MSG.DOCKER_CONFLICT_AFTER_PUSH);
  }
  fail(
    RECONCILE_OUTCOME.DOCKER_PUSH_FAILED,
    `Docker push failed for ${candidate.dockerRepo}:${candidate.version}: ` +
      `${pushError?.message || RECONCILE_STATE.ABSENT}`,
  );
}

async function recheckDockerLatestBeforePush({
  candidate, versionDigest, docker, recheckOrdering,
}) {
  const fresh = recheckOrdering ? await recheckOrdering() : null;
  if (docker.assertLatestMonotonic) await docker.assertLatestMonotonic(candidate.tag);
  const freshLatest = fresh ? fresh.dockerLatestInfo :
    await inspectDockerTagChecked(docker, candidate.dockerRepo, CFG.LATEST);
  if (freshLatest?.manifestDigest === versionDigest) return true;
  assertDockerLatestNoConflict(
    candidate, {state: RECONCILE_STATE.MATCHES_CANDIDATE, manifestDigest: versionDigest},
    freshLatest,
  );
  return false;
}

async function reconcileDockerLatestTag({
  candidate, authorizedTag, versionDigest, docker, actionAuthority, onBoundary, recheckOrdering,
}) {
  if (candidate.prerelease) return {mutated: false, latestDigest: null};
  if (docker.assertLatestMonotonic) await docker.assertLatestMonotonic(candidate.tag);
  const current = await inspectDockerTagChecked(docker, candidate.dockerRepo, CFG.LATEST);
  if (current?.manifestDigest === versionDigest) {
    return {mutated: false, latestDigest: versionDigest};
  }
  authorizeChannel(
    actionAuthority, ACTION.PUBLISH_CONTAINER_IMAGE, CFG.TAG_FIELD, authorizedTag, candidate.tag,
  );
  await onBoundary?.(BOUNDARY.BEFORE_DOCKER_LATEST_PUSH, {candidate, versionDigest});
  const alreadyLatest = await recheckDockerLatestBeforePush({
    candidate, versionDigest, docker, recheckOrdering,
  });
  if (alreadyLatest) return {mutated: false, latestDigest: versionDigest};
  const pushError = await captureError(
    () => docker.pushLatest(candidate.dockerRepo, candidate.version),
  );
  const after = await inspectDockerTagChecked(docker, candidate.dockerRepo, CFG.LATEST);
  if (after?.manifestDigest === versionDigest) return {mutated: true, latestDigest: versionDigest};
  fail(RECONCILE_OUTCOME.DOCKER_PUSH_FAILED,
    `Docker :latest did not converge to ${versionDigest}: ${pushError?.message || CFG.UNKNOWN}`);
}

async function reconcileDockerChannel({
  candidate, authorizedTag, docker, actionAuthority, onBoundary, recheckOrdering,
}) {
  const versionResult = await reconcileDockerVersionTag({
    candidate, authorizedTag, docker, actionAuthority, onBoundary, recheckOrdering,
  });
  await onBoundary?.(BOUNDARY.AFTER_DOCKER_VERSION_PUSH, {candidate, versionResult});
  const latestResult = await reconcileDockerLatestTag({
    candidate, authorizedTag, versionDigest: versionResult.manifestDigest,
    docker, actionAuthority, onBoundary, recheckOrdering,
  });
  await onBoundary?.(BOUNDARY.AFTER_DOCKER_LATEST_PUSH, {candidate, latestResult});
  let descError = null;
  if (!candidate.prerelease && docker.updateDescription) {
    await onBoundary?.(BOUNDARY.BEFORE_DOCKER_OVERVIEW_PATCH, {candidate});
    await recheckOrdering?.();
    descError = await captureError(() => docker.updateDescription({
      dockerRepo: candidate.dockerRepo, overviewPath: candidate.paths.dockerhubOverview,
    }));
  }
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
      await readChannel(() => github.getAssetSha256(release, remote), `GitHub ${asset.name}`);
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

async function classifyGitHubReleaseAssets(release, expected, candidate, github) {
  const {conflict, missingAssets} = await verifyRemoteGitHubAssets(release, expected, github);
  const complete = missingAssets.length === 0 && !release.isDraft &&
    Boolean(release.isPrerelease) === Boolean(candidate.prerelease);
  return conflict ?
    {state: RECONCILE_STATE.CONFLICT, code: conflict.code, detail: conflict.detail} :
    {
      state: complete ? RECONCILE_STATE.MATCHES_CANDIDATE : RECONCILE_STATE.ABSENT,
      release, missingAssets,
    };
}

async function inspectGitHubReleaseState({candidate, github}) {
  const release = await readChannel(
    () => github.getRelease(candidate.tag), `GitHub ${candidate.tag}`,
  );
  const expected = expectedGitHubAssets(candidate);
  if (!release) return {state: RECONCILE_STATE.ABSENT, release: null, missingAssets: expected};
  else if (release.commitSha && release.commitSha !== candidate.sha) {
    return {
      state: RECONCILE_STATE.CONFLICT, code: RECONCILE_OUTCOME.GITHUB_RELEASE_COMMIT_CONFLICT,
      detail: `release targets ${release.commitSha}, expected ${candidate.sha}`,
    };
  } else return classifyGitHubReleaseAssets(release, expected, candidate, github);
}

async function ensureDraftRelease({
  candidate, authorizedTag, github, actionAuthority, onBoundary, recheckOrdering,
}) {
  authorizeChannel(
    actionAuthority, ACTION.CREATE_PUBLIC_RELEASE, CFG.TAG_FIELD, authorizedTag, candidate.tag,
  );
  await onBoundary?.(BOUNDARY.BEFORE_GITHUB_DRAFT_CREATE, {candidate});
  await recheckOrdering?.();
  const createError = await captureError(() => github.createDraftRelease({
    tag: candidate.tag, title: `Lagrange ${candidate.tag}`,
    notesPath: candidate.paths.releaseNotes, prerelease: candidate.prerelease, sha: candidate.sha,
  }));
  const after = await inspectGitHubReleaseState({candidate, github});
  if (after.state === RECONCILE_STATE.CONFLICT) fail(after.code, after.detail);
  if (!after.release) {
    fail(RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
      `GitHub draft create failed: ${createError?.message || RECONCILE_STATE.ABSENT}`);
  }
  return after;
}

async function uploadMissingAssets({
  candidate, authorizedTag, missingAssets, github, actionAuthority, onBoundary, recheckOrdering,
}) {
  if (missingAssets.length === 0) return false;
  authorizeChannel(
    actionAuthority, ACTION.CREATE_PUBLIC_RELEASE, CFG.TAG_FIELD, authorizedTag, candidate.tag,
  );
  for (const asset of missingAssets) {
    await onBoundary?.(BOUNDARY.BEFORE_GITHUB_ASSET_UPLOAD, {candidate, assetName: asset.name});
    await recheckOrdering?.();
    const uploadError = await captureError(() => github.uploadAsset({
      tag: candidate.tag, assetName: asset.name, filePath: asset.filePath,
    }));
    if (uploadError) {
      const check = await inspectGitHubReleaseState({candidate, github});
      if (check.state === RECONCILE_STATE.CONFLICT) fail(check.code, check.detail);
      if ((check.missingAssets || []).some((entry) => entry.name === asset.name)) {
        fail(RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
          `GitHub asset upload failed for ${asset.name}: ${uploadError.message}`);
      }
    }
    await onBoundary?.(BOUNDARY.AFTER_GITHUB_ASSET_UPLOAD, {candidate, assetName: asset.name});
  }
  return true;
}

async function finalizeGitHubRelease({
  candidate, authorizedTag, github, actionAuthority, onBoundary, recheckOrdering,
}) {
  authorizeChannel(
    actionAuthority, ACTION.CREATE_PUBLIC_RELEASE, CFG.TAG_FIELD, authorizedTag, candidate.tag,
  );
  await onBoundary?.(BOUNDARY.BEFORE_GITHUB_FINALIZE, {candidate});
  await recheckOrdering?.();
  const editError = await captureError(() => github.finalizeRelease({
    tag: candidate.tag, title: `Lagrange ${candidate.tag}`,
    notesPath: candidate.paths.releaseNotes, prerelease: candidate.prerelease,
  }));
  const after = await inspectGitHubReleaseState({candidate, github});
  if (after.state === RECONCILE_STATE.CONFLICT) fail(after.code, after.detail);
  if (after.state !== RECONCILE_STATE.MATCHES_CANDIDATE) {
    fail(RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
      `GitHub release finalize failed: ${editError?.message || CFG.UNKNOWN}`);
  }
  await onBoundary?.(BOUNDARY.AFTER_GITHUB_FINALIZE, {candidate, release: after.release});
  return after.release;
}

async function reconcileGitHubChannel({
  candidate, authorizedTag, github, actionAuthority, onBoundary, recheckOrdering,
}) {
  let state = await inspectGitHubReleaseState({candidate, github});
  if (state.state === RECONCILE_STATE.CONFLICT) fail(state.code, state.detail);
  if (state.state === RECONCILE_STATE.MATCHES_CANDIDATE) {
    return {state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: false, release: state.release};
  }
  let mutated = false;
  if (!state.release) {
    state = await ensureDraftRelease({
      candidate, authorizedTag, github, actionAuthority, onBoundary, recheckOrdering,
    });
    mutated = true;
  }
  mutated = (await uploadMissingAssets({
    candidate, authorizedTag, missingAssets: state.missingAssets,
    github, actionAuthority, onBoundary, recheckOrdering,
  })) || mutated;
  const verified = await inspectGitHubReleaseState({candidate, github});
  if (verified.state === RECONCILE_STATE.CONFLICT) fail(verified.code, verified.detail);
  if (verified.missingAssets.length > 0) {
    const names = verified.missingAssets.map((a) => a.name).join(CFG.COMMA_SPACE);
    fail(RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED, `missing assets before finalize: ${names}`);
  }
  const needsFinalize = verified.state !== RECONCILE_STATE.MATCHES_CANDIDATE;
  const release = needsFinalize ?
    await finalizeGitHubRelease({
      candidate, authorizedTag, github, actionAuthority, onBoundary, recheckOrdering,
    }) :
    verified.release;
  return {state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: mutated || needsFinalize, release};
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
  const ghRelease = await readChannel(
    () => github.getRelease(candidate.tag), `GitHub ${candidate.tag}`,
  );
  const ghLatestTag = await readGitHubLatestChecked(github);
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
      helm, github: ghEntry,
    },
  };
}

async function reconcileReceiptChannel({
  candidate, proofs, anyChannelMutated, npm, docker, github, receiptStore, onBoundary,
  recheckOrdering,
}) {
  await onBoundary?.(BOUNDARY.BEFORE_RECEIPT, {candidate});
  await recheckOrdering?.();
  const existing = await readExistingReceiptChecked(receiptStore, candidate.tag);
  if (existing && !receiptsMatchCandidate(existing, candidate)) {
    fail(RECONCILE_OUTCOME.RECEIPT_CONFLICT,
      `existing receipt for ${candidate.tag} disagrees on sha or verifiedCandidate`);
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
    fail(RECONCILE_OUTCOME.PROOF_UNPROVEN,
      `${PROOF.RELEASE_FULL} is ${full.outcome}: ${full.because || CFG.UNKNOWN}`);
  }
  const artifact = proofAuthority.resolve({
    proofId: PROOF.RELEASE_ARTIFACT, sha, remote, cwd: root,
  });
  if (artifact.outcome !== PROOF_OUTCOME.PROVEN) {
    fail(RECONCILE_OUTCOME.PROOF_UNPROVEN,
      `${PROOF.RELEASE_ARTIFACT} is ${artifact.outcome}: ${artifact.because || CFG.UNKNOWN}`);
  }
  return {
    releaseFullObject: full.objectSha,
    releaseArtifactObject: artifact.objectSha,
    artifactReceipt: artifact.receipt,
  };
}

function loadVerifiedCandidate({bundleDir, artifactReceipt, expectedSha, artifactStore}) {
  try {
    return artifactStore.loadAndVerify({
      bundleDir, artifactProofReceipt: artifactReceipt, expectedSha,
    });
  } catch (error) {
    if (error instanceof ReconcileError) throw error;
    fail(error.code || RECONCILE_OUTCOME.ARTIFACT_DIGEST_MISMATCH, error.message);
  }
}

function resolvePublicationAdapters(adapters) {
  const safe = adapters || {};
  const releaseTags = requireAdapter(safe.releaseTags, ADAPTER_NAME.RELEASE_TAGS);
  if (typeof releaseTags.listReleaseTags !== 'function') {
    fail(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, MSG.RELEASE_TAGS_METHOD_MISSING);
  }
  const github = requireAdapter(safe.github, ADAPTER_NAME.GITHUB);
  if (typeof github.getLatestTag !== 'function') {
    fail(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, MSG.GITHUB_LATEST_METHOD_MISSING);
  }
  return {
    proofAuthority: safe.proofAuthority || {resolve: resolveProof},
    artifactStore: safe.artifactStore || {loadAndVerify: verifyAndLoadCandidateBundle},
    actionAuthority: safe.actionAuthority || {authorizeAction, isAuthorized},
    releaseTags, github,
    npm: requireAdapter(safe.npm, ADAPTER_NAME.NPM),
    docker: requireAdapter(safe.docker, ADAPTER_NAME.DOCKER),
    receiptStore: requireAdapter(safe.receiptStore, ADAPTER_NAME.RECEIPT_STORE),
    onBoundary: safe.onBoundary || null,
  };
}

function buildCandidateContext(loaded, options) {
  const repository = options.repository || CFG.DEFAULT_REPO;
  return {
    sha: loaded.summary.sha, version: loaded.summary.version,
    tag: `${CFG.TAG_PREFIX}${loaded.summary.version}`, distTag: loaded.summary.distTag,
    prerelease: loaded.summary.prerelease, packageName: options.packageName || CFG.DEFAULT_PKG,
    repository, repositoryUrl: `https://github.com/${repository}`,
    dockerRepo: options.dockerRepo || CFG.DEFAULT_REPO,
    summary: loaded.summary, paths: loaded.paths, verifiedCandidate: loaded.verifiedCandidate,
  };
}

async function verifyPreMutationGate({
  candidate, expectedSha, authorizedVersion, authorizedTag, resolved,
}) {
  if (!expectedSha || candidate.sha !== expectedSha) {
    fail(RECONCILE_OUTCOME.ARTIFACT_DIGEST_MISMATCH,
      `candidate bundle sha ${candidate.sha} does not match requested sha ${String(expectedSha)}`);
  }
  authorizeChannel(resolved.actionAuthority, ACTION.PUBLISH_PACKAGE, CFG.VERSION_FIELD,
    authorizedVersion, candidate.version);
  authorizeChannel(resolved.actionAuthority, ACTION.PUBLISH_CONTAINER_IMAGE, CFG.TAG_FIELD,
    authorizedTag, candidate.tag);
  authorizeChannel(resolved.actionAuthority, ACTION.CREATE_PUBLIC_RELEASE, CFG.TAG_FIELD,
    authorizedTag, candidate.tag);
  const releaseTags = await readReleaseTagsChecked(resolved.releaseTags);
  const npmMeta = await readNpmMetadataChecked(resolved.npm, candidate.packageName);
  const dockerVerInfo = await inspectDockerTagChecked(
    resolved.docker, candidate.dockerRepo, candidate.version);
  const dockerLatestInfo = await inspectDockerTagChecked(
    resolved.docker, candidate.dockerRepo, CFG.LATEST);
  const ghState = await inspectGitHubReleaseState({candidate, github: resolved.github});
  const githubLatestTag = await readGitHubLatestChecked(resolved.github);
  const existingReceipt = await readExistingReceiptChecked(resolved.receiptStore, candidate.tag);
  assertOrderingAllowed(candidate, {releaseTags, npmMeta, dockerLatestInfo, githubLatestTag});
  const npmObs = observeNpmState(candidate, npmMeta);
  if (npmObs.state === RECONCILE_STATE.CONFLICT) fail(npmObs.code, `npm conflict: ${npmObs.code}`);
  const dockerVerObs = observeDockerTag(candidate, dockerVerInfo);
  if (dockerVerObs.state === RECONCILE_STATE.CONFLICT) {
    fail(RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT,
      `Docker tag ${candidate.dockerRepo}:${candidate.version} has conflicting content`);
  }
  assertDockerLatestNoConflict(candidate, dockerVerObs, dockerLatestInfo);
  if (ghState.state === RECONCILE_STATE.CONFLICT) fail(ghState.code, ghState.detail);
  if (existingReceipt && !receiptsMatchCandidate(existingReceipt, candidate)) {
    fail(RECONCILE_OUTCOME.RECEIPT_CONFLICT,
      `existing receipt for ${candidate.tag} disagrees on sha or verifiedCandidate`);
  }
}

async function reconcileReleasePublication(options = {}) {
  const authorizedVersion = options.authorizedVersion;
  if (!authorizedVersion) {
    fail(RECONCILE_OUTCOME.AUTHORIZATION_REFUSED, MSG.AUTHORIZE_VERSION_REQUIRED);
  }
  const resolved = resolvePublicationAdapters(options.adapters);
  const proofs = resolveRequiredProofs({
    sha: options.sha, remote: options.remote || CFG.DEFAULT_REMOTE,
    root: options.root || process.cwd(), proofAuthority: resolved.proofAuthority,
  });
  const loaded = loadVerifiedCandidate({
    bundleDir: options.bundleDir, artifactReceipt: proofs.artifactReceipt,
    expectedSha: options.sha, artifactStore: resolved.artifactStore,
  });
  const candidate = buildCandidateContext(loaded, options);
  const authorizedTag = `${CFG.TAG_PREFIX}${authorizedVersion}`;
  await verifyPreMutationGate({
    candidate, expectedSha: options.sha, authorizedVersion, authorizedTag, resolved,
  });
  const recheckOrdering = () => recheckOrderingBeforeMutation({
    candidate, releaseTags: resolved.releaseTags,
    npm: resolved.npm, docker: resolved.docker, github: resolved.github,
  });
  const shared = {
    candidate, actionAuthority: resolved.actionAuthority,
    onBoundary: resolved.onBoundary, recheckOrdering,
  };
  const npmResult = await reconcileNpmChannel({...shared, authorizedVersion, npm: resolved.npm});
  const dockerResult = await reconcileDockerChannel({
    ...shared, authorizedTag, docker: resolved.docker,
  });
  const githubResult = await reconcileGitHubChannel({
    ...shared, authorizedTag, github: resolved.github,
  });
  const anyChannelMutated = Boolean(
    npmResult.mutated || dockerResult.mutated || githubResult.mutated,
  );
  const receiptResult = await reconcileReceiptChannel({
    candidate, proofs, anyChannelMutated, npm: resolved.npm, docker: resolved.docker,
    github: resolved.github, receiptStore: resolved.receiptStore,
    onBoundary: resolved.onBoundary, recheckOrdering,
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
