/**
 * Validator for immutable release candidate artifact manifests
 * (`lagrange-release-artifact-report/v1`), consumed by `scripts/proof-authority.js`
 * for the `release-artifact-v1` contract.
 *
 * Kept strictly zero-external-dependency (Node built-ins only) so bare CI
 * checkouts without `node_modules` can invoke `scripts/proof-authority.js`.
 */

import {createHash} from 'node:crypto';
import fs from 'node:fs';

const TEXT_ENCODING = 'utf8';
const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const DIGEST_PREFIX = 'sha256:';
const ENTRY_SEPARATOR = '\n';
const FIELD_SEPARATOR = '=';
const EMPTY_TEXT = '';

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const HEX_64_PATTERN = /^[0-9a-f]{64}$/u;
const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const SHA512_INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/u;
const PRERELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/u;

const ARTIFACT_REPORT_SCHEMA = 'lagrange-release-artifact-report/v1';

const CHANNEL_KIND = Object.freeze({
  RELEASE: 'release',
  PRERELEASE: 'prerelease',
});

const DIST_TAG_KIND = Object.freeze({
  LATEST: 'latest',
  NEXT: 'next',
});

const RECEIPT_OUTCOME_PASSED = 'passed';

const ARTIFACT_SECTION = Object.freeze({
  NPM_TARBALL: 'npmTarball',
  SEA_BINARIES: 'seaBinaries',
  HELM_CHART: 'helmChart',
  SHA256SUMS: 'sha256sums',
  DOCKER_IMAGE: 'dockerImage',
  NOTES: 'notes',
});

const DIGEST_KEY = Object.freeze({
  SHA: 'sha',
  VERSION: 'version',
  NPM_SHA512: 'npm.sha512',
  NPM_SHA256: 'npm.sha256',
  SEA_LAGRANGE: 'sea.lagrange',
  SEA_LAGRANGE_CLI: 'sea.lagrangeCli',
  HELM_SHA256: 'helm.sha256',
  SHA256SUMS: 'sha256sums',
  DOCKER_IMAGE_ID: 'docker.imageId',
  DOCKER_ROOTFS: 'docker.rootFsDigest',
  DOCKER_ARCHIVE: 'docker.archiveSha256',
  NOTES_RELEASE: 'notes.release',
  NOTES_DOCKERHUB: 'notes.dockerhub',
});

const ARTIFACT_PROBLEM = Object.freeze({
  REPORT_ABSENT: 'artifact-report-absent',
  REPORT_MALFORMED: 'artifact-report-malformed',
  REPORT_SCHEMA: 'artifact-report-schema-mismatch',
  CANDIDATE_SHA_MISMATCH: 'artifact-report-candidate-sha-mismatch',
  CANDIDATE_TREE_MISMATCH: 'artifact-report-candidate-tree-mismatch',
  CANDIDATE_NOT_CLEAN: 'artifact-report-candidate-not-clean',
  VERSION_INVALID: 'artifact-report-version-invalid',
  CHANNEL_MISMATCH: 'artifact-report-channel-mismatch',
  BUNDLE_INVALID: 'artifact-report-bundle-invalid',
  PRODUCER_MISSING: 'artifact-report-producer-missing',
  ARTIFACT_DIGEST_INVALID: 'artifact-report-digest-invalid',
  DOCKER_IDENTITY_INVALID: 'artifact-report-docker-identity-invalid',
  NOTES_DIGEST_INVALID: 'artifact-report-notes-digest-invalid',
});

const STRUCTURE_PROBLEM = Object.freeze({
  EXECUTION_MISSING: 'receipt execution is missing',
  DIGEST_INVALID: 'receipt execution is missing a valid reportDigest',
  PRODUCER_MISSING: 'receipt execution is missing producer identity',
  OUTCOME_INVALID: 'artifact proof receipt requires outcome passed',
  SUMMARY_MISSING: 'receipt execution summary is missing',
  SUMMARY_SHA_MISMATCH: 'receipt artifact summary sha does not match subject SHA',
  SUMMARY_VERSION_INVALID: 'receipt artifact summary has invalid version or channel',
  SUMMARY_BUNDLE_INVALID: 'receipt artifact summary is missing valid bundle identity',
  SUMMARY_ARTIFACTS_INVALID: 'receipt artifact summary is missing valid artifact digests',
});

const DETAIL_MESSAGE = Object.freeze({
  NO_REPORT: 'no artifact report provided',
  NOT_OBJECT: 'artifact report is not a JSON object',
  CLEAN_REQUIRED: 'candidate checkout must be clean',
  PRODUCER_REQUIRED: 'producer kind and id are required',
  BUNDLE_FIELDS_REQUIRED: 'bundleSha256, runId, and artifactName are required',
  BUNDLE_DIGEST_MISMATCH: 'bundleSha256 does not match computed artifact bundle digest',
});

function textValue(value) {
  return typeof value === 'string' ? value : EMPTY_TEXT;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSha256Digest(value) {
  return typeof value === 'string' && SHA256_DIGEST_PATTERN.test(value);
}

function isSha512Integrity(value) {
  return typeof value === 'string' && SHA512_INTEGRITY_PATTERN.test(value);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasFileSha256(entry) {
  return isPlainObject(entry) && nonEmptyString(entry.file) && isSha256Digest(entry.sha256);
}

function hasArtifactProducerIdentity(producer) {
  return isPlainObject(producer) && nonEmptyString(producer.kind) && nonEmptyString(producer.id);
}

function expectedChannelForVersion(version) {
  if (typeof version !== 'string') return null;
  if (RELEASE_VERSION_PATTERN.test(version)) {
    return {channel: CHANNEL_KIND.RELEASE, distTag: DIST_TAG_KIND.LATEST, prerelease: false};
  }
  if (PRERELEASE_VERSION_PATTERN.test(version)) {
    return {channel: CHANNEL_KIND.PRERELEASE, distTag: DIST_TAG_KIND.NEXT, prerelease: true};
  }
  return null;
}

function artifactDigestPairs(sha, version, artifacts) {
  const safe = isPlainObject(artifacts) ? artifacts : {};
  const npm = isPlainObject(safe.npmTarball) ? safe.npmTarball : {};
  const sea = isPlainObject(safe.seaBinaries) ? safe.seaBinaries : {};
  const lagrange = isPlainObject(sea.lagrange) ? sea.lagrange : {};
  const lagrangeCli = isPlainObject(sea.lagrangeCli) ? sea.lagrangeCli : {};
  const helm = isPlainObject(safe.helmChart) ? safe.helmChart : {};
  const sums = isPlainObject(safe.sha256sums) ? safe.sha256sums : {};
  const docker = isPlainObject(safe.dockerImage) ? safe.dockerImage : {};
  const notes = isPlainObject(safe.notes) ? safe.notes : {};
  return [
    [DIGEST_KEY.SHA, sha],
    [DIGEST_KEY.VERSION, version],
    [DIGEST_KEY.NPM_SHA512, npm.sha512],
    [DIGEST_KEY.NPM_SHA256, npm.sha256],
    [DIGEST_KEY.SEA_LAGRANGE, lagrange.sha256],
    [DIGEST_KEY.SEA_LAGRANGE_CLI, lagrangeCli.sha256],
    [DIGEST_KEY.HELM_SHA256, helm.sha256],
    [DIGEST_KEY.SHA256SUMS, sums.sha256],
    [DIGEST_KEY.DOCKER_IMAGE_ID, docker.imageId],
    [DIGEST_KEY.DOCKER_ROOTFS, docker.rootFsDigest],
    [DIGEST_KEY.DOCKER_ARCHIVE, docker.archiveSha256],
    [DIGEST_KEY.NOTES_RELEASE, notes.releaseNotesSha256],
    [DIGEST_KEY.NOTES_DOCKERHUB, notes.dockerhubOverviewSha256],
  ];
}

/**
 * Deterministic SHA-256 digest binding the subject commit, version, every
 * candidate artifact file digest, and Docker image/rootfs identities.
 * @param {{sha: string, version: string, artifacts: Object}} input
 * @return {string}
 */
function computeBundleDigest({sha, version, artifacts}) {
  const rows = artifactDigestPairs(sha, version, artifacts)
    .map(([key, value]) => `${key}${FIELD_SEPARATOR}${textValue(value)}`);
  const digest = createHash(HASH_ALGORITHM)
    .update(rows.join(ENTRY_SEPARATOR))
    .digest(HASH_ENCODING);
  return `${DIGEST_PREFIX}${digest}`;
}

function readArtifactReport(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, TEXT_ENCODING));
  } catch (error) {
    return {parseError: error.message};
  }
}

function validateCandidateFields(candidate, sha, tree, problems) {
  const safeCandidate = isPlainObject(candidate) ? candidate : {};
  const candidateSha = textValue(safeCandidate.sha);
  const expectedSha = textValue(sha);
  if (!isPlainObject(candidate) || candidateSha !== expectedSha ||
      !FULL_SHA_PATTERN.test(expectedSha)) {
    problems.push({
      code: ARTIFACT_PROBLEM.CANDIDATE_SHA_MISMATCH,
      detail: `${candidateSha} !== ${expectedSha}`,
    });
  }
  if (tree && safeCandidate.tree !== tree) {
    problems.push({
      code: ARTIFACT_PROBLEM.CANDIDATE_TREE_MISMATCH,
      detail: `${textValue(safeCandidate.tree)} !== ${tree}`,
    });
  }
  if (safeCandidate.clean !== true) {
    problems.push({
      code: ARTIFACT_PROBLEM.CANDIDATE_NOT_CLEAN,
      detail: DETAIL_MESSAGE.CLEAN_REQUIRED,
    });
  }
}

function validateVersionAndChannel(report, problems) {
  const expected = expectedChannelForVersion(report.version);
  if (!expected) {
    problems.push({
      code: ARTIFACT_PROBLEM.VERSION_INVALID,
      detail: textValue(report.version),
    });
    return;
  }
  const channelMatches = report.channel === expected.channel &&
    report.distTag === expected.distTag &&
    report.prerelease === expected.prerelease;
  if (!channelMatches) {
    problems.push({
      code: ARTIFACT_PROBLEM.CHANNEL_MISMATCH,
      detail: `${String(report.channel)}/${String(report.distTag)} !== ` +
        `${expected.channel}/${expected.distTag}`,
    });
  }
}

function validateFileArtifactDigests(artifacts, problems) {
  const safe = isPlainObject(artifacts) ? artifacts : {};
  if (!hasFileSha256(safe.npmTarball) || !isSha512Integrity(safe.npmTarball.sha512)) {
    problems.push({
      code: ARTIFACT_PROBLEM.ARTIFACT_DIGEST_INVALID,
      detail: ARTIFACT_SECTION.NPM_TARBALL,
    });
  }
  const sea = isPlainObject(safe.seaBinaries) ? safe.seaBinaries : {};
  if (!hasFileSha256(sea.lagrange) || !hasFileSha256(sea.lagrangeCli)) {
    problems.push({
      code: ARTIFACT_PROBLEM.ARTIFACT_DIGEST_INVALID,
      detail: ARTIFACT_SECTION.SEA_BINARIES,
    });
  }
  if (!hasFileSha256(safe.helmChart)) {
    problems.push({
      code: ARTIFACT_PROBLEM.ARTIFACT_DIGEST_INVALID,
      detail: ARTIFACT_SECTION.HELM_CHART,
    });
  }
  if (!hasFileSha256(safe.sha256sums)) {
    problems.push({
      code: ARTIFACT_PROBLEM.ARTIFACT_DIGEST_INVALID,
      detail: ARTIFACT_SECTION.SHA256SUMS,
    });
  }
}

function validateDockerArtifact(docker, problems) {
  const safe = isPlainObject(docker) ? docker : {};
  const valid = nonEmptyString(safe.imageRef) &&
    nonEmptyString(safe.archiveFile) &&
    isSha256Digest(safe.imageId) &&
    isSha256Digest(safe.rootFsDigest) &&
    isSha256Digest(safe.archiveSha256);
  if (!valid) {
    problems.push({
      code: ARTIFACT_PROBLEM.DOCKER_IDENTITY_INVALID,
      detail: ARTIFACT_SECTION.DOCKER_IMAGE,
    });
  }
}

function validateNotesArtifact(notes, problems) {
  const safe = isPlainObject(notes) ? notes : {};
  const valid = nonEmptyString(safe.releaseNotesFile) &&
    isSha256Digest(safe.releaseNotesSha256) &&
    nonEmptyString(safe.dockerhubOverviewFile) &&
    isSha256Digest(safe.dockerhubOverviewSha256);
  if (!valid) {
    problems.push({
      code: ARTIFACT_PROBLEM.NOTES_DIGEST_INVALID,
      detail: ARTIFACT_SECTION.NOTES,
    });
  }
}

function validateBundleSection(report, sha, problems) {
  const bundle = report.bundle;
  const fieldsOk = isPlainObject(bundle) &&
    isSha256Digest(bundle.bundleSha256) &&
    nonEmptyString(bundle.runId) &&
    nonEmptyString(bundle.artifactName);
  if (!fieldsOk) {
    problems.push({
      code: ARTIFACT_PROBLEM.BUNDLE_INVALID,
      detail: DETAIL_MESSAGE.BUNDLE_FIELDS_REQUIRED,
    });
    return;
  }
  const expectedDigest = computeBundleDigest({
    sha,
    version: report.version,
    artifacts: report.artifacts,
  });
  if (bundle.bundleSha256 !== expectedDigest) {
    problems.push({
      code: ARTIFACT_PROBLEM.BUNDLE_INVALID,
      detail: DETAIL_MESSAGE.BUNDLE_DIGEST_MISMATCH,
    });
  }
}

function buildArtifactSummary(report) {
  const {npmTarball, seaBinaries, helmChart, sha256sums, dockerImage, notes} = report.artifacts;
  return {
    sha: report.candidate.sha,
    tree: report.candidate.tree,
    version: report.version,
    channel: report.channel,
    distTag: report.distTag,
    prerelease: report.prerelease,
    bundle: {
      bundleSha256: report.bundle.bundleSha256,
      runId: String(report.bundle.runId),
      artifactName: String(report.bundle.artifactName),
    },
    artifacts: {
      npmTarball: {file: npmTarball.file, sha512: npmTarball.sha512, sha256: npmTarball.sha256},
      seaBinaries: {
        lagrange: {file: seaBinaries.lagrange.file, sha256: seaBinaries.lagrange.sha256},
        lagrangeCli: {file: seaBinaries.lagrangeCli.file, sha256: seaBinaries.lagrangeCli.sha256},
      },
      helmChart: {file: helmChart.file, sha256: helmChart.sha256},
      sha256sums: {file: sha256sums.file, sha256: sha256sums.sha256},
      dockerImage: {
        imageRef: dockerImage.imageRef,
        archiveFile: dockerImage.archiveFile,
        archiveSha256: dockerImage.archiveSha256,
        imageId: dockerImage.imageId,
        rootFsDigest: dockerImage.rootFsDigest,
      },
      notes: {
        releaseNotesFile: notes.releaseNotesFile,
        releaseNotesSha256: notes.releaseNotesSha256,
        dockerhubOverviewFile: notes.dockerhubOverviewFile,
        dockerhubOverviewSha256: notes.dockerhubOverviewSha256,
      },
    },
  };
}

/**
 * Validate a `lagrange-release-artifact-report/v1` report before minting a
 * `release-artifact-v1` proof receipt.
 * @param {Object|null} report
 * @param {{sha: string, tree?: string|null}} expected
 * @return {{problems: Array<{code: string, detail: string}>, summary: Object|null}}
 */
function artifactReportProblems(report, {sha, tree = null}) {
  if (!report) {
    return {
      problems: [{code: ARTIFACT_PROBLEM.REPORT_ABSENT, detail: DETAIL_MESSAGE.NO_REPORT}],
      summary: null,
    };
  }
  if (!isPlainObject(report)) {
    return {
      problems: [{code: ARTIFACT_PROBLEM.REPORT_MALFORMED, detail: DETAIL_MESSAGE.NOT_OBJECT}],
      summary: null,
    };
  }
  if (nonEmptyString(report.parseError)) {
    return {
      problems: [{code: ARTIFACT_PROBLEM.REPORT_MALFORMED, detail: report.parseError}],
      summary: null,
    };
  }
  const problems = [];
  if (report.schema !== ARTIFACT_REPORT_SCHEMA) {
    problems.push({
      code: ARTIFACT_PROBLEM.REPORT_SCHEMA,
      detail: textValue(report.schema),
    });
  }
  validateCandidateFields(report.candidate, sha, tree, problems);
  validateVersionAndChannel(report, problems);
  if (!hasArtifactProducerIdentity(report.producer)) {
    problems.push({
      code: ARTIFACT_PROBLEM.PRODUCER_MISSING,
      detail: DETAIL_MESSAGE.PRODUCER_REQUIRED,
    });
  }
  validateFileArtifactDigests(report.artifacts, problems);
  const safeArtifacts = isPlainObject(report.artifacts) ? report.artifacts : {};
  validateDockerArtifact(safeArtifacts.dockerImage, problems);
  validateNotesArtifact(safeArtifacts.notes, problems);
  validateBundleSection(report, sha, problems);
  return {
    problems,
    summary: problems.length === 0 ? buildArtifactSummary(report) : null,
  };
}

function validateSummaryIntegrity(summary, subjectSha) {
  const problems = [];
  if (summary.sha !== subjectSha) {
    problems.push(STRUCTURE_PROBLEM.SUMMARY_SHA_MISMATCH);
  }
  const expected = expectedChannelForVersion(summary.version);
  if (!expected || summary.channel !== expected.channel ||
      summary.distTag !== expected.distTag || summary.prerelease !== expected.prerelease) {
    problems.push(STRUCTURE_PROBLEM.SUMMARY_VERSION_INVALID);
  }
  const digestProblems = [];
  validateFileArtifactDigests(summary.artifacts, digestProblems);
  const safeArtifacts = isPlainObject(summary.artifacts) ? summary.artifacts : {};
  validateDockerArtifact(safeArtifacts.dockerImage, digestProblems);
  validateNotesArtifact(safeArtifacts.notes, digestProblems);
  if (digestProblems.length > 0) {
    problems.push(STRUCTURE_PROBLEM.SUMMARY_ARTIFACTS_INVALID);
  }
  const bundleProblems = [];
  validateBundleSection(summary, subjectSha, bundleProblems);
  if (bundleProblems.length > 0) {
    problems.push(STRUCTURE_PROBLEM.SUMMARY_BUNDLE_INVALID);
  }
  return problems;
}

/**
 * Validate the `execution` block stored inside a `release-artifact-v1`
 * annotated-tag proof receipt.
 * @param {{execution: Object, outcome: string, subjectSha: string}} input
 * @return {string[]}
 */
function receiptArtifactStructureProblems({execution, outcome, subjectSha}) {
  if (!isPlainObject(execution)) return [STRUCTURE_PROBLEM.EXECUTION_MISSING];
  const problems = [];
  if (!HEX_64_PATTERN.test(textValue(execution.reportDigest))) {
    problems.push(STRUCTURE_PROBLEM.DIGEST_INVALID);
  }
  if (!hasArtifactProducerIdentity(execution.producer)) {
    problems.push(STRUCTURE_PROBLEM.PRODUCER_MISSING);
  }
  if (outcome !== RECEIPT_OUTCOME_PASSED) {
    problems.push(STRUCTURE_PROBLEM.OUTCOME_INVALID);
  }
  if (!isPlainObject(execution.summary)) {
    problems.push(STRUCTURE_PROBLEM.SUMMARY_MISSING);
    return problems;
  }
  problems.push(...validateSummaryIntegrity(execution.summary, subjectSha));
  return problems;
}

export {
  ARTIFACT_PROBLEM,
  ARTIFACT_REPORT_SCHEMA,
  CHANNEL_KIND,
  DIST_TAG_KIND,
  artifactReportProblems,
  computeBundleDigest,
  hasArtifactProducerIdentity,
  readArtifactReport,
  receiptArtifactStructureProblems,
};
