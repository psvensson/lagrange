/**
 * Unified release CLI (`status` [default], `prepare`, `publish`).
 *
 *   node scripts/release-preflight.js [status] [--json] [--remote <name>] [--offline]
 *   node scripts/release-preflight.js prepare [--stage-dir <dir>] [--run-id <id>] [--artifact-name <name>] [--remote <name>] [--live] [--record-proof] [--github-output <file>] [--json]
 *   node scripts/release-preflight.js publish --authorize-version <semver> --sha <40-char-sha> --bundle-dir <dir> [--remote <name>] [--json]
 */

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {CLI_VERSION} from '../src/cli/cli-constants.js';
import {ENTRYPOINT_VERSION} from '../src/constants/entrypoint.js';
import {refuseUnderProbe} from '../src/test-helpers/probe-guard.js';
import {execGit} from './checks/git-invocation.js';
import {OUTCOME as PROOF_OUTCOME, PROOF, resolveProof} from './proof-authority.js';
import {OVERVIEW_MODE, extractChangelogSection, renderReleaseNotes} from './release-notes.js';
import {
  formatQualifiedVerdictLines, summarizeVerdictFirstFailures,
} from './release-proof-obligations.js';
import {
  BUNDLE_AVAILABILITY, verifyCandidateBundleAvailability,
} from './release/bundle-availability.js';
import {prepareCandidateBundle} from './release/candidate-bundle.js';
import {
  CANONICAL_PACKAGE_NAME, ORDERING_OUTCOME, evaluateChannelOrdering,
} from './release/channel-ordering.js';
import {RECONCILE_OUTCOME, reconcileReleasePublication} from './release/channel-reconciler.js';
import {
  createLiveArtifactStore,
  createLiveDockerAdapter,
  createLiveGitHubAdapter,
  createLiveNpmAdapter,
  createLivePublishAdapters,
  createLiveReceiptStore,
  createLiveReleaseTagsAdapter,
  runLivePublishabilityChecks,
} from './release/live-adapters.js';
import {
  parseGitHubRepositorySlug,
  readCheckedOutPackageBinding,
} from './release/post-tag-identity.js';
import {
  CLI_ERROR_CODE,
  COMMAND,
  ReleaseCliError,
  assertMutatingCommandEnvAllowed,
  assertPreflightStatusEnvAllowed,
  parsePreflightCommand,
  parsePreflightStatusArguments,
  validatePublishCommandOptions,
} from './release/publish-cli.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CFG = Object.freeze({
  ENCODING: 'utf8', ARGV_OFFSET: 2, EXIT_OK: 0, EXIT_BLOCKED: 1, INDENT: 2,
  REMOTE: 'origin', MAIN: 'main', TAG_PREFIX: 'v', PKG_JSON: 'package.json',
  PKG_LOCK: 'package-lock.json', CHANGELOG: 'CHANGELOG.md',
  CHART: 'charts/lagrange-node/Chart.yaml', OVERVIEW: 'docs/dockerhub-overview.md',
  SOLVE_EXCL: ':!solve', NL: '\n', ABSENT: 'absent', EMPTY: '', NONE: 'none',
  UNKNOWN_PROOF: 'unknown proof state', UNKNOWN_NPM: 'npm availability not checked',
  UNKNOWN_BUNDLE: 'candidate bundle availability not verified',
  PASSED_QUALIFIED: 'passed-qualified', SUB_DETAIL_INDENT: '    ',
  OK_MARK: 'ok  ', FAIL_MARK: 'FAIL', READY_HINT:
    'release with (the tag workflow consumes this proof and publishes the rest):',
  BLOCKED_HINT: 'fix the failing checks; nothing was tagged',
  WIN32: 'win32', NPM_WIN: 'npm.cmd', NPM_POSIX: 'npm', NPM_VIEW: 'view',
  NPM_NAME: 'name', NPM_VERSIONS: 'versions', NPM_DIST_TAGS: 'dist-tags', NPM_JSON: '--json',
  NPM_REG_FLAG: '--registry', NPM_REG: 'https://registry.npmjs.org/', NPM_TIMEOUT: 30000,
  NPM_OFFLINE_REASON: 'offline mode requested; npm registry not queried',
  NPM_VIEW_FAIL: 'npm view failed', NPM_PROBE: 'npm version availability check',
  NPM_VIEW_MALFORMED: 'npm view returned malformed metadata payload',
  DEFAULT_REPO: 'psvensson/lagrange',
  GIT_REV_PARSE: 'rev-parse', GIT_MERGE_BASE: 'merge-base', GIT_HEAD: 'HEAD',
  GIT_TAG_GLOB: 'v[0-9]*',
});
const NPM_COMMAND = process.platform === CFG.WIN32 ? CFG.NPM_WIN : CFG.NPM_POSIX;
const GIT_FETCH_ARGS = Object.freeze(['fetch', '--quiet']);
const GIT_STATUS_ARGS = Object.freeze(['status', '--porcelain', '--', '.', CFG.SOLVE_EXCL]);
const GIT_TAG_LIST_ARGS = Object.freeze(['tag', '--list']);
const GIT_LS_REMOTE_TAGS_ARGS = Object.freeze(['ls-remote', '--tags']);
const GIT_LS_REMOTE_TAG_REFS_ARGS = Object.freeze(['ls-remote', '--tags', '--refs']);
const NPM_VIEW_STDIO = Object.freeze(['ignore', 'pipe', 'pipe']);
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
  CLEAN_TREE: 'clean_release_content',
  HEAD_ON_REMOTE_MAIN: 'head_on_remote_main',
  RELEASE_PROOF: 'durable_release_proof_for_exact_sha',
  VERSIONS_AGREE: 'versions_and_changelog_agree',
  TAG_ABSENT: 'tag_absent',
  NPM_VERSION_AVAILABLE: 'npm_version_available',
  ARTIFACT_PROOF: 'durable_artifact_proof_for_exact_sha',
  CANDIDATE_BUNDLE_VERIFIED: 'candidate_bundle_available_and_verified',
  VERSION_ORDERING: 'release_version_ordering',
});

function parseArguments(argv) {
  return parsePreflightStatusArguments(argv);
}

function parseCommand(argv, env = process.env) {
  return parsePreflightCommand(argv, env);
}

function readChartVersion(chartText, pattern) {
  const match = pattern.exec(chartText);
  return match ? match[1] : CFG.EMPTY;
}

function resolveRepository(packageJson) {
  return parseGitHubRepositorySlug(packageJson?.repository) || CFG.EMPTY;
}

function readJson(root, relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), CFG.ENCODING));
}

function readText(root, relativePath) {
  return fs.readFileSync(path.join(root, relativePath), CFG.ENCODING);
}

function gitViaChild(root) {
  return (args) => execGit(args, {cwd: root}).toString(CFG.ENCODING).trim();
}

function defaultProofResolver({proofId, sha, remote, root}) {
  return resolveProof({proofId, sha, remote, cwd: root});
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeNpmViewVersions(rawVersions) {
  if (isNonEmptyString(rawVersions)) return [rawVersions];
  if (Array.isArray(rawVersions) && rawVersions.every(isNonEmptyString)) return [...rawVersions];
  throw new Error(CFG.NPM_VIEW_MALFORMED);
}

function runNpmViewMetadata(packageName) {
  refuseUnderProbe(CFG.NPM_PROBE);
  return execFileSync(
    NPM_COMMAND,
    [
      CFG.NPM_VIEW, packageName, CFG.NPM_NAME, CFG.NPM_VERSIONS, CFG.NPM_DIST_TAGS,
      CFG.NPM_JSON, CFG.NPM_REG_FLAG, CFG.NPM_REG,
    ],
    {encoding: CFG.ENCODING, timeout: CFG.NPM_TIMEOUT, stdio: [...NPM_VIEW_STDIO]},
  );
}

function queryNpmPublishedMetadata(packageName, {runNpmView = runNpmViewMetadata} = {}) {
  const parsed = JSON.parse(runNpmView(packageName));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(CFG.NPM_VIEW_MALFORMED);
  }
  const name = Object.hasOwn(parsed, CFG.NPM_NAME) ? parsed.name : undefined;
  const versions = normalizeNpmViewVersions(parsed.versions);
  const distTags = Object.hasOwn(parsed, CFG.NPM_DIST_TAGS) ?
    parsed[CFG.NPM_DIST_TAGS] : parsed.distTags;
  return {name, versions, distTags};
}

function buildNpmMetaFromFields(versions, distTags, observedName = undefined) {
  const validVersions = Array.isArray(versions) && versions.every(isNonEmptyString);
  const versionsMap = validVersions ?
    Object.fromEntries(versions.map((ver) => [ver, {}])) : null;
  return {
    ...(observedName !== undefined ? {name: observedName} : {}),
    versions: versionsMap,
    [CFG.NPM_DIST_TAGS]: distTags,
  };
}

function buildNpmAvailabilityResult(packageName, version, res) {
  if (!res || typeof res !== 'object' || Array.isArray(res)) {
    throw new Error(CFG.NPM_VIEW_MALFORMED);
  }
  const {name: observedName, distTags} = res;
  const versions = normalizeNpmViewVersions(res.versions);
  const npmMeta = buildNpmMetaFromFields(versions, distTags, observedName);
  return versions.includes(version) ?
    {
      outcome: NPM_AVAILABILITY.ALREADY_PUBLISHED, packageName, observedName, version,
      versions, distTags, npmMeta,
    } :
    {
      outcome: NPM_AVAILABILITY.AVAILABLE, packageName, observedName, version,
      existingCount: versions.length, versions, distTags, npmMeta,
    };
}

function defaultNpmVersionChecker({
  packageName, version, offline = false, queryNpm = null, runNpmView = runNpmViewMetadata,
}) {
  if (offline) {
    return {
      outcome: NPM_AVAILABILITY.OFFLINE_UNVERIFIED, packageName, version,
      because: CFG.NPM_OFFLINE_REASON,
    };
  }
  if (!queryNpm && runNpmView === runNpmViewMetadata) refuseUnderProbe(CFG.NPM_PROBE);
  try {
    const res = queryNpm ?
      queryNpm(packageName) : queryNpmPublishedMetadata(packageName, {runNpmView});
    return buildNpmAvailabilityResult(packageName, version, res);
  } catch (error) {
    const detail = String(error?.stderr || error?.message || CFG.NPM_VIEW_FAIL).trim();
    return {outcome: NPM_AVAILABILITY.UNAVAILABLE, packageName, version, because: detail};
  }
}

function defaultBundleAvailabilityChecker({
  artifactProof, repository, expectedSha, expectedVersion, offline = false,
}) {
  return verifyCandidateBundleAvailability({
    artifactProof, repository, expectedSha, expectedVersion, offline,
  });
}

function parseRemoteTagEntries(rawLines) {
  return rawLines.map((line) => {
    const match = PATTERNS.REMOTE_TAG_LINE.exec(line.trim());
    return match ? match[1] : line.trim();
  });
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
  const packageName = typeof packageJson.name === 'string' ?
    packageJson.name.trim() : CFG.EMPTY;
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

function gatherReleaseFacts({
  root = REPO_ROOT, remote = CFG.REMOTE, offline = false,
  git = gitViaChild(root), proofResolver = defaultProofResolver,
  npmVersionChecker = defaultNpmVersionChecker,
  bundleAvailabilityChecker = defaultBundleAvailabilityChecker,
  sourceVersions = {cli: CLI_VERSION, entrypoint: ENTRYPOINT_VERSION},
} = {}) {
  const manifests = readReleaseManifests(root, sourceVersions);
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
  const allLocalTags = git([...GIT_TAG_LIST_ARGS, CFG.GIT_TAG_GLOB])
    .split(CFG.NL).map((line) => line.trim()).filter(Boolean);
  const allRemoteLines = git([...GIT_LS_REMOTE_TAG_REFS_ARGS, remote, CFG.GIT_TAG_GLOB])
    .split(CFG.NL).map((line) => line.trim()).filter(Boolean);
  const releaseTags = [...new Set([...allLocalTags, ...parseRemoteTagEntries(allRemoteLines)])];
  return {
    ...manifests, remote, headSha, remoteMainSha,
    headMergeBaseWithRemoteMain: git([CFG.GIT_MERGE_BASE, headSha, remoteMainSha]),
    statusLines: git([...GIT_STATUS_ARGS]).split(CFG.NL).map((l) => l.trim()).filter(Boolean),
    releaseProof, artifactProof, localTags, remoteTagLines, releaseTags,
    npmAvailability: npmVersionChecker({
      packageName: manifests.packageName, version: manifests.version, offline,
    }),
    bundleAvailability: bundleAvailabilityChecker({
      artifactProof, repository: manifests.repository,
      expectedSha: headSha, expectedVersion: manifests.version, offline,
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
      `disagree with ${facts.version}: ${disagreements.join(', ')}`,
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
    detail: parts.join('; '),
  };
}

function buildHeadHistoryCheck(facts) {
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
    id: CHECK.HEAD_ON_REMOTE_MAIN,
    ok: facts.headMergeBaseWithRemoteMain === facts.headSha,
    detail,
  };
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
    id: CHECK.RELEASE_PROOF,
    ok: true,
    detail: `${baseDetail} [${v.effectiveVerdict}: own=${own} inherited=${inherited}]`,
    verdict: {
      effectiveVerdict: v.effectiveVerdict,
      ownResult: v.ownResult ?? null,
      ownPassedOnRetry: own,
      inheritedPassedOnRetry: inherited,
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
      id: CHECK.CANDIDATE_BUNDLE_VERIFIED,
      ok: true,
      expiresAt: ba.expiresAt ?? null,
      detail: `candidate bundle ${ba.artifactName} verified (run ${ba.runId}${expiry})`,
    };
  }
  const outcome = ba?.outcome || CFG.ABSENT;
  const because = ba?.because || CFG.UNKNOWN_BUNDLE;
  return {
    id: CHECK.CANDIDATE_BUNDLE_VERIFIED,
    ok: false,
    expiresAt: ba?.expiresAt ?? null,
    detail: `candidate bundle ${outcome}: ${because}`,
  };
}

function npmMetaForOrderingCheck(npmAvailability) {
  if (!npmAvailability ||
      npmAvailability.outcome === NPM_AVAILABILITY.OFFLINE_UNVERIFIED ||
      npmAvailability.outcome === NPM_AVAILABILITY.UNAVAILABLE) {
    return {
      available: false,
      because: npmAvailability?.because || CFG.UNKNOWN_NPM,
      outcome: npmAvailability?.outcome || CFG.ABSENT,
    };
  }
  if (npmAvailability.npmMeta !== undefined) {
    return {available: true, npmMeta: npmAvailability.npmMeta};
  }
  if (npmAvailability.versions !== undefined || npmAvailability.distTags !== undefined) {
    return {
      available: true,
      npmMeta: buildNpmMetaFromFields(
        npmAvailability.versions, npmAvailability.distTags, npmAvailability.observedName,
      ),
    };
  }
  return {
    available: false,
    because: CFG.UNKNOWN_NPM,
    outcome: npmAvailability.outcome || CFG.ABSENT,
  };
}

function buildVersionOrderingCheck(facts) {
  const npmCheck = npmMetaForOrderingCheck(facts.npmAvailability);
  if (!npmCheck.available) {
    return {
      id: CHECK.VERSION_ORDERING,
      ok: false,
      code: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      orderingScope: PRE_TAG_ORDERING_SCOPE,
      detail: `${ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN}: npm metadata ${npmCheck.outcome} ` +
        `(${npmCheck.because}); cannot verify npm version ordering (${PRE_TAG_ORDERING_SCOPE.note})`,
    };
  }
  const ordering = evaluateChannelOrdering({
    candidate: {version: facts.version, packageName: CANONICAL_PACKAGE_NAME},
    releaseTags: facts.releaseTags,
    npmMeta: npmCheck.npmMeta,
    dockerLatestInfo: null,
    githubLatestTag: null,
  });
  if (ordering.ok) {
    const gitHead = ordering.heads.gitHighestStable || CFG.NONE;
    const npmHead = ordering.heads.npmLatest || CFG.NONE;
    return {
      id: CHECK.VERSION_ORDERING,
      ok: true,
      orderingScope: PRE_TAG_ORDERING_SCOPE,
      detail: `${facts.version} ordered against Git tags (${gitHead}) and npm (${npmHead}) only; ` +
        PRE_TAG_ORDERING_SCOPE.deferredNote,
    };
  }
  return {
    id: CHECK.VERSION_ORDERING,
    ok: false,
    code: ordering.code,
    orderingScope: PRE_TAG_ORDERING_SCOPE,
    detail: `${ordering.code}: ${ordering.detail} (${PRE_TAG_ORDERING_SCOPE.note})`,
  };
}

function evaluateReleasePreflight(facts) {
  const artifactProofIsValid = facts.artifactProof?.outcome === PROOF_OUTCOME.PROVEN;
  const tagAbsent = facts.localTags.length === 0 && facts.remoteTagLines.length === 0;
  const npmAvailable = facts.npmAvailability?.outcome === NPM_AVAILABILITY.AVAILABLE;
  const checks = [
    {
      id: CHECK.CLEAN_TREE, ok: facts.statusLines.length === 0,
      detail: facts.statusLines.length === 0 ?
        'release content clean' :
        `${facts.statusLines.length} dirty path(s): ${facts.statusLines.join(', ')}`,
    },
    buildHeadHistoryCheck(facts),
    buildReleaseProofCheck(facts),
    buildVersionCheck(facts),
    {
      id: CHECK.TAG_ABSENT, ok: tagAbsent,
      detail: tagAbsent ?
        `${facts.tag} not yet tagged` :
        `${facts.tag} already exists (local ${facts.localTags.length}, ` +
          `remote ${facts.remoteTagLines.length})`,
    },
    {
      id: CHECK.NPM_VERSION_AVAILABLE, ok: npmAvailable,
      detail: npmAvailabilityDetail(facts.npmAvailability, facts.version),
    },
    {
      id: CHECK.ARTIFACT_PROOF, ok: artifactProofIsValid,
      detail: proofDetailFor(PROOF.RELEASE_ARTIFACT, facts.artifactProof, facts.headSha),
    },
    buildBundleAvailabilityCheck(facts),
    buildVersionOrderingCheck(facts),
  ];
  const allOk = checks.every((check) => check.ok);
  return {
    ok: allOk,
    version: facts.version,
    headSha: facts.headSha,
    orderingScope: PRE_TAG_ORDERING_SCOPE,
    checks,
    commands: allOk ? [
      `git tag -a ${facts.tag} -m "lagrange-server ${facts.version}" ${facts.headSha}`,
      `git push ${facts.remote} ${facts.tag}`,
    ] : [],
  };
}

function renderPreflight(result) {
  const lines = [
    `release preflight for ${result.version} at ${result.headSha}: ` +
      `${result.ok ? 'READY' : 'BLOCKED'}`,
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

function runReleasePreflight({
  json = false, log = (line) => process.stdout.write(`${line}${CFG.NL}`), ...gatherOptions
} = {}) {
  const result = evaluateReleasePreflight(gatherReleaseFacts(gatherOptions));
  log(json ? JSON.stringify(result, null, CFG.INDENT) : renderPreflight(result));
  return {exitCode: result.ok ? CFG.EXIT_OK : CFG.EXIT_BLOCKED, result};
}

function writeGitHubOutputs(outputPath, values) {
  if (!outputPath) return;
  const lines = Object.entries(values).map(([key, val]) => `${key}=${String(val)}`);
  fs.appendFileSync(outputPath, `${lines.join(CFG.NL)}${CFG.NL}`, CFG.ENCODING);
}

function buildPrepareBundleOptions(options, deps, repository, env) {
  const root = deps.root || REPO_ROOT;
  const stageDir = options.stageDir ? path.resolve(root, options.stageDir) : undefined;
  const bundleOpts = {
    root, stageDir, remote: options.remote,
    runId: options.runId || undefined,
    artifactName: options.artifactName || undefined,
    recordProofAfter: options.recordProof === true,
    artifactStore: deps.artifactStore || createLiveArtifactStore({repository, env}),
  };
  if (deps.proofAuthority) bundleOpts.proofAuthority = deps.proofAuthority;
  if (deps.steps) bundleOpts.steps = deps.steps;
  if (deps.candidate) bundleOpts.candidate = deps.candidate;
  return bundleOpts;
}

async function runPrepareCommand(options, deps = {}) {
  const root = deps.root || REPO_ROOT;
  const env = deps.env || process.env;
  const log = deps.log || ((line) => process.stdout.write(`${line}${CFG.NL}`));
  let binding;
  try {
    assertMutatingCommandEnvAllowed(COMMAND.PREPARE, env);
    binding = readCheckedOutPackageBinding(root, deps.repository, deps.packageName);
  } catch (error) {
    return logBlockedPayload(log, error, CLI_ERROR_CODE.INVALID_CLI_ARGUMENT);
  }
  if (options.live) {
    const live = await runLivePublishabilityChecks({
      packageName: binding.packageName, version: binding.packageVersion, allowExisting: false, env,
    });
    if (!live.ok) {
      log(JSON.stringify({ok: false, live}, null, CFG.INDENT));
      return {exitCode: CFG.EXIT_BLOCKED, result: {ok: false, live}};
    }
  }
  const result = await prepareCandidateBundle(
    buildPrepareBundleOptions(options, deps, binding.canonicalRepository, env),
  );
  writeGitHubOutputs(options.githubOutput, {
    reused: result.reused, artifact_name: result.artifactName,
    bundle_sha256: result.bundleSha256, version: result.version,
  });
  log(JSON.stringify({ok: true, ...result}, null, CFG.INDENT));
  return {exitCode: CFG.EXIT_OK, result};
}

function logBlockedPayload(log, error, fallbackCode) {
  const payload = {ok: false, code: error.code || fallbackCode, message: error.message};
  log(JSON.stringify(payload, null, CFG.INDENT));
  return {exitCode: CFG.EXIT_BLOCKED, result: payload};
}

async function runPublishCommand(options, {
  root = REPO_ROOT, adapters = null, repository = undefined, packageName = undefined,
  env = process.env,
  log = (line) => process.stdout.write(`${line}${CFG.NL}`),
} = {}) {
  let validated;
  try {
    validated = validatePublishCommandOptions(options, env);
  } catch (error) {
    return logBlockedPayload(log, error, CLI_ERROR_CODE.INVALID_CLI_ARGUMENT);
  }
  try {
    const binding = readCheckedOutPackageBinding(root, repository, packageName);
    const resolvedAdapters = adapters || createLivePublishAdapters({
      root, remote: validated.remote, repository: binding.canonicalRepository, env,
    });
    const result = await reconcileReleasePublication({
      authorizedVersion: validated.authorizeVersion,
      sha: validated.sha,
      bundleDir: path.resolve(root, validated.bundleDir),
      remote: validated.remote,
      root,
      env,
      packageName: binding.packageName,
      repository: binding.canonicalRepository,
      dockerRepo: CFG.DEFAULT_REPO,
      adapters: resolvedAdapters,
    });
    log(JSON.stringify(result, null, CFG.INDENT));
    return {exitCode: CFG.EXIT_OK, result};
  } catch (error) {
    return logBlockedPayload(log, error, RECONCILE_OUTCOME.PUBLISH_FAILED);
  }
}

async function runCli(argv, deps = {}) {
  const log = deps.log || ((line) => process.stdout.write(`${line}${CFG.NL}`));
  const errLog = deps.errLog || ((line) => process.stderr.write(`${line}${CFG.NL}`));
  const env = deps.env || process.env;
  let parsed;
  try {
    parsed = parseCommand(argv, env);
    if (!parsed.help) {
      if (parsed.command === COMMAND.STATUS) assertPreflightStatusEnvAllowed(env);
      else assertMutatingCommandEnvAllowed(parsed.command, env);
    }
  } catch (error) {
    const payload = {
      ok: false,
      code: error.code || CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      message: error.message,
      ...(error.usage ? {usage: error.usage} : {}),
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

const isMainModule = process.argv[1] &&
  import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href;

if (isMainModule) {
  main(process.argv.slice(CFG.ARGV_OFFSET)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${error.message}${CFG.NL}`);
    process.exitCode = CFG.EXIT_BLOCKED;
  });
}

export {
  BUNDLE_AVAILABILITY, CHECK, CLI_ERROR_CODE, COMMAND, NPM_AVAILABILITY,
  PRE_TAG_ORDERING_SCOPE, ReleaseCliError,
  createLiveArtifactStore, createLiveDockerAdapter, createLiveGitHubAdapter,
  createLiveNpmAdapter, createLivePublishAdapters, createLiveReceiptStore,
  createLiveReleaseTagsAdapter, defaultNpmVersionChecker, evaluateReleasePreflight,
  gatherReleaseFacts, main, parseArguments, parseCommand, queryNpmPublishedMetadata,
  renderPreflight, runCli, runLivePublishabilityChecks, runPrepareCommand, runPublishCommand,
  runReleasePreflight,
};
