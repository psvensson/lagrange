/**
 * Live final-channel verification and remote-confirmed publication receipt
 * reconciliation.
 *
 * Separates remote public receipt verification from local `data/releases/<tag>.json`
 * materialization:
 *  - Reads remote and local receipts independently (local NEVER masks absent remote).
 *  - Distinguishes genuine remote absence from remote unreadability (`CHANNEL_UNAVAILABLE`)
 *    and malformed/disagreeing payloads (`RECEIPT_CONFLICT`).
 *  - Validates LIVE final state across post-tag identity, npm, Docker, GitHub
 *    Releases (including all 5 asset SHA-256 digests and Helm chart), and proof
 *    bindings BEFORE claiming completion or uploading any receipt.
 *  - Confirms remote receipt presence and full agreement AFTER upload (including
 *    ambiguous/lost-response recovery while preserving the first upload error)
 *    BEFORE materializing local `data/releases/<tag>.json`.
 */

import path from 'node:path';

import {nextLagsLatest} from '../checks/release-publication-receipt.js';
import {computeRootFsDigest} from './candidate-bundle.js';
import {
  CHANNEL_OUTCOME,
  CHANNEL_STATE,
  RECEIPT_READ_STATE,
  ReconcileError,
  hasMethod,
  observeNpmState,
  receiptsMatchCandidate,
} from './channel-ordering.js';

const CFG = Object.freeze({
  EMPTY: '',
  COMMA_SPACE: ', ',
  SHA256_PREFIX: 'sha256:',
  LATEST: 'latest',
  RECEIPT_SCHEMA: 'release-publication-receipt/1',
  DIST_TAGS_KEY: 'dist-tags',
  OCI_VER: 'org.opencontainers.image.version',
  OCI_REV: 'org.opencontainers.image.revision',
  UNKNOWN: 'unknown',
  LABEL_NPM: 'npm',
  LABEL_REMOTE_RECEIPT: 'remote receipt',
  LABEL_LOCAL_RECEIPT: 'local receipt',
  METHOD_READ_REMOTE: 'readRemoteReceipt',
  METHOD_READ_LOCAL: 'readLocalReceipt',
  METHOD_UPLOAD_REMOTE: 'uploadRemoteReceipt',
  METHOD_MATERIALIZE_LOCAL: 'materializeLocal',
});

const MSG = Object.freeze({
  RECEIPT_READ_REMOTE_MISSING: 'receiptStore adapter missing readRemoteReceipt()',
  RECEIPT_READ_LOCAL_MISSING: 'receiptStore adapter missing readLocalReceipt()',
  RECEIPT_UPLOAD_REMOTE_MISSING: 'receiptStore adapter missing uploadRemoteReceipt()',
  RECEIPT_STORE_MALFORMED: 'receiptStore returned malformed receipt state',
  REMOTE_ABSENT_AFTER_UPLOAD: 'remote release-receipt.json remains absent after upload',
  MISSING_PUBLISHED_SECTION: 'missing published channel section',
  NPM_SECTION_DISAGREES: 'npm published section disagrees with live state',
  DOCKER_SECTION_DISAGREES: 'docker published section disagrees with live state',
  HELM_SECTION_DISAGREES: 'helm published section disagrees with live state',
  GITHUB_SECTION_DISAGREES: 'github published section disagrees with live state',
  IDENTITY_OR_PROOF_DISAGREES:
    'receipt disagrees on schema, identity, candidate digests, or proofs',
});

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

async function verifyRemoteGitHubAssets(release, expected, github, readChannel) {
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
          code: CHANNEL_OUTCOME.GITHUB_RELEASE_ASSET_CONFLICT,
          detail: `asset ${asset.name} sha256 mismatch: expected ${asset.sha256}, got ${remoteSha}`,
        },
        missingAssets,
      };
    }
  }
  return {conflict: null, missingAssets};
}

function dockerRootFsMatches(remoteInfo, expectedRootFs) {
  if (Array.isArray(remoteInfo.rootFsDiffIds) && remoteInfo.rootFsDiffIds.length > 0) {
    return computeRootFsDigest(remoteInfo.rootFsDiffIds) === expectedRootFs;
  }
  return typeof remoteInfo.rootFsDigest === 'string' && remoteInfo.rootFsDigest === expectedRootFs;
}

function observeDockerTag(candidate, remoteInfo) {
  if (!remoteInfo) return {state: CHANNEL_STATE.ABSENT};
  const labels = remoteInfo.labels || {};
  const hasDistinctManifest = typeof remoteInfo.manifestDigest === 'string' &&
    remoteInfo.manifestDigest.startsWith(CFG.SHA256_PREFIX) &&
    remoteInfo.manifestDigest !== candidate.verifiedCandidate.dockerImageId;
  const matches = remoteInfo.configDigest === candidate.verifiedCandidate.dockerImageId &&
    dockerRootFsMatches(remoteInfo, candidate.verifiedCandidate.dockerRootFsDigest) &&
    labels[CFG.OCI_VER] === candidate.version &&
    labels[CFG.OCI_REV] === candidate.sha &&
    hasDistinctManifest;
  return matches ?
    {state: CHANNEL_STATE.MATCHES_CANDIDATE, manifestDigest: remoteInfo.manifestDigest} :
    {state: CHANNEL_STATE.CONFLICT, code: CHANNEL_OUTCOME.DOCKER_TAG_CONFLICT};
}

function receiptMatchesCandidateAndProofs(receipt, candidate, proofs) {
  if (!receiptsMatchCandidate(receipt, candidate)) return false;
  if (receipt.schema !== CFG.RECEIPT_SCHEMA) return false;
  if (typeof receipt.prerelease === 'boolean' &&
      receipt.prerelease !== Boolean(candidate.prerelease)) {
    return false;
  }
  if (receipt.intended?.distTag !== undefined &&
      receipt.intended.distTag !== candidate.distTag) {
    return false;
  }
  if (!proofs) return true;
  return receipt.proofs?.releaseFullObject === proofs.releaseFullObject &&
    receipt.proofs?.releaseArtifactObject === proofs.releaseArtifactObject;
}

function normalizeReceiptReadResult(raw, label) {
  if (!raw || typeof raw !== 'object') {
    throw new ReconcileError(
      CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE,
      `${label}: ${MSG.RECEIPT_STORE_MALFORMED}`,
    );
  } else if (raw.state === RECEIPT_READ_STATE.ABSENT) {
    return {state: RECEIPT_READ_STATE.ABSENT, receipt: null};
  } else if (raw.state === RECEIPT_READ_STATE.PRESENT &&
      raw.receipt && typeof raw.receipt === 'object' && !Array.isArray(raw.receipt)) {
    return {state: RECEIPT_READ_STATE.PRESENT, receipt: raw.receipt};
  } else {
    throw new ReconcileError(
      CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE,
      `${label}: ${MSG.RECEIPT_STORE_MALFORMED} (${String(raw.state)})`,
    );
  }
}

async function readRemoteReceiptChecked(receiptStore, tag, readChannel) {
  if (!hasMethod(receiptStore, CFG.METHOD_READ_REMOTE)) {
    throw new ReconcileError(CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE, MSG.RECEIPT_READ_REMOTE_MISSING);
  }
  const raw = await readChannel(
    () => receiptStore.readRemoteReceipt(tag), CFG.LABEL_REMOTE_RECEIPT,
  );
  return normalizeReceiptReadResult(raw, CFG.LABEL_REMOTE_RECEIPT);
}

async function readLocalReceiptChecked(receiptStore, tag, readChannel) {
  if (!hasMethod(receiptStore, CFG.METHOD_READ_LOCAL)) {
    throw new ReconcileError(CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE, MSG.RECEIPT_READ_LOCAL_MISSING);
  }
  const raw = await readChannel(
    () => receiptStore.readLocalReceipt(tag), CFG.LABEL_LOCAL_RECEIPT,
  );
  return normalizeReceiptReadResult(raw, CFG.LABEL_LOCAL_RECEIPT);
}

function assertPreMutationReceiptsConsistent({remoteReceipt, localReceipt, candidate, proofs}) {
  if (remoteReceipt.state === RECEIPT_READ_STATE.PRESENT &&
      !receiptMatchesCandidateAndProofs(remoteReceipt.receipt, candidate, proofs)) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.RECEIPT_CONFLICT,
      `existing remote receipt for ${candidate.tag} disagrees on identity, candidate digests, or proofs`,
    );
  }
  if (localReceipt.state === RECEIPT_READ_STATE.PRESENT &&
      !receiptMatchesCandidateAndProofs(localReceipt.receipt, candidate, proofs)) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.RECEIPT_CONFLICT,
      `existing local receipt for ${candidate.tag} disagrees on identity, candidate digests, or proofs`,
    );
  }
}

function buildNpmPublishedEntry(candidate, npmMeta) {
  const distTags = (npmMeta && npmMeta[CFG.DIST_TAGS_KEY]) || {};
  const npmTagsAtVersion = Object.entries(distTags)
    .filter(([, ver]) => ver === candidate.version).map(([tag]) => tag).sort();
  return {
    published: npmTagsAtVersion.length > 0,
    distTags: npmTagsAtVersion,
    latest: distTags.latest || null,
    next: distTags.next || null,
    nextLagging: nextLagsLatest(distTags.next, distTags.latest),
    url: `https://www.npmjs.com/package/${candidate.packageName}/v/${candidate.version}`,
  };
}

function buildDockerPublishedEntry(candidate, dockerVer, dockerLatest) {
  const versionDigest = dockerVer ? (dockerVer.manifestDigest || CFG.EMPTY) : CFG.EMPTY;
  const latestDigest = dockerLatest ? (dockerLatest.manifestDigest || null) : null;
  return {
    published: versionDigest !== CFG.EMPTY,
    digest: versionDigest,
    latestDigest,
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
      latest: ghLatestTag === candidate.tag,
      assets: assetNames,
      url: (ghRelease && ghRelease.url) || null,
    },
  };
}

function validateLiveDockerFinal(candidate, dockerVer, dockerLatest) {
  const dockerVerObs = observeDockerTag(candidate, dockerVer);
  if (dockerVerObs.state !== CHANNEL_STATE.MATCHES_CANDIDATE) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
      `final live Docker ${candidate.dockerRepo}:${candidate.version} verification failed ` +
        `(${dockerVerObs.code || dockerVerObs.state})`,
    );
  }
  if (!candidate.prerelease) {
    const dockerLatestObs = observeDockerTag(candidate, dockerLatest);
    if (dockerLatestObs.state !== CHANNEL_STATE.MATCHES_CANDIDATE ||
        dockerLatestObs.manifestDigest !== dockerVerObs.manifestDigest) {
      throw new ReconcileError(
        CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
        `final live Docker :latest does not match ${candidate.version} (${dockerVerObs.manifestDigest})`,
      );
    }
  } else if (dockerLatest?.labels?.[CFG.OCI_VER] === candidate.version) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
      `prerelease ${candidate.version} unexpectedly occupies Docker :latest`,
    );
  }
}

function isLiveGitHubReleaseInvalid(ghRelease, candidate) {
  return !ghRelease || ghRelease.isDraft || !ghRelease.url ||
    Boolean(ghRelease.isPrerelease) !== Boolean(candidate.prerelease) ||
    Boolean(ghRelease.commitSha && ghRelease.commitSha !== candidate.sha);
}

function validateLiveGitHubFinal(candidate, ghRelease, ghLatestTag, ghAssetsCheck) {
  if (isLiveGitHubReleaseInvalid(ghRelease, candidate)) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
      `final live GitHub Release ${candidate.tag} is missing, draft, or mismatched`,
    );
  }
  if (ghAssetsCheck.conflict) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
      `final live GitHub Release asset conflict: ${ghAssetsCheck.conflict.detail}`,
    );
  }
  if (ghAssetsCheck.missingAssets.length > 0) {
    const names = ghAssetsCheck.missingAssets.map((a) => a.name).join(CFG.COMMA_SPACE);
    throw new ReconcileError(
      CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
      `final live GitHub Release missing verified assets: ${names}`,
    );
  }
  const latestMismatch = (!candidate.prerelease && ghLatestTag !== candidate.tag) ||
    (candidate.prerelease && ghLatestTag === candidate.tag);
  if (latestMismatch) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
      `final live GitHub latest release (${String(ghLatestTag)}) disagrees with ${candidate.tag}`,
    );
  }
}

function validateLiveFinalChannels({
  candidate, npmMeta, dockerVer, dockerLatest, ghRelease, ghLatestTag, ghAssetsCheck,
}) {
  const npmObs = observeNpmState(candidate, npmMeta);
  if (npmObs.state !== CHANNEL_STATE.MATCHES_CANDIDATE) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
      `final live npm verification failed (${npmObs.code || npmObs.state})`,
    );
  }
  validateLiveDockerFinal(candidate, dockerVer, dockerLatest);
  validateLiveGitHubFinal(candidate, ghRelease, ghLatestTag, ghAssetsCheck);
}

async function observeAndValidateFinalReleaseState({
  candidate, proofs, npm, docker, github, recheckPostTagIdentity, readChannel,
}) {
  if (recheckPostTagIdentity) await recheckPostTagIdentity();
  const npmMeta = await readChannel(() => npm.readMetadata(candidate.packageName), CFG.LABEL_NPM);
  const dockerVer = await readChannel(
    () => docker.inspectRemoteTag(candidate.dockerRepo, candidate.version),
    `Docker inspect ${candidate.dockerRepo}:${candidate.version}`,
  );
  const dockerLatest = await readChannel(
    () => docker.inspectRemoteTag(candidate.dockerRepo, CFG.LATEST),
    `Docker inspect ${candidate.dockerRepo}:${CFG.LATEST}`,
  );
  const ghRelease = await readChannel(
    () => github.getRelease(candidate.tag), `GitHub ${candidate.tag}`,
  );
  const ghLatestTag = await readChannel(() => github.getLatestTag(), `GitHub ${CFG.LATEST}`);
  const expected = expectedGitHubAssets(candidate);
  const ghAssetsCheck = ghRelease ?
    await verifyRemoteGitHubAssets(ghRelease, expected, github, readChannel) :
    {conflict: null, missingAssets: expected};

  validateLiveFinalChannels({
    candidate, npmMeta, dockerVer, dockerLatest, ghRelease, ghLatestTag, ghAssetsCheck,
  });

  const {helm, github: ghEntry} = buildGitHubAndHelmEntries(candidate, ghRelease, ghLatestTag);
  return {
    schema: CFG.RECEIPT_SCHEMA,
    tag: candidate.tag,
    sha: candidate.sha,
    version: candidate.version,
    prerelease: Boolean(candidate.prerelease),
    intended: {distTag: candidate.distTag},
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

function npmSectionMatchesLive(npmSection, candidate, liveNpm) {
  return npmSection?.published === true &&
    Array.isArray(npmSection.distTags) &&
    npmSection.distTags.includes(candidate.distTag) &&
    npmSection.url === liveNpm.url;
}

function dockerSectionMatchesLive(dockerSection, liveDocker) {
  return dockerSection?.published === true &&
    dockerSection.digest === liveDocker.digest &&
    Boolean(dockerSection.latestIsThisRelease) === Boolean(liveDocker.latestIsThisRelease) &&
    dockerSection.url === liveDocker.url;
}

function githubSectionMatchesLive(ghSection, candidate, liveGh) {
  const expectedNames = expectedGitHubAssets(candidate).map((asset) => asset.name);
  const receiptAssets = Array.isArray(ghSection?.assets) ? ghSection.assets : [];
  return ghSection?.published === true &&
    Boolean(ghSection.prerelease) === Boolean(candidate.prerelease) &&
    Boolean(ghSection.latest) === Boolean(liveGh.latest) &&
    ghSection.url === liveGh.url &&
    expectedNames.every((name) => receiptAssets.includes(name));
}

function validatePublishedSectionsAgainstLive(receipt, candidate, liveReceipt) {
  const pub = receipt?.published;
  if (!pub || typeof pub !== 'object') return MSG.MISSING_PUBLISHED_SECTION;
  if (!npmSectionMatchesLive(pub.npm, candidate, liveReceipt.published.npm)) {
    return MSG.NPM_SECTION_DISAGREES;
  } else if (!dockerSectionMatchesLive(pub.docker, liveReceipt.published.docker)) {
    return MSG.DOCKER_SECTION_DISAGREES;
  } else if (pub.helm?.published !== true || pub.helm.url !== liveReceipt.published.helm.url) {
    return MSG.HELM_SECTION_DISAGREES;
  } else if (!githubSectionMatchesLive(pub.github, candidate, liveReceipt.published.github)) {
    return MSG.GITHUB_SECTION_DISAGREES;
  } else {
    return null;
  }
}

function validateConfirmedReceiptMatchesLiveState(receipt, candidate, proofs, liveReceipt) {
  if (!receiptMatchesCandidateAndProofs(receipt, candidate, proofs)) {
    return {ok: false, detail: MSG.IDENTITY_OR_PROOF_DISAGREES};
  }
  const sectionMismatch = validatePublishedSectionsAgainstLive(receipt, candidate, liveReceipt);
  if (sectionMismatch) return {ok: false, detail: sectionMismatch};
  return {ok: true};
}

async function syncLocalReceiptAfterRemoteConfirmation({receiptStore, tag, receipt, readChannel}) {
  if (!hasMethod(receiptStore, CFG.METHOD_MATERIALIZE_LOCAL)) return;
  const local = await readLocalReceiptChecked(receiptStore, tag, readChannel);
  if (local.state === RECEIPT_READ_STATE.PRESENT &&
      JSON.stringify(local.receipt) === JSON.stringify(receipt)) {
    return;
  }
  await receiptStore.materializeLocal(tag, receipt);
}

async function uploadAndConfirmRemoteReceipt({
  candidate, proofs, liveReceipt, receiptStore, readChannel,
}) {
  if (!hasMethod(receiptStore, CFG.METHOD_UPLOAD_REMOTE)) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE, MSG.RECEIPT_UPLOAD_REMOTE_MISSING,
    );
  }
  let firstError = null;
  try {
    await receiptStore.uploadRemoteReceipt(candidate.tag, liveReceipt);
  } catch (error) {
    firstError = error;
  }
  let verifiedRemote;
  try {
    verifiedRemote = await readRemoteReceiptChecked(receiptStore, candidate.tag, readChannel);
  } catch (readError) {
    if (firstError) {
      throw new ReconcileError(
        CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE,
        `receipt upload failed (${firstError.message}) and remote verification is unavailable ` +
          `(${readError.message})`,
        {firstError, verificationError: readError},
        firstError,
      );
    }
    throw readError;
  }
  if (verifiedRemote.state === RECEIPT_READ_STATE.ABSENT) {
    const message = firstError ?
      `remote release-receipt.json upload failed and receipt remains absent: ${firstError.message}` :
      MSG.REMOTE_ABSENT_AFTER_UPLOAD;
    throw new ReconcileError(
      CHANNEL_OUTCOME.RECEIPT_UPLOAD_FAILED,
      message,
      firstError ? {firstError} : undefined,
      firstError || undefined,
    );
  }
  const agreement = validateConfirmedReceiptMatchesLiveState(
    verifiedRemote.receipt, candidate, proofs, liveReceipt,
  );
  if (!agreement.ok) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.RECEIPT_CONFLICT,
      `remote release-receipt.json after upload disagrees with candidate: ${agreement.detail}`,
      firstError ? {firstError} : undefined,
      firstError || undefined,
    );
  }
  await syncLocalReceiptAfterRemoteConfirmation({
    receiptStore, tag: candidate.tag, receipt: verifiedRemote.receipt, readChannel,
  });
  return {
    receipt: verifiedRemote.receipt,
    recoveredAfterAmbiguousUpload: Boolean(firstError),
  };
}

/**
 * Reconcile the publication receipt strictly after live final channel
 * validation and remote confirmation.
 */
async function reconcileReceiptChannelVerified({
  candidate, proofs, anyChannelMutated, npm, docker, github, receiptStore,
  onBoundary, recheckOrdering, recheckPostTagIdentity, readChannel, boundaryNames,
}) {
  await onBoundary?.(boundaryNames.BEFORE_RECEIPT, {candidate});
  await recheckOrdering?.();
  const liveReceipt = await observeAndValidateFinalReleaseState({
    candidate, proofs, npm, docker, github, recheckPostTagIdentity, readChannel,
  });
  const remoteBefore = await readRemoteReceiptChecked(receiptStore, candidate.tag, readChannel);
  if (remoteBefore.state === RECEIPT_READ_STATE.PRESENT) {
    const agreement = validateConfirmedReceiptMatchesLiveState(
      remoteBefore.receipt, candidate, proofs, liveReceipt,
    );
    if (!agreement.ok) {
      throw new ReconcileError(
        CHANNEL_OUTCOME.RECEIPT_CONFLICT,
        `existing remote receipt for ${candidate.tag} disagrees: ${agreement.detail}`,
      );
    }
    await syncLocalReceiptAfterRemoteConfirmation({
      receiptStore, tag: candidate.tag, receipt: remoteBefore.receipt, readChannel,
    });
    return {
      state: CHANNEL_STATE.MATCHES_CANDIDATE,
      mutated: false,
      outcome: anyChannelMutated ?
        CHANNEL_OUTCOME.PUBLISHED_COMPLETE :
        CHANNEL_OUTCOME.ALREADY_PUBLISHED_COMPLETE,
      receipt: remoteBefore.receipt,
    };
  }
  const uploaded = await uploadAndConfirmRemoteReceipt({
    candidate, proofs, liveReceipt, receiptStore, readChannel,
  });
  await onBoundary?.(boundaryNames.AFTER_RECEIPT, {candidate, receipt: uploaded.receipt});
  return {
    state: CHANNEL_STATE.MATCHES_CANDIDATE,
    mutated: true,
    recoveredAfterAmbiguousUpload: uploaded.recoveredAfterAmbiguousUpload,
    outcome: CHANNEL_OUTCOME.PUBLISHED_COMPLETE,
    receipt: uploaded.receipt,
  };
}

export {
  assertPreMutationReceiptsConsistent,
  expectedGitHubAssets,
  observeAndValidateFinalReleaseState,
  observeDockerTag,
  readLocalReceiptChecked,
  readRemoteReceiptChecked,
  receiptMatchesCandidateAndProofs,
  reconcileReceiptChannelVerified,
  validateConfirmedReceiptMatchesLiveState,
  verifyRemoteGitHubAssets,
};
