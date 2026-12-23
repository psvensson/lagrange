/**
 * Pure and injectable release preflight and CLI orchestration core.
 *
 * Imports ZERO live Docker or remote-registry adapters (`./candidate-bundle.js`
 * and `./live-adapters.js` are injected by the production entrypoint
 * `scripts/release-preflight.js` and fail closed if omitted when invoked).
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {CLI_VERSION} from '../../src/cli/cli-constants.js';
import {ENTRYPOINT_VERSION} from '../../src/constants/entrypoint.js';
import {refuseUnderProbe} from '../../src/test-helpers/probe-guard.js';
import {execGit} from '../checks/git-invocation.js';
import {OUTCOME as PROOF_OUTCOME, PROOF, resolveProof} from '../proof-authority.js';
import {OVERVIEW_MODE, extractChangelogSection, renderReleaseNotes} from '../release-notes.js';
import {
  formatQualifiedVerdictLines, summarizeVerdictFirstFailures,
} from '../release-proof-obligations.js';
import {BUNDLE_AVAILABILITY, verifyCandidateBundleAvailability} from './bundle-availability.js';
import {
  CANONICAL_PACKAGE_NAME, ORDERING_OUTCOME, evaluateChannelOrdering, inspectNpmState,
} from './channel-ordering.js';
import {
  RECONCILE_OUTCOME, ReconcileError, reconcileReleasePublication,
} from './channel-reconciler.js';
import {parseGitHubRepositorySlug, readCheckedOutPackageBinding} from './post-tag-identity.js';
import {
  CLI_ERROR_CODE, COMMAND, ReleaseCliError, assertMutatingCommandEnvAllowed,
  assertPreflightStatusEnvAllowed, parsePreflightCommand, parsePreflightStatusArguments,
  validatePublishCommandOptions,
} from './publish-cli.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CFG = Object.freeze({
  ENCODING: 'utf8', EXIT_OK: 0, EXIT_BLOCKED: 1, INDENT: 2,
  REMOTE: 'origin', MAIN: 'main', TAG_PREFIX: 'v', PKG_JSON: 'package.json',
  PKG_LOCK: 'package-lock.json', CHANGELOG: 'CHANGELOG.md',
  CHART: 'charts/lagrange-node/Chart.yaml', OVERVIEW: 'docs/dockerhub-overview.md',
  SOLVE_EXCL: ':!solve', NL: '\n', COMMA_SPACE: ', ', SEMICOLON_SPACE: '; ',
  ABSENT: 'absent', EMPTY: '', NONE: 'none',
  CLEAN_TREE_OK: 'release content clean', STATUS_READY: 'READY', STATUS_BLOCKED: 'BLOCKED',
  UNKNOWN_PROOF: 'unknown proof state', UNKNOWN_NPM: 'npm availability not checked',
  UNKNOWN_BUNDLE: 'candidate bundle availability not verified',
  PASSED_QUALIFIED: 'passed-qualified', SUB_DETAIL_INDENT: '    ',
  OK_MARK: 'ok  ', FAIL_MARK: 'FAIL', READY_HINT:
    'release with (the tag workflow consumes this proof and publishes the rest):',
  BLOCKED_HINT: 'fix the failing checks; nothing was tagged',
  NPM_REG: 'https://registry.npmjs.org/', NPM_TIMEOUT: 30000,
  NPM_OFFLINE_REASON: 'offline mode requested; npm registry not queried',
  PROOF_OFFLINE_REASON: 'offline mode requested; remote proof refs not queried',
  HEAD_OFFLINE_DETAIL: 'unverified in offline mode; remote main not fetched',
  TAG_OFFLINE_DETAIL: 'unverified in offline mode; remote tags not queried',
  NPM_READ_FAIL: 'npm registry read failed',
  NPM_READER_UNWIRED: 'npm metadata reader is not wired',
  LIVE_CHECKS_UNWIRED: 'live publishability checker is not wired',
  PREPARE_BUNDLE_UNWIRED: 'prepareCandidateBundle adapter is not wired',
  ARTIFACT_STORE_UNWIRED: 'artifactStore adapter is not wired',
  PUBLISH_ADAPTERS_UNWIRED: 'publish adapters are not wired',
  REQUIRED_CHECK_MISSING: 'required production check missing from evaluation',
  NPM_PROBE: 'npm version availability check', STATUS_PROBE: 'release preflight status check',
  PREPARE_PROBE: 'release candidate preparation', PUBLISH_PROBE: 'release publication',
  GITHUB_URL_PREFIX: 'https://github.com/', DEFAULT_REPO: 'psvensson/lagrange',
  DEFAULT_REPO_URL: 'https://github.com/psvensson/lagrange',
  GIT_REV_PARSE: 'rev-parse', GIT_MERGE_BASE: 'merge-base', GIT_HEAD: 'HEAD',
  GIT_TAG_GLOB: 'v[0-9]*',
});
const GIT_FETCH_ARGS = Object.freeze(['fetch', '--quiet']);
const GIT_STATUS_ARGS = Object.freeze(['status', '--porcelain', '--', '.', CFG.SOLVE_EXCL]);
const GIT_TAG_LIST_ARGS = Object.freeze(['tag', '--list']);
const GIT_LS_REMOTE_TAGS_ARGS = Object.freeze(['ls-remote', '--tags']);
const GIT_LS_REMOTE_TAG_REFS_ARGS = Object.freeze(['ls-remote', '--tags', '--refs']);
const PATTERNS = Object.freeze({
  CHART_VER: /^version:\s*"?([^"\s]+)"?\s*$/mu,
  CHART_APP: /^appVersion:\s*"?([^"\s]+)"?\s*$/mu,
  REMOTE_TAG_LINE: /^[0-9a-f]{40}\s+refs\/tags\/(.+)$/u,
});
const PRE_TAG_ORDERING_SCOPE = Object.freeze({
  checked: Object.freeze(['git_tags', 'npm']),
  deferredToPublish: Object.freeze(['docker_latest', 'github_latest']),
  deferredNote: 'Docker Hub :latest and GitHub Releases latest are verified post-tag during publish',
  note: 'pre-tag status checks Git tags and npm ordering only; ' +
    'Docker Hub :latest and GitHub Releases latest are verified post-tag during publish',
});
const NPM_AVAILABILITY = Object.freeze({
  AVAILABLE: 'available', ALREADY_PUBLISHED: 'already_published',
  UNAVAILABLE: 'unavailable', OFFLINE_UNVERIFIED: 'offline_unverified',
});
const CHECK = Object.freeze({
  CLEAN_TREE: 'clean_release_content', HEAD_ON_REMOTE_MAIN: 'head_on_remote_main',
  RELEASE_PROOF: 'durable_release_proof_for_exact_sha',
  VERSIONS_AGREE: 'versions_and_changelog_agree', TAG_ABSENT: 'tag_absent',
  NPM_VERSION_AVAILABLE: 'npm_version_available',
  ARTIFACT_PROOF: 'durable_artifact_proof_for_exact_sha',
  CANDIDATE_BUNDLE_VERIFIED: 'candidate_bundle_available_and_verified',
  VERSION_ORDERING: 'release_version_ordering',
});

const parseArguments = (argv) => parsePreflightStatusArguments(argv);
const parseCommand = (argv, env = process.env) => parsePreflightCommand(argv, env);
const readChartVersion = (chartText, pattern) => pattern.exec(chartText)?.[1] ?? CFG.EMPTY;
const resolveRepository = (packageJson) =>
  parseGitHubRepositorySlug(packageJson?.repository) || CFG.EMPTY;
const readJson = (root, rel) => JSON.parse(fs.readFileSync(path.join(root, rel), CFG.ENCODING));
const readText = (root, rel) => fs.readFileSync(path.join(root, rel), CFG.ENCODING);
const gitViaChild = (root) => (args) => execGit(args, {cwd: root}).toString(CFG.ENCODING).trim();
const defaultProofResolver = ({proofId, sha, remote, root}) =>
  resolveProof({proofId, sha, remote, cwd: root});

function refuseReleaseProbe(action, env = process.env) {
  if (env) refuseUnderProbe(action, env);
  refuseUnderProbe(action, process.env);
}

function formatCanonicalRepositoryUrl(repository) {
  const slug = parseGitHubRepositorySlug(repository);
  return slug ? `${CFG.GITHUB_URL_PREFIX}${slug}` : CFG.EMPTY;
}

function classifyNpmRegistryAvailability(packageName, version, npmMeta, repositoryUrl) {
  const inspected = inspectNpmState(npmMeta, version, packageName, repositoryUrl);
  if (!inspected.ok) {
    return {
      outcome: NPM_AVAILABILITY.UNAVAILABLE, packageName, version,
      code: inspected.code, because: `${inspected.code}: ${inspected.detail}`, npmMeta,
    };
  }
  return Object.hasOwn(npmMeta.versions, version) ?
    {outcome: NPM_AVAILABILITY.ALREADY_PUBLISHED, packageName, version, npmMeta} :
    {
      outcome: NPM_AVAILABILITY.AVAILABLE, packageName, version,
      existingCount: Object.keys(npmMeta.versions).length, npmMeta,
    };
}

const NPM_CHECK_DEFAULTS = Object.freeze({
  repositoryUrl: CFG.DEFAULT_REPO_URL, offline: false,
  registryUrl: CFG.NPM_REG, timeoutMs: CFG.NPM_TIMEOUT, readNpmMetadata: null,
});

async function defaultNpmVersionChecker(options = {}) {
  const opts = {...NPM_CHECK_DEFAULTS, ...options};
  const env = opts.env === undefined ? process.env : opts.env;
  if (opts.offline) {
    return {
      outcome: NPM_AVAILABILITY.OFFLINE_UNVERIFIED, packageName: opts.packageName,
      version: opts.version, because: CFG.NPM_OFFLINE_REASON,
    };
  }
  refuseReleaseProbe(CFG.NPM_PROBE, env);
  let result;
  if (typeof opts.readNpmMetadata !== 'function') {
    result = {
      outcome: NPM_AVAILABILITY.UNAVAILABLE, packageName: opts.packageName,
      version: opts.version, because: CFG.NPM_READER_UNWIRED,
    };
  } else {
    try {
      const npmMeta = await opts.readNpmMetadata(opts.packageName, {
        registryUrl: opts.registryUrl, fetchImpl: opts.fetchImpl || globalThis.fetch,
        timeoutMs: opts.timeoutMs, allowNotFound: false, env,
      });
      result = classifyNpmRegistryAvailability(
        opts.packageName, opts.version, npmMeta, opts.repositoryUrl,
      );
    } catch (error) {
      const detail = String(error?.message || CFG.NPM_READ_FAIL).trim();
      result = {
        outcome: NPM_AVAILABILITY.UNAVAILABLE, packageName: opts.packageName,
        version: opts.version, because: detail,
      };
    }
  }
  return result;
}

function defaultBundleAvailabilityChecker({
  artifactProof, repository, expectedSha, expectedVersion, offline = false,
}) {
  return verifyCandidateBundleAvailability({
    artifactProof, repository, expectedSha, expectedVersion, offline,
  });
}

function parseRemoteTagEntries(rawLines) {
  return rawLines.map((line) => PATTERNS.REMOTE_TAG_LINE.exec(line.trim())?.[1] ?? line.trim());
}

function changelogSectionState(changelogText, version, root = null) {
  try {
    extractChangelogSection(changelogText, version);
    const overviewPath = root ? path.join(root, CFG.OVERVIEW) : null;
    if (overviewPath && fs.existsSync(overviewPath)) {
      const template = fs.readFileSync(overviewPath, CFG.ENCODING);
      renderReleaseNotes(changelogText, version, {mode: OVERVIEW_MODE, template});
    }
    return {present: true, problem: CFG.EMPTY};
  } catch (error) {
    return {present: false, problem: error.message};
  }
}

function readReleaseManifests(root, sourceVersions) {
  const packageJson = readJson(root, CFG.PKG_JSON);
  const packageLock = readJson(root, CFG.PKG_LOCK);
  const chartText = readText(root, CFG.CHART);
  const packageName = typeof packageJson.name === 'string' ? packageJson.name.trim() : CFG.EMPTY;
  const version = String(packageJson.version || CFG.EMPTY);
  const rootLockVersion = packageLock.packages?.['']?.version || CFG.EMPTY;
  return {
    packageName, version, tag: `${CFG.TAG_PREFIX}${version}`,
    repository: resolveRepository(packageJson),
    versionSources: {
      packageJson: version, packageLock: String(packageLock.version || CFG.EMPTY),
      packageLockRoot: String(rootLockVersion), cli: sourceVersions.cli,
      entrypoint: sourceVersions.entrypoint,
      chart: readChartVersion(chartText, PATTERNS.CHART_VER),
      chartApp: readChartVersion(chartText, PATTERNS.CHART_APP),
    },
    changelog: changelogSectionState(readText(root, CFG.CHANGELOG), version, root),
  };
}

function offlineProofUnavailable(proofId, subjectSha) {
  return {
    outcome: PROOF_OUTCOME.UNAVAILABLE, proofId, subjectSha, because: CFG.PROOF_OFFLINE_REASON,
  };
}

const splitLines = (raw) => raw.split(CFG.NL).map((line) => line.trim()).filter(Boolean);

function gatherOfflineGitAndProofFacts({git, manifests}) {
  const headSha = git([CFG.GIT_REV_PARSE, CFG.GIT_HEAD]);
  const localTags = git([...GIT_TAG_LIST_ARGS, manifests.tag]).split(CFG.NL).filter(Boolean);
  const allLocalTags = splitLines(git([...GIT_TAG_LIST_ARGS, CFG.GIT_TAG_GLOB]));
  return {
    headSha, remoteMainSha: null, headMergeBaseWithRemoteMain: null,
    statusLines: splitLines(git([...GIT_STATUS_ARGS])),
    releaseProof: offlineProofUnavailable(PROOF.RELEASE_FULL, headSha),
    artifactProof: offlineProofUnavailable(PROOF.RELEASE_ARTIFACT, headSha),
    localTags, remoteTagLines: [], releaseTags: [...new Set(allLocalTags)],
    offline: true, remoteTagsVerified: false,
  };
}

function gatherOnlineGitAndProofFacts({git, manifests, remote, root, proofResolver}) {
  git([...GIT_FETCH_ARGS, remote]);
  const headSha = git([CFG.GIT_REV_PARSE, CFG.GIT_HEAD]);
  const remoteMainSha = git([CFG.GIT_REV_PARSE, `${remote}/${CFG.MAIN}`]);
  const releaseProof = proofResolver({proofId: PROOF.RELEASE_FULL, sha: headSha, remote, root});
  const artifactProof = proofResolver({
    proofId: PROOF.RELEASE_ARTIFACT, sha: headSha, remote, root,
  });
  const localTags = git([...GIT_TAG_LIST_ARGS, manifests.tag]).split(CFG.NL).filter(Boolean);
  const remoteTagLines = git([...GIT_LS_REMOTE_TAGS_ARGS, remote, `refs/tags/${manifests.tag}`])
    .split(CFG.NL).filter(Boolean);
  const allLocalTags = splitLines(git([...GIT_TAG_LIST_ARGS, CFG.GIT_TAG_GLOB]));
  const allRemoteLines = splitLines(
    git([...GIT_LS_REMOTE_TAG_REFS_ARGS, remote, CFG.GIT_TAG_GLOB]),
  );
  return {
    headSha, remoteMainSha,
    headMergeBaseWithRemoteMain: git([CFG.GIT_MERGE_BASE, headSha, remoteMainSha]),
    statusLines: splitLines(git([...GIT_STATUS_ARGS])),
    releaseProof, artifactProof, localTags, remoteTagLines,
    releaseTags: [...new Set([...allLocalTags, ...parseRemoteTagEntries(allRemoteLines)])],
    offline: false, remoteTagsVerified: true,
  };
}

function buildNpmAvailabilityRequest(manifests, options) {
  const npmVersionChecker = options.npmVersionChecker || defaultNpmVersionChecker;
  const req = {
    packageName: manifests.packageName, version: manifests.version,
    repositoryUrl: formatCanonicalRepositoryUrl(manifests.repository),
    offline: Boolean(options.offline),
  };
  if (options.fetchImpl) req.fetchImpl = options.fetchImpl;
  if (options.npmTimeoutMs !== undefined) req.timeoutMs = options.npmTimeoutMs;
  if (npmVersionChecker === defaultNpmVersionChecker && options.readNpmMetadata) {
    req.readNpmMetadata = options.readNpmMetadata;
  }
  return {npmVersionChecker, req};
}

function resolveGatherOptions(options) {
  const root = options.root || REPO_ROOT;
  return {
    root, remote: options.remote || CFG.REMOTE, offline: Boolean(options.offline),
    env: options.env === undefined ? process.env : options.env,
    git: options.git || gitViaChild(root),
    proofResolver: options.proofResolver || defaultProofResolver,
    bundleAvailabilityChecker:
      options.bundleAvailabilityChecker || defaultBundleAvailabilityChecker,
    sourceVersions: options.sourceVersions || {cli: CLI_VERSION, entrypoint: ENTRYPOINT_VERSION},
  };
}

async function gatherReleaseFacts(options = {}) {
  const cfg = resolveGatherOptions(options);
  refuseReleaseProbe(CFG.STATUS_PROBE, cfg.env);
  const manifests = readReleaseManifests(cfg.root, cfg.sourceVersions);
  const gitAndProof = cfg.offline ?
    gatherOfflineGitAndProofFacts({git: cfg.git, manifests}) :
    gatherOnlineGitAndProofFacts({
      git: cfg.git, manifests, remote: cfg.remote, root: cfg.root, proofResolver: cfg.proofResolver,
    });
  const {npmVersionChecker, req} = buildNpmAvailabilityRequest(manifests, options);
  const npmAvailability = await npmVersionChecker(req);
  return {
    ...manifests, remote: cfg.remote, ...gitAndProof, npmAvailability,
    bundleAvailability: cfg.bundleAvailabilityChecker({
      artifactProof: gitAndProof.artifactProof, repository: manifests.repository,
      expectedSha: gitAndProof.headSha, expectedVersion: manifests.version, offline: cfg.offline,
    }),
  };
}

function versionDisagreements(facts) {
  return Object.entries(facts.versionSources)
    .filter(([, value]) => value !== facts.version)
    .map(([source, value]) => `${source}=${value || CFG.ABSENT}`);
}

function proofDetailFor(proofId, proof, headSha) {
  if (proof?.outcome === PROOF_OUTCOME.PROVEN) {
    return `${proofId} receipt ${proof.objectSha} proves ${headSha}`;
  }
  if (proof?.outcome === PROOF_OUTCOME.UNPROVEN) {
    return `no ${proofId} receipt exists for ${headSha}`;
  }
  return `${proofId} authority unavailable: ${proof?.because || CFG.UNKNOWN_PROOF}`;
}

function npmAvailabilityDetail(availability, version) {
  const outcome = availability ? availability.outcome : CFG.EMPTY;
  const pkg = availability?.packageName || CFG.ABSENT;
  if (outcome === NPM_AVAILABILITY.AVAILABLE) return `${pkg}@${version} is not yet published on npm`;
  if (outcome === NPM_AVAILABILITY.ALREADY_PUBLISHED) {
    return `${pkg}@${version} is already published on npm`;
  }
  if (outcome === NPM_AVAILABILITY.OFFLINE_UNVERIFIED) {
    return `${pkg}@${version} unverified: ${availability.because}`;
  }
  return `npm availability unavailable: ${availability?.because || CFG.UNKNOWN_NPM}`;
}

function buildVersionCheck(facts) {
  const disagreements = versionDisagreements(facts);
  const packageNameOk = facts.packageName === CANONICAL_PACKAGE_NAME;
  const parts = [
    disagreements.length === 0 ?
      `all version literals read ${facts.version}` :
      `disagree with ${facts.version}: ${disagreements.join(CFG.COMMA_SPACE)}`,
    facts.changelog.present ?
      `changelog section [${facts.version}] present` : facts.changelog.problem,
  ];
  if (!packageNameOk) {
    parts.push(
      `package.json name must be ${CANONICAL_PACKAGE_NAME} (got ${facts.packageName || CFG.ABSENT})`,
    );
  }
  return {
    id: CHECK.VERSIONS_AGREE,
    ok: packageNameOk && disagreements.length === 0 && facts.changelog.present,
    detail: parts.join(CFG.SEMICOLON_SPACE),
  };
}

function buildHeadHistoryCheck(facts) {
  if (facts.offline === true) {
    return {
      id: CHECK.HEAD_ON_REMOTE_MAIN, ok: false,
      detail: `HEAD ${facts.headSha} ${CFG.HEAD_OFFLINE_DETAIL} (${facts.remote}/${CFG.MAIN})`,
    };
  }
  let detail;
  if (facts.headSha === facts.remoteMainSha) {
    detail = `HEAD ${facts.headSha} is ${facts.remote}/${CFG.MAIN}`;
  } else if (facts.headMergeBaseWithRemoteMain === facts.headSha) {
    detail = `HEAD ${facts.headSha} is on ${facts.remote}/${CFG.MAIN} ` +
      `history (remote head ${facts.remoteMainSha} has moved past it)`;
  } else {
    detail = `HEAD ${facts.headSha} is not on ${facts.remote}/${CFG.MAIN} ` +
      `history (remote head ${facts.remoteMainSha})`;
  }
  return {
    id: CHECK.HEAD_ON_REMOTE_MAIN, ok: facts.headMergeBaseWithRemoteMain === facts.headSha, detail,
  };
}

function buildTagAbsentCheck(facts) {
  const remoteUnverified = facts.offline === true || facts.remoteTagsVerified === false;
  if (remoteUnverified) {
    const detail = facts.localTags.length > 0 ?
      `${facts.tag} already exists locally (local ${facts.localTags.length}; ` +
        `${CFG.TAG_OFFLINE_DETAIL})` :
      `${facts.tag} ${CFG.TAG_OFFLINE_DETAIL}`;
    return {id: CHECK.TAG_ABSENT, ok: false, detail};
  }
  if (facts.localTags.length > 0 || facts.remoteTagLines.length > 0) {
    return {
      id: CHECK.TAG_ABSENT, ok: false,
      detail: `${facts.tag} already exists (local ${facts.localTags.length}, ` +
        `remote ${facts.remoteTagLines.length})`,
    };
  }
  return {id: CHECK.TAG_ABSENT, ok: true, detail: `${facts.tag} not yet tagged`};
}

function isQualifiedVerdict(verdict) {
  return Boolean(verdict) && (
    verdict.effectiveVerdict === CFG.PASSED_QUALIFIED ||
    (verdict.ownPassedOnRetry ?? 0) > 0 ||
    (verdict.inheritedPassedOnRetry ?? 0) > 0
  );
}

function buildReleaseProofCheck(facts) {
  const proof = facts.releaseProof;
  const ok = proof?.outcome === PROOF_OUTCOME.PROVEN;
  const baseDetail = proofDetailFor(PROOF.RELEASE_FULL, proof, facts.headSha);
  if (!ok || !isQualifiedVerdict(proof.verdict)) {
    return {id: CHECK.RELEASE_PROOF, ok, detail: baseDetail};
  }
  const v = proof.verdict;
  const own = v.ownPassedOnRetry ?? 0;
  const inherited = v.inheritedPassedOnRetry ?? 0;
  return {
    id: CHECK.RELEASE_PROOF, ok: true,
    detail: `${baseDetail} [${v.effectiveVerdict}: own=${own} inherited=${inherited}]`,
    verdict: {
      effectiveVerdict: v.effectiveVerdict, ownResult: v.ownResult ?? null,
      ownPassedOnRetry: own, inheritedPassedOnRetry: inherited,
      historicalDetailIncomplete: Boolean(v.historicalDetailIncomplete),
    },
    firstFailures: summarizeVerdictFirstFailures(v),
    detailLines: formatQualifiedVerdictLines(v, CFG.SUB_DETAIL_INDENT),
  };
}

function buildBundleAvailabilityCheck(facts) {
  const ba = facts.bundleAvailability;
  const ok = ba?.outcome === BUNDLE_AVAILABILITY.VERIFIED;
  if (ok) {
    const expiry = ba.expiresAt ? `, expiresAt=${ba.expiresAt}` : CFG.EMPTY;
    return {
      id: CHECK.CANDIDATE_BUNDLE_VERIFIED, ok: true, expiresAt: ba.expiresAt ?? null,
      detail: `candidate bundle ${ba.artifactName} verified (run ${ba.runId}${expiry})`,
    };
  }
  const outcome = ba?.outcome || CFG.ABSENT;
  const because = ba?.because || CFG.UNKNOWN_BUNDLE;
  return {
    id: CHECK.CANDIDATE_BUNDLE_VERIFIED, ok: false, expiresAt: ba?.expiresAt ?? null,
    detail: `candidate bundle ${outcome}: ${because}`,
  };
}

function unavailableNpmOrdering(npmAvailability, fallbackBecause) {
  return {
    available: false, because: fallbackBecause || CFG.UNKNOWN_NPM,
    outcome: npmAvailability?.outcome || CFG.ABSENT,
  };
}

function npmMetaForOrderingCheck(npmAvailability) {
  if (!npmAvailability || npmAvailability.outcome === NPM_AVAILABILITY.OFFLINE_UNVERIFIED) {
    return unavailableNpmOrdering(npmAvailability, npmAvailability?.because);
  }
  const hasRawDoc = npmAvailability.npmMeta !== undefined && npmAvailability.npmMeta !== null;
  if (npmAvailability.outcome === NPM_AVAILABILITY.UNAVAILABLE && !npmAvailability.code) {
    return unavailableNpmOrdering(npmAvailability, npmAvailability.because);
  }
  return hasRawDoc ?
    {available: true, npmMeta: npmAvailability.npmMeta} :
    unavailableNpmOrdering(npmAvailability, CFG.UNKNOWN_NPM);
}

function npmCheckFailure(avail, version) {
  return {
    id: CHECK.NPM_VERSION_AVAILABLE, ok: false, detail: npmAvailabilityDetail(avail, version),
  };
}

function buildNpmAvailabilityCheck(facts) {
  const avail = facts.npmAvailability;
  if (avail?.outcome !== NPM_AVAILABILITY.AVAILABLE) return npmCheckFailure(avail, facts.version);
  const rawDoc = avail.npmMeta;
  if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) {
    return npmCheckFailure(
      {outcome: NPM_AVAILABILITY.UNAVAILABLE, because: CFG.UNKNOWN_NPM}, facts.version,
    );
  }
  const repositoryUrl = formatCanonicalRepositoryUrl(facts.repository);
  const inspected = inspectNpmState(rawDoc, facts.version, CANONICAL_PACKAGE_NAME, repositoryUrl);
  if (!inspected.ok) {
    return npmCheckFailure({
      outcome: NPM_AVAILABILITY.UNAVAILABLE, because: `${inspected.code}: ${inspected.detail}`,
    }, facts.version);
  }
  if (Object.hasOwn(rawDoc.versions, facts.version)) {
    return npmCheckFailure(
      {outcome: NPM_AVAILABILITY.ALREADY_PUBLISHED, packageName: avail.packageName}, facts.version,
    );
  }
  return {
    id: CHECK.NPM_VERSION_AVAILABLE, ok: true, detail: npmAvailabilityDetail(avail, facts.version),
  };
}

function buildVersionOrderingCheck(facts) {
  const npmCheck = npmMetaForOrderingCheck(facts.npmAvailability);
  if (!npmCheck.available) {
    return {
      id: CHECK.VERSION_ORDERING, ok: false, code: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      orderingScope: PRE_TAG_ORDERING_SCOPE,
      detail: `${ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN}: npm metadata ${npmCheck.outcome} ` +
        `(${npmCheck.because}); cannot verify npm version ordering (${PRE_TAG_ORDERING_SCOPE.note})`,
    };
  }
  const ordering = evaluateChannelOrdering({
    candidate: {
      version: facts.version, packageName: CANONICAL_PACKAGE_NAME,
      repositoryUrl: formatCanonicalRepositoryUrl(facts.repository),
    },
    releaseTags: facts.releaseTags, npmMeta: npmCheck.npmMeta,
    dockerLatestInfo: null, githubLatestTag: null,
  });
  if (ordering.ok) {
    const gitHead = ordering.heads.gitHighestStable || CFG.NONE;
    const npmHead = ordering.heads.npmLatest || CFG.NONE;
    return {
      id: CHECK.VERSION_ORDERING, ok: true, orderingScope: PRE_TAG_ORDERING_SCOPE,
      detail: `${facts.version} ordered against Git tags (${gitHead}) and npm (${npmHead}) only; ` +
        PRE_TAG_ORDERING_SCOPE.deferredNote,
    };
  }
  return {
    id: CHECK.VERSION_ORDERING, ok: false, code: ordering.code,
    orderingScope: PRE_TAG_ORDERING_SCOPE,
    detail: `${ordering.code}: ${ordering.detail} (${PRE_TAG_ORDERING_SCOPE.note})`,
  };
}

function enforceRequiredCheckIds(checks, requiredChecks) {
  if (!Array.isArray(requiredChecks) || requiredChecks.length === 0) return;
  const present = new Set(checks.map((check) => check.id));
  for (const requiredId of requiredChecks) {
    if (!present.has(requiredId)) {
      checks.push({
        id: requiredId, ok: false, detail: `${requiredId}: ${CFG.REQUIRED_CHECK_MISSING}`,
      });
    }
  }
}

function evaluateReleasePreflight(facts, {requiredChecks = []} = {}) {
  const artifactProofIsValid = facts.artifactProof?.outcome === PROOF_OUTCOME.PROVEN;
  const checks = [
    {
      id: CHECK.CLEAN_TREE, ok: facts.statusLines.length === 0,
      detail: facts.statusLines.length === 0 ?
        CFG.CLEAN_TREE_OK :
        `${facts.statusLines.length} dirty path(s): ${facts.statusLines.join(CFG.COMMA_SPACE)}`,
    },
    buildHeadHistoryCheck(facts),
    buildReleaseProofCheck(facts),
    buildVersionCheck(facts),
    buildTagAbsentCheck(facts),
    buildNpmAvailabilityCheck(facts),
    {
      id: CHECK.ARTIFACT_PROOF, ok: artifactProofIsValid,
      detail: proofDetailFor(PROOF.RELEASE_ARTIFACT, facts.artifactProof, facts.headSha),
    },
    buildBundleAvailabilityCheck(facts),
    buildVersionOrderingCheck(facts),
  ];
  enforceRequiredCheckIds(checks, requiredChecks);
  const allOk = checks.every((check) => check.ok);
  return {
    ok: allOk, version: facts.version, headSha: facts.headSha,
    orderingScope: PRE_TAG_ORDERING_SCOPE, checks,
    commands: allOk ? [
      `git tag -a ${facts.tag} -m "lagrange-server ${facts.version}" ${facts.headSha}`,
      `git push ${facts.remote} ${facts.tag}`,
    ] : [],
  };
}

function renderPreflight(result) {
  const lines = [
    `release preflight for ${result.version} at ${result.headSha}: ` +
      `${result.ok ? CFG.STATUS_READY : CFG.STATUS_BLOCKED}`,
    `  scope: ${PRE_TAG_ORDERING_SCOPE.note}`,
  ];
  for (const check of result.checks) {
    lines.push(`  ${check.ok ? CFG.OK_MARK : CFG.FAIL_MARK} ${check.id}: ${check.detail}`);
    if (Array.isArray(check.detailLines)) lines.push(...check.detailLines);
  }
  if (result.ok) lines.push(CFG.READY_HINT, ...result.commands.map((c) => `  ${c}`));
  else lines.push(CFG.BLOCKED_HINT);
  return lines.join(CFG.NL);
}

async function runReleasePreflight({
  json = false, log = (line) => process.stdout.write(`${line}${CFG.NL}`),
  requiredChecks = [], ...gatherOptions
} = {}) {
  refuseReleaseProbe(CFG.STATUS_PROBE, gatherOptions.env);
  const result = evaluateReleasePreflight(
    await gatherReleaseFacts(gatherOptions), {requiredChecks},
  );
  log(json ? JSON.stringify(result, null, CFG.INDENT) : renderPreflight(result));
  return {exitCode: result.ok ? CFG.EXIT_OK : CFG.EXIT_BLOCKED, result};
}

function writeGitHubOutputs(outputPath, values) {
  if (!outputPath) return;
  const lines = Object.entries(values).map(([key, val]) => `${key}=${String(val)}`);
  fs.appendFileSync(outputPath, `${lines.join(CFG.NL)}${CFG.NL}`, CFG.ENCODING);
}

function logBlockedPayload(log, error, fallbackCode) {
  const payload = {ok: false, code: error.code || fallbackCode, message: error.message};
  log(JSON.stringify(payload, null, CFG.INDENT));
  return {exitCode: CFG.EXIT_BLOCKED, result: payload};
}

function resolvePrepareArtifactStore(deps, repository, env) {
  if (deps.artifactStore) return deps.artifactStore;
  if (typeof deps.createLiveArtifactStore === 'function') {
    return deps.createLiveArtifactStore({repository, env});
  }
  throw new ReconcileError(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, CFG.ARTIFACT_STORE_UNWIRED);
}

function buildPrepareBundleOptions(options, deps, artifactStore) {
  const root = deps.root || REPO_ROOT;
  const stageDir = options.stageDir ? path.resolve(root, options.stageDir) : undefined;
  const bundleOpts = {
    root, stageDir, remote: options.remote, runId: options.runId || undefined,
    artifactName: options.artifactName || undefined,
    recordProofAfter: options.recordProof === true, artifactStore,
  };
  if (deps.proofAuthority) bundleOpts.proofAuthority = deps.proofAuthority;
  if (deps.steps) bundleOpts.steps = deps.steps;
  if (deps.candidate) bundleOpts.candidate = deps.candidate;
  return bundleOpts;
}

async function runOptionalLiveChecks(options, deps, binding, env, log) {
  if (!options.live) return null;
  if (typeof deps.runLivePublishabilityChecks !== 'function') {
    return logBlockedPayload(
      log,
      new ReconcileError(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, CFG.LIVE_CHECKS_UNWIRED),
      RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
    );
  }
  const live = await deps.runLivePublishabilityChecks({
    packageName: binding.packageName, version: binding.packageVersion,
    repository: binding.canonicalRepository, allowExisting: false, env,
    ...(deps.fetchImpl ? {fetchImpl: deps.fetchImpl} : {}),
    ...(deps.npmTimeoutMs !== undefined ? {npmTimeoutMs: deps.npmTimeoutMs} : {}),
  });
  if (live.ok) return null;
  log(JSON.stringify({ok: false, live}, null, CFG.INDENT));
  return {exitCode: CFG.EXIT_BLOCKED, result: {ok: false, live}};
}

async function runPrepareCommand(options, deps = {}) {
  const root = deps.root || REPO_ROOT;
  const env = deps.env || process.env;
  const log = deps.log || ((line) => process.stdout.write(`${line}${CFG.NL}`));
  refuseReleaseProbe(CFG.PREPARE_PROBE, env);
  let binding;
  try {
    assertMutatingCommandEnvAllowed(COMMAND.PREPARE, env);
    binding = readCheckedOutPackageBinding(root, deps.repository, deps.packageName);
  } catch (error) {
    return logBlockedPayload(log, error, CLI_ERROR_CODE.INVALID_CLI_ARGUMENT);
  }
  const liveBlocked = await runOptionalLiveChecks(options, deps, binding, env, log);
  if (liveBlocked) return liveBlocked;
  if (typeof deps.prepareCandidateBundle !== 'function') {
    return logBlockedPayload(
      log,
      new ReconcileError(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, CFG.PREPARE_BUNDLE_UNWIRED),
      RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE,
    );
  }
  let artifactStore;
  try {
    artifactStore = resolvePrepareArtifactStore(deps, binding.canonicalRepository, env);
  } catch (error) {
    return logBlockedPayload(log, error, RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE);
  }
  const result = await deps.prepareCandidateBundle(
    buildPrepareBundleOptions(options, deps, artifactStore),
  );
  writeGitHubOutputs(options.githubOutput, {
    reused: result.reused, artifact_name: result.artifactName,
    bundle_sha256: result.bundleSha256, version: result.version,
  });
  log(JSON.stringify({ok: true, ...result}, null, CFG.INDENT));
  return {exitCode: CFG.EXIT_OK, result};
}

function resolvePublishAdapters(deps, ctx) {
  if (deps.adapters) return deps.adapters;
  if (typeof deps.createLivePublishAdapters === 'function') {
    return deps.createLivePublishAdapters(ctx);
  }
  throw new ReconcileError(RECONCILE_OUTCOME.CHANNEL_UNAVAILABLE, CFG.PUBLISH_ADAPTERS_UNWIRED);
}

async function runPublishCommand(options, deps = {}) {
  const root = deps.root || REPO_ROOT;
  const env = deps.env === undefined ? process.env : deps.env;
  const log = deps.log || ((line) => process.stdout.write(`${line}${CFG.NL}`));
  let validated;
  try {
    validated = validatePublishCommandOptions(options, env);
  } catch (error) {
    return logBlockedPayload(log, error, CLI_ERROR_CODE.INVALID_CLI_ARGUMENT);
  }
  refuseReleaseProbe(CFG.PUBLISH_PROBE, env);
  try {
    const binding = readCheckedOutPackageBinding(root, deps.repository, deps.packageName);
    const adapters = resolvePublishAdapters(deps, {
      root, remote: validated.remote, repository: binding.canonicalRepository, env,
    });
    const result = await reconcileReleasePublication({
      authorizedVersion: validated.authorizeVersion, sha: validated.sha,
      bundleDir: path.resolve(root, validated.bundleDir), remote: validated.remote, root, env,
      packageName: binding.packageName, repository: binding.canonicalRepository,
      dockerRepo: CFG.DEFAULT_REPO, adapters,
    });
    log(JSON.stringify(result, null, CFG.INDENT));
    return {exitCode: CFG.EXIT_OK, result};
  } catch (error) {
    return logBlockedPayload(log, error, RECONCILE_OUTCOME.PUBLISH_FAILED);
  }
}

function parseAndValidateCli(argv, env) {
  const parsed = parseCommand(argv, env);
  if (!parsed.help) {
    if (parsed.command === COMMAND.STATUS) assertPreflightStatusEnvAllowed(env);
    else assertMutatingCommandEnvAllowed(parsed.command, env);
  }
  return parsed;
}

async function runCli(argv, deps = {}) {
  const log = deps.log || ((line) => process.stdout.write(`${line}${CFG.NL}`));
  const errLog = deps.errLog || ((line) => process.stderr.write(`${line}${CFG.NL}`));
  const env = deps.env || process.env;
  let parsed;
  try {
    parsed = parseAndValidateCli(argv, env);
  } catch (error) {
    const payload = {
      ok: false, code: error.code || CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      message: error.message, ...(error.usage ? {usage: error.usage} : {}),
    };
    errLog(JSON.stringify(payload, null, CFG.INDENT));
    return {exitCode: CFG.EXIT_BLOCKED, result: payload};
  }
  if (parsed.help) {
    log(parsed.usage);
    return {
      exitCode: CFG.EXIT_OK,
      result: {ok: true, help: true, command: parsed.command, usage: parsed.usage},
    };
  }
  if (parsed.command === COMMAND.PREPARE) return runPrepareCommand(parsed.options, deps);
  if (parsed.command === COMMAND.PUBLISH) return runPublishCommand(parsed.options, deps);
  return runReleasePreflight({...deps, ...parsed.options});
}

async function main(argv, deps = {}) {
  return (await runCli(argv, deps)).exitCode;
}

export {
  BUNDLE_AVAILABILITY, CHECK, CLI_ERROR_CODE, COMMAND, NPM_AVAILABILITY,
  PRE_TAG_ORDERING_SCOPE, ReleaseCliError, defaultNpmVersionChecker,
  evaluateReleasePreflight, gatherReleaseFacts, main, parseArguments, parseCommand,
  renderPreflight, runCli, runPrepareCommand, runPublishCommand, runReleasePreflight,
};
