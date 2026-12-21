/**
 * Unified release CLI (`status` [default], `prepare`, `publish`).
 *
 *   node scripts/release-preflight.js [status] [--live] [--json] [--remote <name>] [--offline]
 *   node scripts/release-preflight.js prepare [--stage-dir <dir>] [--run-id <id>] [--live] [--record-proof] [--github-output <file>] [--json]
 *   node scripts/release-preflight.js publish --authorize-version <v> [--bundle-dir <dir>] [--remote <name>] [--json]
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
import {evaluateChannelOrdering} from './release/channel-ordering.js';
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
  NPM_VERSIONS: 'versions', NPM_DIST_TAGS: 'dist-tags', NPM_JSON: '--json',
  NPM_REG_FLAG: '--registry', NPM_REG: 'https://registry.npmjs.org/', NPM_TIMEOUT: 30000,
  NPM_OFFLINE_REASON: 'offline mode requested; npm registry not queried',
  NPM_VIEW_FAIL: 'npm view failed', NPM_PROBE: 'npm version availability check',
  DEFAULT_PKG: 'lagrange-server', DEFAULT_REPO: 'psvensson/lagrange',
  DEFAULT_STAGE: 'dist/release-candidate',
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
  REPO_URL: /github\.com[/:]([^/]+\/[^/.]+)/u,
  REMOTE_TAG_LINE: /^[0-9a-f]{40}\s+refs\/tags\/(.+)$/u,
});

const COMMAND = Object.freeze({STATUS: 'status', PREPARE: 'prepare', PUBLISH: 'publish'});
const ARG = Object.freeze({
  JSON: '--json', REMOTE: '--remote', OFFLINE: '--offline', LIVE: '--live',
  STAGE_DIR: '--stage-dir', BUNDLE_DIR: '--bundle-dir', RUN_ID: '--run-id',
  ARTIFACT_NAME: '--artifact-name', RECORD_PROOF: '--record-proof',
  AUTHORIZE_VERSION: '--authorize-version', SHA: '--sha', GITHUB_OUTPUT: '--github-output',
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
const BOOLEAN_FLAGS = Object.freeze({
  [ARG.JSON]: 'json', [ARG.OFFLINE]: 'offline',
  [ARG.LIVE]: 'live', [ARG.RECORD_PROOF]: 'recordProof',
});
const VALUED_FLAGS = Object.freeze({
  [ARG.REMOTE]: 'remote', [ARG.STAGE_DIR]: 'stageDir', [ARG.BUNDLE_DIR]: 'bundleDir',
  [ARG.RUN_ID]: 'runId', [ARG.ARTIFACT_NAME]: 'artifactName',
  [ARG.AUTHORIZE_VERSION]: 'authorizeVersion', [ARG.SHA]: 'sha',
  [ARG.GITHUB_OUTPUT]: 'githubOutput',
});

function parseArguments(argv) {
  const options = {json: false, remote: CFG.REMOTE, offline: false};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === ARG.JSON) options.json = true;
    else if (argv[index] === ARG.OFFLINE) options.offline = true;
    else if (argv[index] === ARG.REMOTE) {
      options.remote = argv[index + 1] || CFG.REMOTE;
      index += 1;
    }
  }
  return options;
}

function parseCommand(argv) {
  const first = argv[0];
  const isKnown = Object.values(COMMAND).includes(first);
  const command = isKnown ? first : COMMAND.STATUS;
  const tokens = isKnown ? argv.slice(1) : argv;
  const options = {
    json: false, remote: CFG.REMOTE, offline: false, live: false, recordProof: false,
    stageDir: null, bundleDir: null, runId: null, artifactName: null,
    authorizeVersion: null, sha: null, githubOutput: null,
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (Object.hasOwn(BOOLEAN_FLAGS, token)) options[BOOLEAN_FLAGS[token]] = true;
    else if (Object.hasOwn(VALUED_FLAGS, token)) {
      options[VALUED_FLAGS[token]] = tokens[index + 1] || null;
      index += 1;
    }
  }
  options.remote = options.remote || CFG.REMOTE;
  return {command, options};
}

function readChartVersion(chartText, pattern) {
  const match = pattern.exec(chartText);
  return match ? match[1] : CFG.EMPTY;
}

function resolveRepository(packageJson) {
  const url = String(packageJson?.repository?.url || packageJson?.repository || CFG.EMPTY);
  const match = PATTERNS.REPO_URL.exec(url);
  return match ? match[1] : CFG.EMPTY;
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

function parseNpmVersionsJson(stdout) {
  const parsed = JSON.parse(stdout);
  if (Array.isArray(parsed)) return parsed.map(String);
  return parsed ? [String(parsed)] : [];
}

function runNpmViewField(packageName, field) {
  return execFileSync(
    NPM_COMMAND,
    [CFG.NPM_VIEW, packageName, field, CFG.NPM_JSON, CFG.NPM_REG_FLAG, CFG.NPM_REG],
    {encoding: CFG.ENCODING, timeout: CFG.NPM_TIMEOUT, stdio: [...NPM_VIEW_STDIO]},
  );
}

function queryNpmPublishedMetadata(packageName) {
  const versions = parseNpmVersionsJson(runNpmViewField(packageName, CFG.NPM_VERSIONS));
  const distTags = JSON.parse(runNpmViewField(packageName, CFG.NPM_DIST_TAGS));
  return {versions, distTags};
}

function buildNpmMetaFromFields(versions, distTags) {
  const versionsMap = Array.isArray(versions) ?
    Object.fromEntries(versions.map((ver) => [String(ver), {}])) : versions;
  return {versions: versionsMap, [CFG.NPM_DIST_TAGS]: distTags};
}

function defaultNpmVersionChecker({
  packageName, version, offline = false, queryNpm = queryNpmPublishedMetadata,
}) {
  if (offline) {
    return {
      outcome: NPM_AVAILABILITY.OFFLINE_UNVERIFIED, packageName, version,
      because: CFG.NPM_OFFLINE_REASON,
    };
  }
  refuseUnderProbe(CFG.NPM_PROBE);
  try {
    const {versions, distTags} = queryNpm(packageName);
    const npmMeta = buildNpmMetaFromFields(versions, distTags);
    return Array.isArray(versions) && versions.includes(version) ?
      {
        outcome: NPM_AVAILABILITY.ALREADY_PUBLISHED, packageName, version,
        versions, distTags, npmMeta,
      } :
      {
        outcome: NPM_AVAILABILITY.AVAILABLE, packageName, version,
        existingCount: Array.isArray(versions) ? versions.length : 0,
        versions, distTags, npmMeta,
      };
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
  const packageName = String(packageJson.name || CFG.DEFAULT_PKG);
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
  const pkg = availability?.packageName || CFG.DEFAULT_PKG;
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
  return {
    id: CHECK.VERSIONS_AGREE,
    ok: disagreements.length === 0 && facts.changelog.present,
    detail: [
      disagreements.length === 0 ?
        `all version literals read ${facts.version}` :
        `disagree with ${facts.version}: ${disagreements.join(', ')}`,
      facts.changelog.present ?
        `changelog section [${facts.version}] present` : facts.changelog.problem,
    ].join('; '),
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
  if (!npmAvailability) return null;
  if (npmAvailability.npmMeta !== undefined) return npmAvailability.npmMeta;
  if (npmAvailability.versions !== undefined || npmAvailability.distTags !== undefined) {
    return buildNpmMetaFromFields(npmAvailability.versions, npmAvailability.distTags);
  }
  return npmAvailability.outcome === NPM_AVAILABILITY.AVAILABLE ? undefined : null;
}

function buildVersionOrderingCheck(facts) {
  const npmMeta = npmMetaForOrderingCheck(facts.npmAvailability);
  const ordering = evaluateChannelOrdering({
    candidate: {version: facts.version},
    releaseTags: facts.releaseTags,
    npmMeta,
    dockerLatestInfo: null,
    githubLatestTag: null,
  });
  if (ordering.ok) {
    const gitHead = ordering.heads.gitHighestStable || CFG.NONE;
    const npmHead = ordering.heads.npmLatest || CFG.NONE;
    return {
      id: CHECK.VERSION_ORDERING,
      ok: true,
      detail: `${facts.version} ordered against git (${gitHead}) and npm (${npmHead})`,
    };
  }
  return {
    id: CHECK.VERSION_ORDERING,
    ok: false,
    detail: `${ordering.code}: ${ordering.detail}`,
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
    ok: allOk, version: facts.version, headSha: facts.headSha, checks,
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

function buildPrepareBundleOptions(options, deps) {
  const root = deps.root || REPO_ROOT;
  const stageDir = options.stageDir ? path.resolve(root, options.stageDir) : undefined;
  const bundleOpts = {
    root, stageDir, remote: options.remote,
    runId: options.runId || undefined,
    artifactName: options.artifactName || undefined,
    recordProofAfter: options.recordProof === true,
    artifactStore: deps.artifactStore || createLiveArtifactStore(),
  };
  if (deps.proofAuthority) bundleOpts.proofAuthority = deps.proofAuthority;
  if (deps.steps) bundleOpts.steps = deps.steps;
  if (deps.candidate) bundleOpts.candidate = deps.candidate;
  return bundleOpts;
}

async function runPrepareCommand(options, deps = {}) {
  const root = deps.root || REPO_ROOT;
  const log = deps.log || ((line) => process.stdout.write(`${line}${CFG.NL}`));
  const pkg = readJson(root, CFG.PKG_JSON);
  if (options.live) {
    const live = await runLivePublishabilityChecks({
      packageName: pkg.name || CFG.DEFAULT_PKG, version: pkg.version, allowExisting: false,
    });
    if (!live.ok) {
      log(JSON.stringify({ok: false, live}, null, CFG.INDENT));
      return {exitCode: CFG.EXIT_BLOCKED, result: {ok: false, live}};
    }
  }
  const result = await prepareCandidateBundle(buildPrepareBundleOptions(options, deps));
  writeGitHubOutputs(options.githubOutput, {
    reused: result.reused, artifact_name: result.artifactName,
    bundle_sha256: result.bundleSha256, version: result.version,
  });
  log(JSON.stringify({ok: true, ...result}, null, CFG.INDENT));
  return {exitCode: CFG.EXIT_OK, result};
}

async function runPublishCommand(options, {
  root = REPO_ROOT, adapters = null, log = (line) => process.stdout.write(`${line}${CFG.NL}`),
} = {}) {
  const pkg = readJson(root, CFG.PKG_JSON);
  const repository = resolveRepository(pkg) || CFG.DEFAULT_REPO;
  const sha = options.sha || gitViaChild(root)([CFG.GIT_REV_PARSE, CFG.GIT_HEAD]);
  const bundleDir = path.resolve(root, options.bundleDir || CFG.DEFAULT_STAGE);
  try {
    const result = await reconcileReleasePublication({
      authorizedVersion: options.authorizeVersion, sha, bundleDir, remote: options.remote,
      root, packageName: pkg.name || CFG.DEFAULT_PKG, repository,
      dockerRepo: CFG.DEFAULT_REPO,
      adapters: adapters || createLivePublishAdapters({
        root, remote: options.remote, repository,
      }),
    });
    log(JSON.stringify(result, null, CFG.INDENT));
    return {exitCode: CFG.EXIT_OK, result};
  } catch (error) {
    const payload = {
      ok: false, code: error.code || RECONCILE_OUTCOME.PUBLISH_FAILED, message: error.message,
    };
    log(JSON.stringify(payload, null, CFG.INDENT));
    return {exitCode: CFG.EXIT_BLOCKED, result: payload};
  }
}

async function main(argv) {
  const {command, options} = parseCommand(argv);
  if (command === COMMAND.PREPARE) return (await runPrepareCommand(options)).exitCode;
  if (command === COMMAND.PUBLISH) return (await runPublishCommand(options)).exitCode;
  return runReleasePreflight(options).exitCode;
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
  BUNDLE_AVAILABILITY, CHECK, COMMAND, NPM_AVAILABILITY,
  createLiveArtifactStore, createLiveDockerAdapter, createLiveGitHubAdapter,
  createLiveNpmAdapter, createLivePublishAdapters, createLiveReceiptStore,
  createLiveReleaseTagsAdapter, defaultNpmVersionChecker, evaluateReleasePreflight,
  gatherReleaseFacts, parseArguments, parseCommand, renderPreflight,
  runLivePublishabilityChecks, runPrepareCommand, runPublishCommand, runReleasePreflight,
};
