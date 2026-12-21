/**
 * Pre-tag candidate bundle availability and byte-integrity verification.
 *
 * Inspects the retained GitHub Actions artifact cited by `release-artifact-v1`,
 * downloads it into a disposable temporary directory (always removed in
 * `finally`), and verifies every manifest field and artifact byte on disk
 * through the canonical `verifyCandidateBundleOnDisk` verifier. Refuses live
 * network/CLI calls under `LAGRANGE_PROBE=1`.
 */

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {refuseUnderProbe} from '../../src/test-helpers/probe-guard.js';
import {BUNDLE_ERROR, verifyCandidateBundleOnDisk} from './candidate-bundle.js';
import {
  extractGhDiagnosticText,
  isAuthoritativeGitHubNotFoundError,
} from './channel-ordering.js';
import {
  GITHUB_HOST,
  buildCanonicalGhEnv,
  formatQualifiedGitHubRepo,
  parseGitHubRepositorySlug,
} from './post-tag-identity.js';

const CFG = Object.freeze({
  ENCODING: 'utf8',
  SPACE: ' ',
  EMPTY: '',
  GH_BIN: 'gh',
  API_CMD: 'api',
  HOSTNAME_OPT: '--hostname',
  RUN_CMD: 'run',
  DOWNLOAD_CMD: 'download',
  REPO_OPT: '-R',
  NAME_OPT: '-n',
  DIR_OPT: '-D',
  PER_PAGE_QUERY: 'per_page=100',
  MAX_BUFFER: 16 * 1024 * 1024,
  TIMEOUT_MS: 120000,
  TMP_PREFIX: 'lagrange-bundle-verify-',
  LOCAL_RUN_ID: 'local',
  PROOF_PROVEN: 'proven',
  PROBE_ACTION: 'candidate bundle availability verification',
});

const BUNDLE_AVAILABILITY = Object.freeze({
  VERIFIED: 'verified',
  MISSING: 'missing',
  EXPIRED: 'expired',
  CORRUPT: 'corrupt',
  UNAVAILABLE: 'unavailable',
  OFFLINE_UNVERIFIED: 'offline_unverified',
  PROOF_MISSING: 'proof_missing',
});

const PATTERNS = Object.freeze({
  NUMERIC_RUN_ID: /^\d+$/u,
  EXPIRED: /expired/iu,
});

const MSG = Object.freeze({
  PROOF_MISSING: 'durable release-artifact-v1 proof is absent or unavailable',
  PROOF_SUMMARY_INVALID: 'release-artifact-v1 proof summary is missing bundle metadata',
  OFFLINE_REASON: 'offline mode requested; candidate bundle availability not verified',
  REPOSITORY_MISSING: 'repository identity is missing for GitHub Actions artifact inspection',
  METADATA_UNAVAILABLE: 'GitHub Actions artifact metadata could not be read',
  METADATA_MALFORMED: 'GitHub Actions artifact metadata payload is malformed',
  DOWNLOAD_FAILED: 'GitHub Actions artifact download failed',
  VERIFY_FAILED: 'candidate bundle on-disk verification failed',
});

const CORRUPT_BUNDLE_CODES = new Set([
  BUNDLE_ERROR.ARTIFACT_BYTES_UNAVAILABLE,
  BUNDLE_ERROR.ARTIFACT_DIGEST_MISMATCH,
  BUNDLE_ERROR.DOCKER_IDENTITY_MISMATCH,
]);

function defaultRunGh(args, {env} = {}) {
  const result = spawnSync(CFG.GH_BIN, args, {
    encoding: CFG.ENCODING,
    env: env || process.env,
    maxBuffer: CFG.MAX_BUFFER,
    timeout: CFG.TIMEOUT_MS,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = new Error(
      `${CFG.GH_BIN} ${args.join(CFG.SPACE)} exited ${result.status}: ` +
        `${result.stderr || result.stdout || CFG.EMPTY}`,
    );
    error.stdout = result.stdout || CFG.EMPTY;
    error.stderr = result.stderr || CFG.EMPTY;
    error.status = result.status;
    throw error;
  }
  return result.stdout || CFG.EMPTY;
}

function isInvalidActionsRunId(runId) {
  const text = String(runId || CFG.EMPTY).trim();
  return !text || text === CFG.LOCAL_RUN_ID || !PATTERNS.NUMERIC_RUN_ID.test(text);
}

function isArtifactExpired(entry, now) {
  if (entry?.expired === true) return true;
  const expiresAt = typeof entry?.expires_at === 'string' ?
    entry.expires_at :
    (typeof entry?.expiresAt === 'string' ? entry.expiresAt : null);
  if (!expiresAt) return false;
  const expiresMs = Date.parse(expiresAt);
  return Number.isFinite(expiresMs) && expiresMs <= now;
}

function selectArtifactRecord(artifacts, artifactName) {
  const matches = artifacts.filter((entry) => entry && entry.name === artifactName);
  if (matches.length === 0) return null;
  const active = matches.find((entry) => entry.expired !== true);
  return active || matches[0];
}

function parseArtifactsList(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {ok: false, because: `${MSG.METADATA_MALFORMED}: ${error.message}`};
  }
  if (Array.isArray(parsed)) return {ok: true, artifacts: parsed};
  if (parsed && Array.isArray(parsed.artifacts)) return {ok: true, artifacts: parsed.artifacts};
  return {ok: false, because: MSG.METADATA_MALFORMED};
}

function fetchActionsArtifacts({repository, runId, runTool, env}) {
  if (!runTool) {
    if (env) refuseUnderProbe(CFG.PROBE_ACTION, env);
    refuseUnderProbe(CFG.PROBE_ACTION);
  }
  const runner = runTool || defaultRunGh;
  try {
    const ghEnv = buildCanonicalGhEnv(repository, env);
    const endpoint =
      `repos/${repository}/actions/runs/${runId}/artifacts?${CFG.PER_PAGE_QUERY}`;
    return parseArtifactsList(
      runner([CFG.API_CMD, CFG.HOSTNAME_OPT, GITHUB_HOST, endpoint], {env: ghEnv}),
    );
  } catch (error) {
    const diagnostic = extractGhDiagnosticText(error).trim();
    const detail = diagnostic || String(error?.message || MSG.METADATA_UNAVAILABLE).trim();
    const outcome = isAuthoritativeGitHubNotFoundError(error, {allowArtifactPatterns: true}) ?
      BUNDLE_AVAILABILITY.MISSING : BUNDLE_AVAILABILITY.UNAVAILABLE;
    return {ok: false, outcome, because: detail};
  }
}

function evaluateArtifactMatch({artifacts, runId, artifactName, now}) {
  const match = selectArtifactRecord(artifacts, artifactName);
  if (!match) {
    return {
      ok: false, outcome: BUNDLE_AVAILABILITY.MISSING, runId, artifactName,
      because: `artifact ${artifactName} not found on GitHub Actions run ${runId}`,
    };
  } else if (isArtifactExpired(match, now)) {
    const expiresAt = typeof match.expires_at === 'string' ? match.expires_at : null;
    return {
      ok: false, outcome: BUNDLE_AVAILABILITY.EXPIRED, runId, artifactName,
      artifactId: match.id ?? null, expiresAt,
      because: `artifact ${artifactName} on run ${runId} expired` +
        `${expiresAt ? ` at ${expiresAt}` : CFG.EMPTY}`,
    };
  } else {
    const expiresAt = typeof match.expires_at === 'string' ? match.expires_at : null;
    return {
      ok: true, outcome: BUNDLE_AVAILABILITY.VERIFIED, runId, artifactName,
      artifactId: match.id ?? null, expiresAt, sizeInBytes: match.size_in_bytes ?? null,
    };
  }
}

/**
 * Inspect GitHub Actions artifact retention metadata for one candidate bundle.
 * @param {{repository: string, runId: string|number, artifactName: string,
 *   runTool?: Function, now?: number}} options
 * @return {{ok: boolean, outcome: string, runId: string, artifactName: string,
 *   artifactId?: number|null, expiresAt?: string|null, sizeInBytes?: number|null,
 *   because?: string}}
 */
function evaluateFetchedActionsArtifacts({repository, runId, artifactName, runTool, now, env}) {
  const fetched = fetchActionsArtifacts({repository, runId, runTool, env});
  return fetched.ok ?
    evaluateArtifactMatch({artifacts: fetched.artifacts, runId, artifactName, now}) :
    {
      ok: false, outcome: fetched.outcome || BUNDLE_AVAILABILITY.UNAVAILABLE,
      runId, artifactName, because: fetched.because,
    };
}

function inspectActionsArtifactMetadata({
  repository, runId, artifactName, runTool = null, now = Date.now(), env = process.env,
} = {}) {
  const normalizedRunId = String(runId ?? CFG.EMPTY).trim();
  const normalizedName = String(artifactName ?? CFG.EMPTY).trim();
  const canonicalRepo = parseGitHubRepositorySlug(repository);
  if (!canonicalRepo) {
    return {
      ok: false, outcome: BUNDLE_AVAILABILITY.UNAVAILABLE,
      runId: normalizedRunId, artifactName: normalizedName, because: MSG.REPOSITORY_MISSING,
    };
  } else if (isInvalidActionsRunId(normalizedRunId) || !normalizedName) {
    return {
      ok: false, outcome: BUNDLE_AVAILABILITY.MISSING,
      runId: normalizedRunId, artifactName: normalizedName,
      because: `artifact proof cites non-CI runId "${normalizedRunId || CFG.LOCAL_RUN_ID}" ` +
        `or missing artifactName "${normalizedName}"`,
    };
  } else {
    return evaluateFetchedActionsArtifacts({
      repository: canonicalRepo, runId: normalizedRunId,
      artifactName: normalizedName, runTool, now, env,
    });
  }
}

function defaultDownloadBundle({repository, runId, artifactName, destDir}, runTool, env) {
  const canonicalRepo = parseGitHubRepositorySlug(repository);
  if (!canonicalRepo) throw new Error(MSG.REPOSITORY_MISSING);
  const ghEnv = buildCanonicalGhEnv(canonicalRepo, env);
  runTool([
    CFG.RUN_CMD, CFG.DOWNLOAD_CMD, String(runId), CFG.REPO_OPT,
    formatQualifiedGitHubRepo(canonicalRepo),
    CFG.NAME_OPT, String(artifactName), CFG.DIR_OPT, destDir,
  ], {env: ghEnv});
  return {bundleDir: destDir};
}

function classifyDownloadFailure(error) {
  const diagnostic = extractGhDiagnosticText(error).trim();
  const detail = diagnostic || String(error?.message || MSG.DOWNLOAD_FAILED).trim();
  if (PATTERNS.EXPIRED.test(diagnostic)) {
    return {outcome: BUNDLE_AVAILABILITY.EXPIRED, because: detail};
  } else if (isAuthoritativeGitHubNotFoundError(error, {allowArtifactPatterns: true})) {
    return {outcome: BUNDLE_AVAILABILITY.MISSING, because: detail};
  } else {
    return {outcome: BUNDLE_AVAILABILITY.UNAVAILABLE, because: detail};
  }
}

function extractProofBundleTarget(artifactProof) {
  if (!artifactProof || artifactProof.outcome !== CFG.PROOF_PROVEN) {
    return {
      ok: false,
      result: {
        outcome: BUNDLE_AVAILABILITY.PROOF_MISSING,
        because: artifactProof?.because || MSG.PROOF_MISSING,
      },
    };
  }
  const summary = artifactProof.receipt?.execution?.summary;
  if (!summary?.bundle?.runId || !summary?.bundle?.artifactName ||
      !summary?.bundle?.bundleSha256 || !summary?.artifacts) {
    return {
      ok: false,
      result: {outcome: BUNDLE_AVAILABILITY.CORRUPT, because: MSG.PROOF_SUMMARY_INVALID},
    };
  }
  const runId = String(summary.bundle.runId).trim();
  const artifactName = String(summary.bundle.artifactName).trim();
  if (isInvalidActionsRunId(runId)) {
    return {
      ok: false,
      result: {
        outcome: BUNDLE_AVAILABILITY.MISSING, runId, artifactName,
        because: `artifact proof cites non-CI runId "${runId}"; no retained Actions bundle exists`,
      },
    };
  }
  return {ok: true, runId, artifactName};
}

function verifyDownloadedBundleDir({
  bundleDir, artifactProof, runId, artifactName, expectedSha, expectedVersion,
  expiresAt, sizeInBytes,
}) {
  try {
    const verified = verifyCandidateBundleOnDisk({
      bundleDir, artifactProofReceipt: artifactProof.receipt, expectedSha, expectedVersion,
    });
    return {
      outcome: BUNDLE_AVAILABILITY.VERIFIED, runId, artifactName,
      bundleSha256: verified.summary.bundle.bundleSha256, expiresAt, sizeInBytes,
    };
  } catch (error) {
    const outcome = CORRUPT_BUNDLE_CODES.has(error?.code) ?
      BUNDLE_AVAILABILITY.CORRUPT : BUNDLE_AVAILABILITY.UNAVAILABLE;
    return {
      outcome, runId, artifactName, expiresAt,
      because: error?.message || MSG.VERIFY_FAILED, errorCode: error?.code || null,
    };
  }
}

function downloadAndVerifyInTempDir({
  artifactProof, repository, runId, artifactName, expectedSha, expectedVersion,
  expiresAt, sizeInBytes, downloadBundle, runTool, env,
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), CFG.TMP_PREFIX));
  try {
    const downloader = downloadBundle ||
      ((req) => defaultDownloadBundle(req, runTool || defaultRunGh, env));
    let downloaded;
    try {
      downloaded = downloader({repository, runId, artifactName, destDir: tmpDir});
    } catch (error) {
      return {...classifyDownloadFailure(error), runId, artifactName, expiresAt};
    }
    const bundleDir = (downloaded && downloaded.bundleDir) || tmpDir;
    return verifyDownloadedBundleDir({
      bundleDir, artifactProof, runId, artifactName, expectedSha, expectedVersion,
      expiresAt, sizeInBytes,
    });
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
}

/**
 * Verify that the candidate bundle cited by `release-artifact-v1` is still
 * retained in GitHub Actions (not missing or expired), downloads cleanly into
 * a disposable temporary directory, and passes full on-disk byte verification.
 * @param {Object} options
 * @return {Object}
 */
function guardProbeAccess(inspectMetadata, downloadBundle, runTool, env) {
  if ((!inspectMetadata && !runTool) || (!downloadBundle && !runTool)) {
    if (env) refuseUnderProbe(CFG.PROBE_ACTION, env);
    refuseUnderProbe(CFG.PROBE_ACTION);
  }
}

function verifyInspectedBundleMeta({
  artifactProof, repository, runId, artifactName, expectedSha, expectedVersion,
  now, inspectMetadata, downloadBundle, runTool, env,
}) {
  guardProbeAccess(inspectMetadata, downloadBundle, runTool, env);
  const meta = inspectMetadata ?
    inspectMetadata({repository, runId, artifactName, now}) :
    inspectActionsArtifactMetadata({repository, runId, artifactName, runTool, now, env});
  const expiresAt = meta?.expiresAt ?? meta?.expires_at ?? null;
  if (!meta || meta.ok !== true) {
    return {
      outcome: meta?.outcome || BUNDLE_AVAILABILITY.UNAVAILABLE,
      runId, artifactName, expiresAt,
      because: meta?.because || MSG.METADATA_UNAVAILABLE,
    };
  } else if (isArtifactExpired(meta, now)) {
    return {
      outcome: BUNDLE_AVAILABILITY.EXPIRED, runId, artifactName, expiresAt,
      because: `artifact ${artifactName} on run ${runId} expired` +
        `${expiresAt ? ` at ${expiresAt}` : CFG.EMPTY}`,
    };
  } else {
    return downloadAndVerifyInTempDir({
      artifactProof, repository, runId, artifactName, expectedSha, expectedVersion,
      expiresAt, sizeInBytes: meta.sizeInBytes ?? meta.size_in_bytes ?? null,
      downloadBundle, runTool, env,
    });
  }
}

function verifyCandidateBundleAvailability({
  artifactProof, repository, expectedSha = null, expectedVersion = null,
  offline = false, now = Date.now(), inspectMetadata = null,
  downloadBundle = null, runTool = null, env = process.env,
} = {}) {
  const target = extractProofBundleTarget(artifactProof);
  if (!target.ok) {
    return target.result;
  } else if (offline) {
    return {
      outcome: BUNDLE_AVAILABILITY.OFFLINE_UNVERIFIED,
      runId: target.runId, artifactName: target.artifactName, because: MSG.OFFLINE_REASON,
    };
  } else {
    return verifyInspectedBundleMeta({
      artifactProof, repository, runId: target.runId, artifactName: target.artifactName,
      expectedSha, expectedVersion, now, inspectMetadata, downloadBundle, runTool, env,
    });
  }
}

export {
  BUNDLE_AVAILABILITY,
  inspectActionsArtifactMetadata,
  verifyCandidateBundleAvailability,
};
