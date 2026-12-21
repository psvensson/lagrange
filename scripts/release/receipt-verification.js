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
  EMPTY: '', COMMA_SPACE: ', ', SHA256_PREFIX: 'sha256:', LATEST: 'latest', NEXT: 'next',
  RECEIPT_SCHEMA: 'release-publication-receipt/1', DIST_TAGS_KEY: 'dist-tags',
  OCI_VER: 'org.opencontainers.image.version', OCI_REV: 'org.opencontainers.image.revision',
  UNKNOWN: 'unknown', LABEL_NPM: 'npm',
  LABEL_REMOTE_RECEIPT: 'remote receipt', LABEL_LOCAL_RECEIPT: 'local receipt',
  METHOD_READ_REMOTE: 'readRemoteReceipt', METHOD_READ_LOCAL: 'readLocalReceipt',
  METHOD_UPLOAD_REMOTE: 'uploadRemoteReceipt', METHOD_MATERIALIZE_LOCAL: 'materializeLocal',
});

const PATTERNS = Object.freeze({SHA256_DIGEST: /^sha256:[0-9a-f]{64}$/u});

const MSG = Object.freeze({
  RECEIPT_READ_REMOTE_MISSING: 'receiptStore adapter missing readRemoteReceipt()',
  RECEIPT_READ_LOCAL_MISSING: 'receiptStore adapter missing readLocalReceipt()',
  RECEIPT_UPLOAD_REMOTE_MISSING: 'receiptStore adapter missing uploadRemoteReceipt()',
  RECEIPT_STORE_MALFORMED: 'receiptStore returned malformed receipt state',
  REMOTE_ABSENT_AFTER_UPLOAD: 'remote release-receipt.json remains absent after upload',
  MISSING_PUBLISHED_SECTION: 'missing published channel section',
  NPM_SECTION_INVALID: 'npm published section fails pointer or URL invariants',
  DOCKER_SECTION_INVALID: 'docker published section fails digest, pointer, or URL invariants',
  HELM_SECTION_INVALID: 'helm published section fails URL or published invariants',
  GITHUB_SECTION_INVALID: 'github published section fails flags, URL, or assets invariants',
  NPM_SECTION_DISAGREES: 'npm published section disagrees with live state',
  DOCKER_SECTION_DISAGREES: 'docker published section disagrees with live state',
  HELM_SECTION_DISAGREES: 'helm published section disagrees with live state',
  GITHUB_SECTION_DISAGREES: 'github published section disagrees with live state',
  IDENTITY_OR_PROOF_DISAGREES:
    'receipt disagrees on schema, identity, candidate digests, or proofs',
  NPM_INCOMPLETE_COMPLETION: 'claims completion while live npm does not match candidate',
});

const expectedNpmUrl = (c) =>
  `https://www.npmjs.com/package/${c.packageName}/v/${c.version}`;
const expectedDockerUrl = (c) =>
  `https://hub.docker.com/r/${c.dockerRepo}/tags?name=${c.version}`;
const expectedHelmUrl = (c) =>
  `https://github.com/${c.repository}/releases/download/${c.tag}/${path.basename(c.summary.artifacts.helmChart.file)}`;
const expectedGitHubUrl = (c) => `https://github.com/${c.repository}/releases/tag/${c.tag}`;
const isValidSha256Digest = (value) =>
  typeof value === 'string' && PATTERNS.SHA256_DIGEST.test(value);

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

async function classifyGitHubReleaseAssets(release, expected, candidate, github, readChannel) {
  const {conflict, missingAssets} = await verifyRemoteGitHubAssets(
    release, expected, github, readChannel,
  );
  const complete = missingAssets.length === 0 && !release.isDraft &&
    Boolean(release.isPrerelease) === Boolean(candidate.prerelease);
  return conflict ?
    {state: CHANNEL_STATE.CONFLICT, code: conflict.code, detail: conflict.detail} :
    {state: complete ? CHANNEL_STATE.MATCHES_CANDIDATE : CHANNEL_STATE.ABSENT,
      release, missingAssets};
}

async function inspectGitHubReleaseState({candidate, github, readChannel}) {
  const release = await readChannel(
    () => github.getRelease(candidate.tag), `GitHub ${candidate.tag}`,
  );
  const expected = expectedGitHubAssets(candidate);
  if (!release) return {state: CHANNEL_STATE.ABSENT, release: null, missingAssets: expected};
  else if (release.commitSha && release.commitSha !== candidate.sha) {
    return {
      state: CHANNEL_STATE.CONFLICT, code: CHANNEL_OUTCOME.GITHUB_RELEASE_COMMIT_CONFLICT,
      detail: `release targets ${release.commitSha}, expected ${candidate.sha}`,
    };
  } else if (!release.isDraft && release.url !== expectedGitHubUrl(candidate)) {
    return {
      state: CHANNEL_STATE.CONFLICT, code: CHANNEL_OUTCOME.GITHUB_RELEASE_FAILED,
      detail: `public release URL ${String(release.url)} does not match ` +
        expectedGitHubUrl(candidate),
    };
  } else return classifyGitHubReleaseAssets(release, expected, candidate, github, readChannel);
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
  const hasDistinctManifest = isValidSha256Digest(remoteInfo.manifestDigest) &&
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
      CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE, `${label}: ${MSG.RECEIPT_STORE_MALFORMED}`,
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

async function readReceiptFieldChecked(receiptStore, tag, method, missingMsg, label, readChannel) {
  if (!hasMethod(receiptStore, method)) {
    throw new ReconcileError(CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE, missingMsg);
  }
  const raw = await readChannel(() => receiptStore[method](tag), label);
  return normalizeReceiptReadResult(raw, label);
}

const readRemoteReceiptChecked = (receiptStore, tag, readChannel) => readReceiptFieldChecked(
  receiptStore, tag, CFG.METHOD_READ_REMOTE, MSG.RECEIPT_READ_REMOTE_MISSING,
  CFG.LABEL_REMOTE_RECEIPT, readChannel,
);

const readLocalReceiptChecked = (receiptStore, tag, readChannel) => readReceiptFieldChecked(
  receiptStore, tag, CFG.METHOD_READ_LOCAL, MSG.RECEIPT_READ_LOCAL_MISSING,
  CFG.LABEL_LOCAL_RECEIPT, readChannel,
);

function validateNpmSectionStructure(npmSection, candidate) {
  if (npmSection?.published !== true || !Array.isArray(npmSection.distTags) ||
      !npmSection.distTags.includes(candidate.distTag) ||
      npmSection.url !== expectedNpmUrl(candidate)) {
    return false;
  }
  const expectedLag = nextLagsLatest(npmSection.next ?? null, npmSection.latest ?? null);
  if (typeof npmSection.nextLagging === 'boolean' && npmSection.nextLagging !== expectedLag) {
    return false;
  }
  if (!candidate.prerelease) {
    if (npmSection.latest !== candidate.version) return false;
    if (npmSection.distTags.includes(CFG.NEXT) && npmSection.next !== candidate.version) {
      return false;
    }
    return true;
  }
  return npmSection.next === candidate.version &&
    npmSection.latest !== candidate.version &&
    !npmSection.distTags.includes(CFG.LATEST);
}

function validateDockerSectionStructure(dockerSection, candidate) {
  if (dockerSection?.published !== true ||
      !isValidSha256Digest(dockerSection.digest) ||
      dockerSection.digest === candidate.verifiedCandidate.dockerImageId ||
      dockerSection.url !== expectedDockerUrl(candidate)) {
    return false;
  }
  if (!candidate.prerelease) {
    return dockerSection.latestIsThisRelease === true &&
      dockerSection.latestDigest === dockerSection.digest;
  }
  const latestDigestValid = dockerSection.latestDigest === null ||
    isValidSha256Digest(dockerSection.latestDigest);
  return dockerSection.latestIsThisRelease === false &&
    dockerSection.latestDigest !== dockerSection.digest &&
    latestDigestValid;
}

function validateHelmSectionStructure(helmSection, candidate) {
  return helmSection?.published === true && helmSection.url === expectedHelmUrl(candidate);
}

function validateGitHubSectionStructure(ghSection, candidate) {
  const expectedNames = expectedGitHubAssets(candidate).map((asset) => asset.name);
  const receiptAssets = Array.isArray(ghSection?.assets) ? ghSection.assets : [];
  return ghSection?.published === true &&
    ghSection.prerelease === Boolean(candidate.prerelease) &&
    ghSection.latest === !candidate.prerelease &&
    ghSection.url === expectedGitHubUrl(candidate) &&
    expectedNames.every((name) => receiptAssets.includes(name));
}

function validateReceiptPublishedStructure(receipt, candidate) {
  const pub = receipt?.published;
  if (!pub || typeof pub !== 'object' || Array.isArray(pub)) {
    return {ok: false, detail: MSG.MISSING_PUBLISHED_SECTION};
  } else if (!validateNpmSectionStructure(pub.npm, candidate)) {
    return {ok: false, detail: MSG.NPM_SECTION_INVALID};
  } else if (!validateDockerSectionStructure(pub.docker, candidate)) {
    return {ok: false, detail: MSG.DOCKER_SECTION_INVALID};
  } else if (!validateHelmSectionStructure(pub.helm, candidate)) {
    return {ok: false, detail: MSG.HELM_SECTION_INVALID};
  } else if (!validateGitHubSectionStructure(pub.github, candidate)) {
    return {ok: false, detail: MSG.GITHUB_SECTION_INVALID};
  } else return {ok: true};
}

function checkPreMutationDockerAgreement(pub, candidate, dockerVerObs, dockerLatestInfo) {
  if (dockerVerObs?.state !== CHANNEL_STATE.MATCHES_CANDIDATE) {
    return `claims completion while live Docker ${candidate.version} does not match candidate`;
  }
  if (pub.docker.digest !== dockerVerObs.manifestDigest) {
    return `docker.digest (${pub.docker.digest}) disagrees with live Docker tag (${dockerVerObs.manifestDigest})`;
  }
  if (!candidate.prerelease) {
    const latestObs = observeDockerTag(candidate, dockerLatestInfo);
    if (latestObs.state !== CHANNEL_STATE.MATCHES_CANDIDATE ||
        pub.docker.latestDigest !== latestObs.manifestDigest) {
      return `docker.latestDigest (${String(pub.docker.latestDigest)}) disagrees with live Docker :latest`;
    }
  } else if (dockerLatestInfo?.labels?.[CFG.OCI_VER] === candidate.version) {
    return `prerelease ${candidate.version} unexpectedly occupies live Docker :latest`;
  }
  return null;
}

function checkPreMutationGitHubAgreement(pub, candidate, ghState, githubLatestTag) {
  if (ghState?.state !== CHANNEL_STATE.MATCHES_CANDIDATE || !ghState.release?.url) {
    return `claims completion while live GitHub Release ${candidate.tag} is incomplete or draft`;
  }
  if (pub.github.url !== ghState.release.url) {
    return `github.url (${pub.github.url}) disagrees with live GitHub Release (${ghState.release.url})`;
  }
  const latestAgrees = candidate.prerelease ?
    githubLatestTag !== candidate.tag : githubLatestTag === candidate.tag;
  if (!latestAgrees) {
    return `github.latest disagrees with live GitHub latest (${String(githubLatestTag)})`;
  }
  return null;
}

function assertPreMutationReceiptMatchesLive({
  receipt, label, candidate, proofs, npmObs, dockerVerObs, dockerLatestInfo,
  ghState, githubLatestTag,
}) {
  if (!receiptMatchesCandidateAndProofs(receipt, candidate, proofs)) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.RECEIPT_CONFLICT,
      `existing ${label} for ${candidate.tag} disagrees on identity, candidate digests, or proofs`,
    );
  }
  const structure = validateReceiptPublishedStructure(receipt, candidate);
  if (!structure.ok) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.RECEIPT_CONFLICT,
      `existing ${label} for ${candidate.tag} is inconsistent: ${structure.detail}`,
    );
  }
  const pub = receipt.published;
  const mismatch = (npmObs?.state !== CHANNEL_STATE.MATCHES_CANDIDATE ?
    MSG.NPM_INCOMPLETE_COMPLETION : null) ||
    checkPreMutationDockerAgreement(pub, candidate, dockerVerObs, dockerLatestInfo) ||
    checkPreMutationGitHubAgreement(pub, candidate, ghState, githubLatestTag);
  if (mismatch) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.RECEIPT_CONFLICT,
      `existing ${label} for ${candidate.tag} ${mismatch}`,
    );
  }
}

function assertPreMutationReceiptsConsistent({
  remoteReceipt, localReceipt, candidate, proofs,
  npmObs = null, dockerVerObs = null, dockerLatestInfo = null,
  ghState = null, githubLatestTag = null,
}) {
  const shared = {
    candidate, proofs, npmObs, dockerVerObs, dockerLatestInfo, ghState, githubLatestTag,
  };
  if (remoteReceipt.state === RECEIPT_READ_STATE.PRESENT) {
    assertPreMutationReceiptMatchesLive({
      ...shared, receipt: remoteReceipt.receipt, label: CFG.LABEL_REMOTE_RECEIPT,
    });
  }
  if (localReceipt.state === RECEIPT_READ_STATE.PRESENT) {
    assertPreMutationReceiptMatchesLive({
      ...shared, receipt: localReceipt.receipt, label: CFG.LABEL_LOCAL_RECEIPT,
    });
  }
  if (remoteReceipt.state === RECEIPT_READ_STATE.PRESENT &&
      localReceipt.state === RECEIPT_READ_STATE.PRESENT) {
    const remPub = remoteReceipt.receipt.published;
    const locPub = localReceipt.receipt.published;
    if (remPub.docker.digest !== locPub.docker.digest ||
        remPub.github.url !== locPub.github.url) {
      throw new ReconcileError(
        CHANNEL_OUTCOME.RECEIPT_CONFLICT,
        `existing remote and local receipts for ${candidate.tag} disagree on published pointers`,
      );
    }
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
    url: expectedNpmUrl(candidate),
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
    url: expectedDockerUrl(candidate),
  };
}

function buildGitHubAndHelmEntries(candidate, ghRelease, ghLatestTag) {
  const assetNames = (ghRelease && Array.isArray(ghRelease.assets) ? ghRelease.assets : [])
    .map((asset) => asset.name);
  const helmAsset = path.basename(candidate.summary.artifacts.helmChart.file);
  return {
    helm: {
      published: assetNames.includes(helmAsset),
      url: expectedHelmUrl(candidate),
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
  } else if (dockerLatest?.labels?.[CFG.OCI_VER] === candidate.version ||
      dockerLatest?.manifestDigest === dockerVerObs.manifestDigest) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
      `prerelease ${candidate.version} unexpectedly occupies Docker :latest`,
    );
  } else if (dockerLatest?.manifestDigest != null &&
      !isValidSha256Digest(dockerLatest.manifestDigest)) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
      `final live Docker :latest has malformed digest (${String(dockerLatest.manifestDigest)})`,
    );
  }
}

function isLiveGitHubReleaseInvalid(ghRelease, candidate) {
  return !ghRelease || ghRelease.isDraft || ghRelease.url !== expectedGitHubUrl(candidate) ||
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

function assertGeneratedReceiptValid(liveReceipt, candidate, proofs) {
  if (!receiptMatchesCandidateAndProofs(liveReceipt, candidate, proofs)) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.RECEIPT_CONFLICT,
      `generated receipt for ${candidate.tag} disagrees: ${MSG.IDENTITY_OR_PROOF_DISAGREES}`,
    );
  }
  const structure = validateReceiptPublishedStructure(liveReceipt, candidate);
  if (!structure.ok) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.RECEIPT_CONFLICT,
      `generated receipt for ${candidate.tag} is invalid: ${structure.detail}`,
    );
  }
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
  const liveReceipt = {
    schema: CFG.RECEIPT_SCHEMA, tag: candidate.tag, sha: candidate.sha,
    version: candidate.version, prerelease: Boolean(candidate.prerelease),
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
      helm, github: ghEntry,
    },
  };
  assertGeneratedReceiptValid(liveReceipt, candidate, proofs);
  return liveReceipt;
}

function dockerSectionMatchesLive(dockerSection, candidate, liveDocker) {
  if (!validateDockerSectionStructure(dockerSection, candidate)) return false;
  if (dockerSection.digest !== liveDocker.digest ||
      dockerSection.latestIsThisRelease !== liveDocker.latestIsThisRelease ||
      dockerSection.url !== liveDocker.url) {
    return false;
  }
  return candidate.prerelease ?
    dockerSection.latestDigest !== liveDocker.digest :
    (dockerSection.latestDigest === liveDocker.digest &&
      dockerSection.latestDigest === liveDocker.latestDigest);
}

function validatePublishedSectionsAgainstLive(receipt, candidate, liveReceipt) {
  const structure = validateReceiptPublishedStructure(receipt, candidate);
  if (!structure.ok) return structure;
  const pub = receipt.published;
  if (pub.npm.url !== liveReceipt.published.npm.url) {
    return {ok: false, detail: MSG.NPM_SECTION_DISAGREES};
  } else if (!dockerSectionMatchesLive(pub.docker, candidate, liveReceipt.published.docker)) {
    return {ok: false, detail: MSG.DOCKER_SECTION_DISAGREES};
  } else if (pub.helm.url !== liveReceipt.published.helm.url) {
    return {ok: false, detail: MSG.HELM_SECTION_DISAGREES};
  } else if (pub.github.latest !== liveReceipt.published.github.latest ||
      pub.github.url !== liveReceipt.published.github.url) {
    return {ok: false, detail: MSG.GITHUB_SECTION_DISAGREES};
  } else return {ok: true};
}

function validateConfirmedReceiptMatchesLiveState(receipt, candidate, proofs, liveReceipt) {
  if (!receiptMatchesCandidateAndProofs(receipt, candidate, proofs)) {
    return {ok: false, detail: MSG.IDENTITY_OR_PROOF_DISAGREES};
  }
  return validatePublishedSectionsAgainstLive(receipt, candidate, liveReceipt);
}

async function assertNpmPrerequisiteMatches({candidate, fresh, npm, readChannel}) {
  if (!npm) return;
  const meta = fresh ? fresh.npmMeta :
    await readChannel(() => npm.readMetadata(candidate.packageName), CFG.LABEL_NPM);
  const obs = observeNpmState(candidate, meta);
  if (obs.state !== CHANNEL_STATE.MATCHES_CANDIDATE) {
    throw new ReconcileError(
      obs.code || CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
      `npm prerequisite drifted before downstream write (${obs.code || obs.state})`,
    );
  }
}

async function assertDockerVersionPrerequisiteMatches({
  candidate, docker, expectedDigest = null, readChannel,
}) {
  const info = await readChannel(
    () => docker.inspectRemoteTag(candidate.dockerRepo, candidate.version),
    `Docker inspect ${candidate.dockerRepo}:${candidate.version}`,
  );
  const obs = observeDockerTag(candidate, info);
  if (obs.state !== CHANNEL_STATE.MATCHES_CANDIDATE ||
      (expectedDigest && obs.manifestDigest !== expectedDigest)) {
    throw new ReconcileError(
      obs.code || CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
      `Docker ${candidate.dockerRepo}:${candidate.version} prerequisite drifted ` +
        `before downstream write (${obs.code || obs.state})`,
    );
  }
  return obs.manifestDigest;
}

async function assertDockerChannelPrerequisiteMatches({
  candidate, fresh, docker, expectedDigest = null, readChannel,
}) {
  if (!docker) return null;
  const digest = await assertDockerVersionPrerequisiteMatches({
    candidate, docker, expectedDigest, readChannel,
  });
  if (!candidate.prerelease) {
    const latestInfo = fresh ? fresh.dockerLatestInfo :
      await readChannel(
        () => docker.inspectRemoteTag(candidate.dockerRepo, CFG.LATEST),
        `Docker inspect ${candidate.dockerRepo}:${CFG.LATEST}`,
      );
    const latestObs = observeDockerTag(candidate, latestInfo);
    if (latestObs.state !== CHANNEL_STATE.MATCHES_CANDIDATE ||
        latestObs.manifestDigest !== digest) {
      throw new ReconcileError(
        latestObs.code || CHANNEL_OUTCOME.FINAL_CHANNEL_DRIFT,
        `Docker ${candidate.dockerRepo}:${CFG.LATEST} prerequisite drifted ` +
          `before downstream write (${latestObs.code || latestObs.state})`,
      );
    }
  }
  return digest;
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
  assertGeneratedReceiptValid(liveReceipt, candidate, proofs);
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
  return {receipt: verifiedRemote.receipt, recoveredAfterAmbiguousUpload: Boolean(firstError)};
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
  assertDockerChannelPrerequisiteMatches, assertDockerVersionPrerequisiteMatches,
  assertNpmPrerequisiteMatches, assertPreMutationReceiptsConsistent,
  expectedGitHubAssets, inspectGitHubReleaseState, isValidSha256Digest,
  observeAndValidateFinalReleaseState, observeDockerTag,
  readLocalReceiptChecked, readRemoteReceiptChecked,
  receiptMatchesCandidateAndProofs, reconcileReceiptChannelVerified,
  validateConfirmedReceiptMatchesLiveState, validateReceiptPublishedStructure,
  verifyRemoteGitHubAssets,
};
