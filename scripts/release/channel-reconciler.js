/**
 * Uniform 4-state release channel reconciler (`ABSENT`, `MATCHES_CANDIDATE`,
 * `CONFLICT`, `UNAVAILABLE`) across npm, Docker Hub, GitHub Releases, Helm,
 * and remote-confirmed publication receipts. Enforces `ActionAuthority`,
 * post-tag canonical repository + annotated remote tag + main-ancestry binding,
 * Phase 0 cross-channel pre-mutation checks, point-of-mutation ordering and
 * tag-identity rechecks, forbids blind overwrite / `--clobber`, and reconciles
 * ambiguous responses.
 */

import path from 'node:path';

import {refuseUnderProbe} from '../../src/test-helpers/probe-guard.js';
import {ACTION, authorizeAction, isAuthorized} from '../action-authority.js';
import {OUTCOME as PROOF_OUTCOME, PROOF, resolveProof} from '../proof-authority.js';
import {BUNDLE_ERROR} from './candidate-bundle-core.js';
import {
  CANONICAL_PACKAGE_NAME, CHANNEL_OUTCOME, CHANNEL_STATE, DETERMINISTIC_NPM_CODES,
  ORDERING_OUTCOME, POST_TAG_OUTCOME, RECEIPT_READ_STATE, ReconcileError,
  classifyNpmPublishError, evaluateChannelOrdering, hasMethod, isValidSha256Digest,
  observeNpmState,
} from './channel-ordering.js';
import {
  readCheckedOutPackageBinding, verifyPostTagIdentity,
} from './post-tag-identity.js';
import {assertReconcileOptionsSafe} from './publish-cli.js';
import {
  assertDockerChannelPrerequisiteMatches, assertDockerVersionPrerequisiteMatches,
  assertNpmPrerequisiteMatches, assertPreMutationReceiptsConsistent, inspectGitHubReleaseState,
  observeAndValidateFinalReleaseState, observeDockerTag, readLocalReceiptChecked,
  readRemoteReceiptChecked, reconcileReceiptChannelVerified,
} from './receipt-verification.js';

const CFG = Object.freeze({
  EMPTY: '', DEFAULT_REPO: 'psvensson/lagrange', DEFAULT_REMOTE: 'origin',
  LATEST: 'latest', TAG_PREFIX: 'v', TGZ_SUFFIX: '.tgz',
  OCI_VER: 'org.opencontainers.image.version', UNKNOWN: 'unknown', COMMA_SPACE: ', ',
  VERSION_FIELD: 'version', TAG_FIELD: 'tag',
});

const METHOD = Object.freeze({
  LIST_RELEASE_TAGS: 'listReleaseTags', INSPECT_RELEASE_TAG: 'inspectReleaseTag',
  GET_LATEST_TAG: 'getLatestTag', OBSERVE_PUBLISHED_CANDIDATE: 'observePublishedCandidate',
  ASSERT_LATEST_MONOTONIC: 'assertLatestMonotonic', UPDATE_DESCRIPTION: 'updateDescription',
  READ_REMOTE_RECEIPT: 'readRemoteReceipt', READ_LOCAL_RECEIPT: 'readLocalReceipt',
  UPLOAD_REMOTE_RECEIPT: 'uploadRemoteReceipt', LOAD_AND_VERIFY: 'loadAndVerify',
});

const ADAPTER_NAME = Object.freeze({
  RELEASE_TAGS: 'releaseTags', NPM: 'npm', DOCKER: 'docker',
  GITHUB: 'github', RECEIPT_STORE: 'receiptStore', ARTIFACT_STORE: 'artifactStore',
});

const MSG = Object.freeze({
  DOCKER_CONFLICT_AFTER_PUSH: 'Docker tag conflicted after push',
  DOCKER_LATEST_CONFLICT: 'Docker :latest claims candidate version with conflicting identity',
  AUTHORIZE_VERSION_REQUIRED: 'publish requires --authorize-version naming the version to publish',
  RELEASE_TAGS_METHOD_MISSING: 'releaseTags adapter missing listReleaseTags()',
  RELEASE_TAGS_INSPECT_MISSING: 'releaseTags adapter missing inspectReleaseTag()',
  GITHUB_LATEST_METHOD_MISSING: 'github adapter missing getLatestTag()',
  ARTIFACT_STORE_METHOD_MISSING: 'artifactStore adapter missing loadAndVerify()',
  RECEIPT_STORE_METHOD_MISSING:
    'receiptStore adapter must provide readRemoteReceipt(), readLocalReceipt(), and uploadRemoteReceipt()',
  PROBE_PUBLISH: 'release publication',
});

const RECONCILE_STATE = CHANNEL_STATE;

const RECONCILE_OUTCOME = Object.freeze({
  ...CHANNEL_OUTCOME,
  ...ORDERING_OUTCOME,
  ...POST_TAG_OUTCOME,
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
  if (!hasMethod(releaseTags, METHOD.LIST_RELEASE_TAGS)) {
    fail(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, MSG.RELEASE_TAGS_METHOD_MISSING);
  }
  return readChannel(() => releaseTags.listReleaseTags(), ADAPTER_NAME.RELEASE_TAGS);
}

const readNpmMetadataChecked = (npm, pkg) =>
  readChannel(() => npm.readMetadata(pkg), ADAPTER_NAME.NPM);

const inspectDockerTagChecked = (docker, repo, tag) =>
  readChannel(() => docker.inspectRemoteTag(repo, tag), `Docker inspect ${repo}:${tag}`);

function readGitHubLatestChecked(github) {
  if (!hasMethod(github, METHOD.GET_LATEST_TAG)) {
    fail(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, MSG.GITHUB_LATEST_METHOD_MISSING);
  }
  return readChannel(() => github.getLatestTag(), `GitHub ${CFG.LATEST}`);
}

function assertOrderingAllowed(candidate, snapshot) {
  const ordering = evaluateChannelOrdering({
    candidate: {
      version: candidate.version, prerelease: candidate.prerelease,
      packageName: candidate.packageName, repositoryUrl: candidate.repositoryUrl,
    },
    ...snapshot,
  });
  if (!ordering.ok) fail(ordering.code, ordering.detail, ordering);
  return ordering;
}

async function recheckOrderingBeforeMutation({
  candidate, releaseTags, npm, docker, github, recheckPostTagIdentity,
}) {
  if (recheckPostTagIdentity) await recheckPostTagIdentity();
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
  return hasMethod(npm, METHOD.OBSERVE_PUBLISHED_CANDIDATE) ?
    npm.observePublishedCandidate(candidate, context) :
    readNpmMetadataChecked(npm, candidate.packageName);
}

function assertNpmNotBlocked(obs) {
  if (obs.state === RECONCILE_STATE.CONFLICT || obs.state === RECONCILE_STATE.UNAVAILABLE) {
    fail(obs.code || RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
      `npm ${obs.state}: ${obs.code || obs.state}`);
  }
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
  assertNpmNotBlocked(obs);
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
  assertNpmNotBlocked(initial);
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
  assertNpmNotBlocked(rechecked);
  const result = await executeNpmPublish({candidate, authorizedVersion, npm});
  await onBoundary?.(BOUNDARY.AFTER_NPM_PUBLISH, {candidate, result});
  return result;
}

function assertDockerLatestNoConflict(candidate, dockerVerObs, dockerLatestInfo) {
  if (dockerLatestInfo === null) return;
  if (!isValidSha256Digest(dockerLatestInfo?.manifestDigest)) {
    fail(RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT, MSG.DOCKER_LATEST_CONFLICT);
  }
  if (dockerLatestInfo.labels?.[CFG.OCI_VER] !== candidate.version) return;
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
  candidate, authorizedTag, docker, npm, actionAuthority, onBoundary, recheckOrdering,
}) {
  const existing = await checkDockerVersionPresentOrConflict(candidate, docker);
  if (existing) return existing;
  authorizeChannel(
    actionAuthority, ACTION.PUBLISH_CONTAINER_IMAGE, CFG.TAG_FIELD, authorizedTag, candidate.tag,
  );
  await onBoundary?.(BOUNDARY.BEFORE_DOCKER_VERSION_PUSH, {candidate});
  const fresh = recheckOrdering ? await recheckOrdering() : null;
  await assertNpmPrerequisiteMatches({candidate, fresh, npm, readChannel});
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
  candidate, versionDigest, docker, npm, recheckOrdering,
}) {
  const fresh = recheckOrdering ? await recheckOrdering() : null;
  await assertNpmPrerequisiteMatches({candidate, fresh, npm, readChannel});
  await assertDockerVersionPrerequisiteMatches({
    candidate, docker, expectedDigest: versionDigest, readChannel,
  });
  if (hasMethod(docker, METHOD.ASSERT_LATEST_MONOTONIC)) {
    await docker.assertLatestMonotonic(candidate.tag);
  }
  const freshLatest = fresh ? fresh.dockerLatestInfo :
    await inspectDockerTagChecked(docker, candidate.dockerRepo, CFG.LATEST);
  assertDockerLatestNoConflict(
    candidate, {state: RECONCILE_STATE.MATCHES_CANDIDATE, manifestDigest: versionDigest},
    freshLatest,
  );
  return freshLatest?.manifestDigest === versionDigest;
}

async function reconcileDockerLatestTag({
  candidate, authorizedTag, versionDigest, docker, npm, actionAuthority, onBoundary,
  recheckOrdering,
}) {
  if (candidate.prerelease) return {mutated: false, latestDigest: null};
  if (hasMethod(docker, METHOD.ASSERT_LATEST_MONOTONIC)) {
    await docker.assertLatestMonotonic(candidate.tag);
  }
  const current = await inspectDockerTagChecked(docker, candidate.dockerRepo, CFG.LATEST);
  const verObs = {state: RECONCILE_STATE.MATCHES_CANDIDATE, manifestDigest: versionDigest};
  assertDockerLatestNoConflict(candidate, verObs, current);
  if (current?.manifestDigest === versionDigest) {
    return {mutated: false, latestDigest: versionDigest};
  }
  authorizeChannel(
    actionAuthority, ACTION.PUBLISH_CONTAINER_IMAGE, CFG.TAG_FIELD, authorizedTag, candidate.tag,
  );
  await onBoundary?.(BOUNDARY.BEFORE_DOCKER_LATEST_PUSH, {candidate, versionDigest});
  const alreadyLatest = await recheckDockerLatestBeforePush({
    candidate, versionDigest, docker, npm, recheckOrdering,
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
  candidate, authorizedTag, docker, npm = null, actionAuthority, onBoundary, recheckOrdering,
}) {
  const versionResult = await reconcileDockerVersionTag({
    candidate, authorizedTag, docker, npm, actionAuthority, onBoundary, recheckOrdering,
  });
  await onBoundary?.(BOUNDARY.AFTER_DOCKER_VERSION_PUSH, {candidate, versionResult});
  const latestResult = await reconcileDockerLatestTag({
    candidate, authorizedTag, versionDigest: versionResult.manifestDigest,
    docker, npm, actionAuthority, onBoundary, recheckOrdering,
  });
  await onBoundary?.(BOUNDARY.AFTER_DOCKER_LATEST_PUSH, {candidate, latestResult});
  const dockerMutated = versionResult.mutated || latestResult.mutated;
  let descError = null;
  if (!candidate.prerelease && dockerMutated && hasMethod(docker, METHOD.UPDATE_DESCRIPTION)) {
    await onBoundary?.(BOUNDARY.BEFORE_DOCKER_OVERVIEW_PATCH, {candidate});
    const fresh = recheckOrdering ? await recheckOrdering() : null;
    await assertNpmPrerequisiteMatches({candidate, fresh, npm, readChannel});
    await assertDockerChannelPrerequisiteMatches({
      candidate, fresh, docker, expectedDigest: versionResult.manifestDigest, readChannel,
    });
    descError = await captureError(() => docker.updateDescription({
      dockerRepo: candidate.dockerRepo, overviewPath: candidate.paths.dockerhubOverview,
    }));
  }
  return {
    state: RECONCILE_STATE.MATCHES_CANDIDATE,
    mutated: dockerMutated,
    versionDigest: versionResult.manifestDigest,
    latestDigest: latestResult.latestDigest,
    ...(descError ? {descriptionWarning: descError.message} : {}),
  };
}

const inspectGitHubRelease = (candidate, github) =>
  inspectGitHubReleaseState({candidate, github, readChannel});

async function recheckUpstreamBeforeGitHub({candidate, npm, docker, recheckOrdering}) {
  const fresh = recheckOrdering ? await recheckOrdering() : null;
  await assertNpmPrerequisiteMatches({candidate, fresh, npm, readChannel});
  await assertDockerChannelPrerequisiteMatches({candidate, fresh, docker, readChannel});
}

async function ensureDraftRelease({
  candidate, authorizedTag, github, npm, docker, actionAuthority, onBoundary, recheckOrdering,
}) {
  authorizeChannel(
    actionAuthority, ACTION.CREATE_PUBLIC_RELEASE, CFG.TAG_FIELD, authorizedTag, candidate.tag,
  );
  await onBoundary?.(BOUNDARY.BEFORE_GITHUB_DRAFT_CREATE, {candidate});
  await recheckUpstreamBeforeGitHub({candidate, npm, docker, recheckOrdering});
  const preCreate = await inspectGitHubRelease(candidate, github);
  if (preCreate.state === RECONCILE_STATE.CONFLICT) fail(preCreate.code, preCreate.detail);
  if (preCreate.release) return {...preCreate, mutated: false};
  const createError = await captureError(() => github.createDraftRelease({
    tag: candidate.tag, title: `Lagrange ${candidate.tag}`,
    notesPath: candidate.paths.releaseNotes, prerelease: candidate.prerelease, sha: candidate.sha,
  }));
  const after = await inspectGitHubRelease(candidate, github);
  if (after.state === RECONCILE_STATE.CONFLICT) fail(after.code, after.detail);
  if (!after.release) {
    fail(RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
      `GitHub draft create failed: ${createError?.message || RECONCILE_STATE.ABSENT}`);
  }
  return {...after, mutated: true};
}

async function uploadMissingAssets({
  candidate, authorizedTag, missingAssets, github, npm, docker,
  actionAuthority, onBoundary, recheckOrdering,
}) {
  if (missingAssets.length === 0) return false;
  authorizeChannel(
    actionAuthority, ACTION.CREATE_PUBLIC_RELEASE, CFG.TAG_FIELD, authorizedTag, candidate.tag,
  );
  let uploadedAny = false;
  for (const asset of missingAssets) {
    await onBoundary?.(BOUNDARY.BEFORE_GITHUB_ASSET_UPLOAD, {candidate, assetName: asset.name});
    await recheckUpstreamBeforeGitHub({candidate, npm, docker, recheckOrdering});
    const preUpload = await inspectGitHubRelease(candidate, github);
    if (preUpload.state === RECONCILE_STATE.CONFLICT) fail(preUpload.code, preUpload.detail);
    if (!preUpload.release) {
      fail(
        RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
        `GitHub release ${candidate.tag} disappeared before asset upload`,
      );
    }
    if ((preUpload.missingAssets || []).length === 0) break;
    if (!preUpload.missingAssets.some((entry) => entry.name === asset.name)) continue;
    uploadedAny = true;
    const uploadError = await captureError(() => github.uploadAsset({
      tag: candidate.tag, assetName: asset.name, filePath: asset.filePath,
    }));
    if (uploadError) {
      const check = await inspectGitHubRelease(candidate, github);
      if (check.state === RECONCILE_STATE.CONFLICT) fail(check.code, check.detail);
      if ((check.missingAssets || []).some((entry) => entry.name === asset.name)) {
        fail(RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
          `GitHub asset upload failed for ${asset.name}: ${uploadError.message}`);
      }
    }
    await onBoundary?.(BOUNDARY.AFTER_GITHUB_ASSET_UPLOAD, {candidate, assetName: asset.name});
  }
  return uploadedAny;
}

async function finalizeGitHubRelease({
  candidate, authorizedTag, github, npm, docker, actionAuthority, onBoundary, recheckOrdering,
}) {
  authorizeChannel(
    actionAuthority, ACTION.CREATE_PUBLIC_RELEASE, CFG.TAG_FIELD, authorizedTag, candidate.tag,
  );
  await onBoundary?.(BOUNDARY.BEFORE_GITHUB_FINALIZE, {candidate});
  await recheckUpstreamBeforeGitHub({candidate, npm, docker, recheckOrdering});
  const preFinalize = await inspectGitHubRelease(candidate, github);
  if (preFinalize.state === RECONCILE_STATE.CONFLICT) fail(preFinalize.code, preFinalize.detail);
  if (!preFinalize.release || preFinalize.missingAssets.length > 0) {
    const names = (preFinalize.missingAssets || []).map((a) => a.name).join(CFG.COMMA_SPACE);
    fail(RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED, !preFinalize.release ?
      `GitHub release ${candidate.tag} disappeared before finalize` :
      `missing assets before finalize: ${names}`);
  }
  if (preFinalize.state === RECONCILE_STATE.MATCHES_CANDIDATE) {
    return {release: preFinalize.release, mutated: false};
  }
  const editError = await captureError(() => github.finalizeRelease({
    tag: candidate.tag, title: `Lagrange ${candidate.tag}`,
    notesPath: candidate.paths.releaseNotes, prerelease: candidate.prerelease,
  }));
  const after = await inspectGitHubRelease(candidate, github);
  if (after.state === RECONCILE_STATE.CONFLICT) fail(after.code, after.detail);
  if (after.state !== RECONCILE_STATE.MATCHES_CANDIDATE) {
    fail(RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED,
      `GitHub release finalize failed: ${editError?.message || CFG.UNKNOWN}`);
  }
  await onBoundary?.(BOUNDARY.AFTER_GITHUB_FINALIZE, {candidate, release: after.release});
  return {release: after.release, mutated: true};
}

async function reconcileGitHubChannel({
  candidate, authorizedTag, github, npm = null, docker = null,
  actionAuthority, onBoundary, recheckOrdering,
}) {
  let state = await inspectGitHubRelease(candidate, github);
  if (state.state === RECONCILE_STATE.CONFLICT) fail(state.code, state.detail);
  if (state.state === RECONCILE_STATE.MATCHES_CANDIDATE) {
    return {state: RECONCILE_STATE.MATCHES_CANDIDATE, mutated: false, release: state.release};
  }
  const ghCtx = {
    candidate, authorizedTag, github, npm, docker, actionAuthority, onBoundary, recheckOrdering,
  };
  let mutated = false;
  if (!state.release) {
    const draft = await ensureDraftRelease(ghCtx);
    state = draft;
    mutated = draft.mutated;
  }
  mutated = (await uploadMissingAssets({...ghCtx, missingAssets: state.missingAssets})) || mutated;
  const verified = await inspectGitHubRelease(candidate, github);
  if (verified.state === RECONCILE_STATE.CONFLICT) fail(verified.code, verified.detail);
  if (verified.missingAssets.length > 0) {
    const names = verified.missingAssets.map((a) => a.name).join(CFG.COMMA_SPACE);
    fail(RECONCILE_OUTCOME.GITHUB_RELEASE_FAILED, `missing assets before finalize: ${names}`);
  }
  const finalized = verified.state !== RECONCILE_STATE.MATCHES_CANDIDATE ?
    await finalizeGitHubRelease(ghCtx) : {release: verified.release, mutated: false};
  return {
    state: RECONCILE_STATE.MATCHES_CANDIDATE,
    mutated: mutated || finalized.mutated,
    release: finalized.release,
  };
}

/**
 * Observe and validate live release state across npm, docker, helm, and github,
 * returning the canonical observed publication receipt.
 */
function buildObservedReceipt({candidate, proofs, npm, docker, github, recheckPostTagIdentity}) {
  return observeAndValidateFinalReleaseState({
    candidate, proofs, npm, docker, github, recheckPostTagIdentity, readChannel,
  });
}

function reconcileReceiptChannel({
  candidate, proofs, anyChannelMutated, npm, docker, github, receiptStore, onBoundary,
  recheckOrdering, recheckPostTagIdentity,
}) {
  return reconcileReceiptChannelVerified({
    candidate, proofs, anyChannelMutated, npm, docker, github, receiptStore,
    onBoundary, recheckOrdering, recheckPostTagIdentity, readChannel, boundaryNames: BOUNDARY,
  });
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
    releaseFullSubjectSha: full.subjectSha,
    releaseFullResolution: full.resolution || null,
    releaseFullProvenBy: full.provenBy || null,
    releaseArtifactObject: artifact.objectSha,
    releaseArtifactSubjectSha: artifact.subjectSha,
    releaseArtifactResolution: artifact.resolution || null,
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

function requireAdapterMethod(raw, name, method, missingMsg) {
  const adapter = requireAdapter(raw, name);
  if (!hasMethod(adapter, method)) fail(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, missingMsg);
  return adapter;
}

function resolvePublicationAdapters(adapters) {
  const safe = adapters || {};
  const releaseTags = requireAdapterMethod(
    safe.releaseTags, ADAPTER_NAME.RELEASE_TAGS,
    METHOD.LIST_RELEASE_TAGS, MSG.RELEASE_TAGS_METHOD_MISSING,
  );
  if (!hasMethod(releaseTags, METHOD.INSPECT_RELEASE_TAG)) {
    fail(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, MSG.RELEASE_TAGS_INSPECT_MISSING);
  }
  const github = requireAdapterMethod(
    safe.github, ADAPTER_NAME.GITHUB, METHOD.GET_LATEST_TAG, MSG.GITHUB_LATEST_METHOD_MISSING,
  );
  const artifactStore = requireAdapterMethod(
    safe.artifactStore, ADAPTER_NAME.ARTIFACT_STORE,
    METHOD.LOAD_AND_VERIFY, MSG.ARTIFACT_STORE_METHOD_MISSING,
  );
  const receiptStore = requireAdapter(safe.receiptStore, ADAPTER_NAME.RECEIPT_STORE);
  if (!hasMethod(receiptStore, METHOD.READ_REMOTE_RECEIPT) ||
      !hasMethod(receiptStore, METHOD.READ_LOCAL_RECEIPT) ||
      !hasMethod(receiptStore, METHOD.UPLOAD_REMOTE_RECEIPT)) {
    fail(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, MSG.RECEIPT_STORE_METHOD_MISSING);
  }
  return {
    proofAuthority: safe.proofAuthority || {resolve: resolveProof},
    actionAuthority: safe.actionAuthority || {authorizeAction, isAuthorized},
    releaseTags, github, receiptStore, artifactStore,
    npm: requireAdapter(safe.npm, ADAPTER_NAME.NPM),
    docker: requireAdapter(safe.docker, ADAPTER_NAME.DOCKER),
    onBoundary: safe.onBoundary || null,
  };
}

function buildCandidateContext(loaded, options, checkedOutPackage) {
  const packageName = checkedOutPackage.packageName;
  if (packageName !== CANONICAL_PACKAGE_NAME ||
      (options.packageName !== undefined && options.packageName !== null &&
        options.packageName !== packageName)) {
    fail(
      RECONCILE_OUTCOME.PACKAGE_NAME_MISMATCH,
      `npm package identity "${String(options.packageName || packageName)}" ` +
        `must equal "${CANONICAL_PACKAGE_NAME}"`,
    );
  }
  const expectedTarball = `${packageName}-${loaded.summary.version}${CFG.TGZ_SUFFIX}`;
  const actualTarball = path.basename(String(loaded.summary.artifacts?.npmTarball?.file || ''));
  if (actualTarball !== expectedTarball) {
    fail(
      RECONCILE_OUTCOME.PACKAGE_NAME_MISMATCH,
      `packed npm tarball "${actualTarball}" disagrees with "${expectedTarball}"`,
    );
  }
  const repository = checkedOutPackage.canonicalRepository;
  return {
    sha: loaded.summary.sha, version: loaded.summary.version,
    tag: `${CFG.TAG_PREFIX}${loaded.summary.version}`, distTag: loaded.summary.distTag,
    prerelease: loaded.summary.prerelease, packageName, repository,
    repositoryUrl: `https://github.com/${repository}`,
    dockerRepo: options.dockerRepo || CFG.DEFAULT_REPO,
    summary: loaded.summary, paths: loaded.paths, verifiedCandidate: loaded.verifiedCandidate,
  };
}

async function verifyPreMutationGate({
  candidate, expectedSha, authorizedVersion, authorizedTag, checkedOutPackage, proofs,
  resolved, env,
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
  const tagBaseline = await verifyPostTagIdentity({
    candidate, expectedSha, authorizedVersion, checkedOutPackage, proofs,
    releaseTags: resolved.releaseTags, env,
  });
  const releaseTags = await readReleaseTagsChecked(resolved.releaseTags);
  const npmMeta = await readNpmMetadataChecked(resolved.npm, candidate.packageName);
  const dockerVerInfo = await inspectDockerTagChecked(
    resolved.docker, candidate.dockerRepo, candidate.version,
  );
  const dockerLatestInfo = await inspectDockerTagChecked(
    resolved.docker, candidate.dockerRepo, CFG.LATEST,
  );
  const ghState = await inspectGitHubRelease(candidate, resolved.github);
  const githubLatestTag = await readGitHubLatestChecked(resolved.github);
  const remoteReceipt = await readRemoteReceiptChecked(
    resolved.receiptStore, candidate.tag, readChannel,
  );
  const localReceipt = await readLocalReceiptChecked(
    resolved.receiptStore, candidate.tag, readChannel,
  );
  assertOrderingAllowed(candidate, {releaseTags, npmMeta, dockerLatestInfo, githubLatestTag});
  const npmObs = observeNpmState(candidate, npmMeta);
  assertNpmNotBlocked(npmObs);
  const dockerVerObs = observeDockerTag(candidate, dockerVerInfo);
  if (dockerVerObs.state === RECONCILE_STATE.CONFLICT) {
    fail(RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT,
      `Docker tag ${candidate.dockerRepo}:${candidate.version} has conflicting content`);
  }
  assertDockerLatestNoConflict(candidate, dockerVerObs, dockerLatestInfo);
  if (ghState.state === RECONCILE_STATE.CONFLICT) fail(ghState.code, ghState.detail);
  assertPreMutationReceiptsConsistent({
    remoteReceipt, localReceipt, candidate, proofs,
    npmObs, dockerVerObs, dockerLatestInfo, ghState, githubLatestTag,
  });
  return tagBaseline;
}

async function reconcileReleasePublication(options = {}) {
  const env = options.env || process.env;
  try {
    assertReconcileOptionsSafe(options, env);
  } catch (error) {
    fail(error.code || RECONCILE_OUTCOME.INVALID_CLI_ARGUMENT, error.message);
  }
  const authorizedVersion = options.authorizedVersion;
  if (!authorizedVersion) {
    fail(RECONCILE_OUTCOME.AUTHORIZATION_REFUSED, MSG.AUTHORIZE_VERSION_REQUIRED);
  }
  refuseUnderProbe(MSG.PROBE_PUBLISH, env);
  refuseUnderProbe(MSG.PROBE_PUBLISH);
  const root = options.root || process.cwd();
  const resolved = resolvePublicationAdapters(options.adapters);
  const checkedOutPackage = readCheckedOutPackageBinding(
    root, options.repository, options.packageName,
  );
  const proofs = resolveRequiredProofs({
    sha: options.sha, remote: options.remote || CFG.DEFAULT_REMOTE,
    root, proofAuthority: resolved.proofAuthority,
  });
  const loaded = loadVerifiedCandidate({
    bundleDir: options.bundleDir, artifactReceipt: proofs.artifactReceipt,
    expectedSha: options.sha, artifactStore: resolved.artifactStore,
  });
  const candidate = buildCandidateContext(loaded, options, checkedOutPackage);
  const authorizedTag = `${CFG.TAG_PREFIX}${authorizedVersion}`;
  const tagBaseline = await verifyPreMutationGate({
    candidate, expectedSha: options.sha, authorizedVersion, authorizedTag,
    checkedOutPackage, proofs, resolved, env,
  });
  const recheckPostTagIdentity = () => verifyPostTagIdentity({
    candidate, expectedSha: options.sha, authorizedVersion, checkedOutPackage, proofs,
    releaseTags: resolved.releaseTags, baseline: tagBaseline, env,
  });
  const recheckOrdering = () => recheckOrderingBeforeMutation({
    candidate, releaseTags: resolved.releaseTags,
    npm: resolved.npm, docker: resolved.docker, github: resolved.github,
    recheckPostTagIdentity,
  });
  const shared = {
    candidate, actionAuthority: resolved.actionAuthority,
    onBoundary: resolved.onBoundary, recheckOrdering,
  };
  const npmResult = await reconcileNpmChannel({...shared, authorizedVersion, npm: resolved.npm});
  const dockerResult = await reconcileDockerChannel({
    ...shared, authorizedTag, docker: resolved.docker, npm: resolved.npm,
  });
  const githubResult = await reconcileGitHubChannel({
    ...shared, authorizedTag, github: resolved.github, npm: resolved.npm, docker: resolved.docker,
  });
  const anyChannelMutated = Boolean(
    npmResult.mutated || dockerResult.mutated || githubResult.mutated,
  );
  const receiptResult = await reconcileReceiptChannel({
    candidate, proofs, anyChannelMutated, npm: resolved.npm, docker: resolved.docker,
    github: resolved.github, receiptStore: resolved.receiptStore,
    onBoundary: resolved.onBoundary, recheckOrdering, recheckPostTagIdentity,
  });
  return {
    ok: true, outcome: receiptResult.outcome, version: candidate.version,
    tag: candidate.tag, sha: candidate.sha, tagIdentity: tagBaseline,
    receipt: receiptResult.receipt,
    channels: {npm: npmResult, docker: dockerResult, github: githubResult, receipt: receiptResult},
  };
}

export {
  BOUNDARY, RECEIPT_READ_STATE, RECONCILE_OUTCOME, RECONCILE_STATE, ReconcileError,
  buildObservedReceipt, observeDockerTag, observeNpmState,
  reconcileDockerChannel, reconcileGitHubChannel, reconcileNpmChannel,
  reconcileReceiptChannel, reconcileReleasePublication,
};
