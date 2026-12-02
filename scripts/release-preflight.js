/**
 * Pre-tag release preflight (`npm run release:preflight`).
 *
 *   node scripts/release-preflight.js [--json] [--remote <name>] [--offline]
 *
 * The whole release exit, as six facts about the current checkout, none of
 * which this script changes:
 *   1. the release content is clean (porcelain status outside solve/);
 *   2. HEAD is on <remote>/main history after a fetch (the remote may have
 *      moved past it: the proof is over a tree, not a branch position);
 *   3. the durable release-full-v1 proof authority says this SHA is proven -
 *      by its own receipt, or by the receipt of a commit with the same
 *      release content identity (scripts/release-proof-identity.js);
 *   4. every version literal (package.json, package-lock.json top-level and
 *      root package, CLI, entrypoint, Helm chart version and appVersion)
 *      agrees and the changelog carries a non-empty section for that version;
 *   5. no local or remote tag exists for the version yet;
 *   6. the target version is not yet published on the public npm registry
 *      (unless `--offline` is passed, which fails closed without querying npm).
 * It prints the two commands that perform the release (an annotated tag and
 * its push, which starts the release.yml workflow: the only artifact
 * publisher) and never runs them. Everything after the tag consumes the same
 * immutable proof receipt; the application proof is not re-run.
 */

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {CLI_VERSION} from '../src/cli/cli-constants.js';
import {refuseUnderProbe} from '../src/test-helpers/probe-guard.js';
import {execGit} from './checks/git-invocation.js';
import {ENTRYPOINT_VERSION} from '../src/constants/entrypoint.js';
import {
  OVERVIEW_MODE,
  extractChangelogSection,
  renderReleaseNotes,
} from './release-notes.js';
import {OUTCOME as PROOF_OUTCOME, PROOF, resolveProof} from './proof-authority.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEXT_ENCODING = 'utf8';
const ARGV_OFFSET = 2;
const EXIT_OK = 0;
const EXIT_BLOCKED = 1;
const DEFAULT_REMOTE = 'origin';
const MAIN_BRANCH = 'main';
const TAG_PREFIX = 'v';
const PACKAGE_JSON = 'package.json';
const PACKAGE_LOCK = 'package-lock.json';
const CHANGELOG = 'CHANGELOG.md';
const CHART_YAML = 'charts/lagrange-node/Chart.yaml';
const SOLVE_EXCLUSION = ':!solve';
const LINE_SEPARATOR = '\n';
const ABSENT_LABEL = 'absent';
const UNKNOWN_PROOF_STATE = 'unknown proof state';
const GIT_FETCH_ARGS = Object.freeze(['fetch', '--quiet']);
const GIT_REV_PARSE = 'rev-parse';
const GIT_MERGE_BASE = 'merge-base';
const GIT_HEAD_REF = 'HEAD';
const GIT_STATUS_ARGS = Object.freeze([
  'status', '--porcelain', '--', '.', SOLVE_EXCLUSION,
]);
const GIT_TAG_LIST_ARGS = Object.freeze(['tag', '--list']);
const GIT_LS_REMOTE_TAGS_ARGS = Object.freeze(['ls-remote', '--tags']);
const READY_HINT =
  'release with (the tag workflow consumes this proof and publishes the rest):';
const BLOCKED_HINT = 'fix the failing checks; nothing was tagged';
const CHART_VERSION_PATTERN = /^version:\s*"?([^"\s]+)"?\s*$/mu;
const CHART_APP_VERSION_PATTERN = /^appVersion:\s*"?([^"\s]+)"?\s*$/mu;
const REPOSITORY_URL_PATTERN = /github\.com[/:]([^/]+\/[^/.]+)/u;
const VERSION_ABSENT = '';
const JSON_INDENT = 2;
const OK_MARK = 'ok  ';
const FAIL_MARK = 'FAIL';
const PLATFORM_WIN32 = 'win32';
const NPM_BIN = Object.freeze({WIN32: 'npm.cmd', POSIX: 'npm'});
const NPM_COMMAND = process.platform === PLATFORM_WIN32 ? NPM_BIN.WIN32 : NPM_BIN.POSIX;
const NPM_VIEW_SUBCOMMAND = 'view';
const NPM_VIEW_FIELD = 'versions';
const NPM_VIEW_JSON_FLAG = '--json';
const NPM_REGISTRY_FLAG = '--registry';
const NPM_PUBLIC_REGISTRY = 'https://registry.npmjs.org/';
const NPM_VIEW_STDIO = Object.freeze(['ignore', 'pipe', 'pipe']);
const NPM_OFFLINE_REASON = 'offline mode requested; npm registry not queried';
const NPM_VIEW_FAILED_MSG = 'npm view failed';
const NPM_VIEW_TIMEOUT_MS = 30000;
const NPM_PROBE_SUBJECT = 'npm version availability check';
const DEFAULT_PACKAGE_NAME = 'lagrange-server';
const UNKNOWN_NPM_STATE = 'npm availability not checked';

const ARG = Object.freeze({
  JSON: '--json',
  REMOTE: '--remote',
  OFFLINE: '--offline',
});

const NPM_AVAILABILITY = Object.freeze({
  AVAILABLE: 'available',
  ALREADY_PUBLISHED: 'already_published',
  UNAVAILABLE: 'unavailable',
  OFFLINE_UNVERIFIED: 'offline_unverified',
});

const CHECK = Object.freeze({
  CLEAN_TREE: 'clean_release_content',
  HEAD_ON_REMOTE_MAIN: 'head_on_remote_main',
  RELEASE_PROOF: 'durable_release_proof_for_exact_sha',
  VERSIONS_AGREE: 'versions_and_changelog_agree',
  TAG_ABSENT: 'tag_absent',
  NPM_VERSION_AVAILABLE: 'npm_version_available',
});

function parseArguments(argv) {
  const options = {json: false, remote: DEFAULT_REMOTE, offline: false};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === ARG.JSON) {
      options.json = true;
    } else if (argv[index] === ARG.OFFLINE) {
      options.offline = true;
    } else if (argv[index] === ARG.REMOTE) {
      options.remote = argv[index + 1] || DEFAULT_REMOTE;
      index += 1;
    }
  }
  return options;
}

function readChartVersion(chartText, pattern) {
  const match = pattern.exec(chartText);
  return match ? match[1] : VERSION_ABSENT;
}

function resolveRepository(packageJson) {
  const url = String(packageJson?.repository?.url || packageJson?.repository ||
    VERSION_ABSENT);
  const match = REPOSITORY_URL_PATTERN.exec(url);
  return match ? match[1] : VERSION_ABSENT;
}

function readJson(root, relativePath) {
  return JSON.parse(
    fs.readFileSync(path.join(root, relativePath), TEXT_ENCODING),
  );
}

function readText(root, relativePath) {
  return fs.readFileSync(path.join(root, relativePath), TEXT_ENCODING);
}

function gitViaChild(root) {
  return (args) => execGit(args, {cwd: root})
    .toString(TEXT_ENCODING).trim();
}

function defaultProofResolver({proofId, sha, remote, root}) {
  return resolveProof({proofId, sha, remote, cwd: root});
}

function parseNpmVersionsJson(stdout) {
  const parsed = JSON.parse(stdout);
  if (Array.isArray(parsed)) return parsed.map(String);
  return parsed ? [String(parsed)] : [];
}

function queryNpmPublishedVersions(packageName) {
  const stdout = execFileSync(
    NPM_COMMAND,
    [
      NPM_VIEW_SUBCOMMAND, packageName, NPM_VIEW_FIELD,
      NPM_VIEW_JSON_FLAG, NPM_REGISTRY_FLAG, NPM_PUBLIC_REGISTRY,
    ],
    {encoding: TEXT_ENCODING, timeout: NPM_VIEW_TIMEOUT_MS, stdio: [...NPM_VIEW_STDIO]},
  );
  return parseNpmVersionsJson(stdout);
}

function defaultNpmVersionChecker({packageName, version, offline = false}) {
  if (offline) {
    return {
      outcome: NPM_AVAILABILITY.OFFLINE_UNVERIFIED,
      packageName,
      version,
      because: NPM_OFFLINE_REASON,
    };
  }
  refuseUnderProbe(NPM_PROBE_SUBJECT);
  try {
    const versions = queryNpmPublishedVersions(packageName);
    const alreadyPublished = versions.includes(version);
    return alreadyPublished ?
      {outcome: NPM_AVAILABILITY.ALREADY_PUBLISHED, packageName, version} :
      {outcome: NPM_AVAILABILITY.AVAILABLE, packageName, version, existingCount: versions.length};
  } catch (error) {
    const detail = String(error?.stderr || error?.message || NPM_VIEW_FAILED_MSG).trim();
    return {outcome: NPM_AVAILABILITY.UNAVAILABLE, packageName, version, because: detail};
  }
}

const OVERVIEW_TEMPLATE = 'docs/dockerhub-overview.md';

function changelogSectionState(changelogText, version, root = null) {
  try {
    extractChangelogSection(changelogText, version);
    const overviewPath = root ? path.join(root, OVERVIEW_TEMPLATE) : null;
    if (overviewPath && fs.existsSync(overviewPath)) {
      const template = fs.readFileSync(overviewPath, TEXT_ENCODING);
      renderReleaseNotes(changelogText, version, {mode: OVERVIEW_MODE, template});
    }
    return {present: true, problem: VERSION_ABSENT};
  } catch (error) {
    return {present: false, problem: error.message};
  }
}

/**
 * Gather the facts the checks read. Injectable git/proof resolver for the
 * witness. The proof resolver is the only owner consulted for proof state;
 * workflow history is deliberately not another authority.
 * @param {Object} options
 * @return {Object}
 */
function readReleaseManifests(root, sourceVersions) {
  const packageJson = readJson(root, PACKAGE_JSON);
  const packageLock = readJson(root, PACKAGE_LOCK);
  const chartText = readText(root, CHART_YAML);
  const packageName = String(packageJson.name || DEFAULT_PACKAGE_NAME);
  const version = String(packageJson.version || VERSION_ABSENT);
  const rootLockVersion = packageLock.packages && packageLock.packages[''] ?
    packageLock.packages[''].version :
    VERSION_ABSENT;
  return {
    packageName,
    version,
    tag: `${TAG_PREFIX}${version}`,
    repository: resolveRepository(packageJson),
    versionSources: {
      packageJson: version,
      packageLock: String(packageLock.version || VERSION_ABSENT),
      packageLockRoot: String(rootLockVersion || VERSION_ABSENT),
      cli: sourceVersions.cli,
      entrypoint: sourceVersions.entrypoint,
      chart: readChartVersion(chartText, CHART_VERSION_PATTERN),
      chartApp: readChartVersion(chartText, CHART_APP_VERSION_PATTERN),
    },
    changelog: changelogSectionState(readText(root, CHANGELOG), version, root),
  };
}

function gatherReleaseFacts({
  root = REPO_ROOT,
  remote = DEFAULT_REMOTE,
  offline = false,
  git = gitViaChild(root),
  proofResolver = defaultProofResolver,
  npmVersionChecker = defaultNpmVersionChecker,
  sourceVersions = {cli: CLI_VERSION, entrypoint: ENTRYPOINT_VERSION},
} = {}) {
  const manifests = readReleaseManifests(root, sourceVersions);
  git([...GIT_FETCH_ARGS, remote]);
  const headSha = git([GIT_REV_PARSE, GIT_HEAD_REF]);
  const remoteMainSha = git([GIT_REV_PARSE, `${remote}/${MAIN_BRANCH}`]);
  return {
    ...manifests,
    remote,
    headSha,
    remoteMainSha,
    // The proof is over a tree, not a branch position: the SHA that gets
    // tagged must be proven (below) and published - on the remote main
    // history - but the remote may already have moved past it, so landings
    // can publish behind a running proof without invalidating it.
    headMergeBaseWithRemoteMain: git([GIT_MERGE_BASE, headSha, remoteMainSha]),
    statusLines: git([...GIT_STATUS_ARGS])
      .split(LINE_SEPARATOR).map((line) => line.trim()).filter(Boolean),
    releaseProof: proofResolver({
      proofId: PROOF.RELEASE_FULL,
      sha: headSha,
      remote,
      root,
    }),
    localTags: git([...GIT_TAG_LIST_ARGS, manifests.tag])
      .split(LINE_SEPARATOR).filter(Boolean),
    remoteTagLines: git([...GIT_LS_REMOTE_TAGS_ARGS, remote, `refs/tags/${manifests.tag}`])
      .split(LINE_SEPARATOR).filter(Boolean),
    npmAvailability: npmVersionChecker({
      packageName: manifests.packageName,
      version: manifests.version,
      offline,
    }),
  };
}

function versionDisagreements(facts) {
  return Object.entries(facts.versionSources)
    .filter(([, value]) => value !== facts.version)
    .map(([source, value]) => `${source}=${value || ABSENT_LABEL}`);
}

function proofDetail(proof, headSha) {
  if (proof?.outcome === PROOF_OUTCOME.PROVEN) {
    return `${PROOF.RELEASE_FULL} receipt ${proof.objectSha} proves ${headSha}`;
  }
  if (proof?.outcome === PROOF_OUTCOME.UNPROVEN) {
    return `no ${PROOF.RELEASE_FULL} receipt exists for ${headSha}`;
  }
  return `${PROOF.RELEASE_FULL} authority unavailable: ` +
    `${proof?.because || UNKNOWN_PROOF_STATE}`;
}

function npmAvailabilityDetail(availability, version) {
  const outcome = availability ? availability.outcome : '';
  const pkg = availability && availability.packageName ?
    availability.packageName :
    DEFAULT_PACKAGE_NAME;
  if (outcome === NPM_AVAILABILITY.AVAILABLE) {
    return `${pkg}@${version} is not yet published on npm`;
  }
  if (outcome === NPM_AVAILABILITY.ALREADY_PUBLISHED) {
    return `${pkg}@${version} is already published on npm`;
  }
  if (outcome === NPM_AVAILABILITY.OFFLINE_UNVERIFIED) {
    return `${pkg}@${version} unverified: ${availability.because}`;
  }
  const because = availability && availability.because ? availability.because : UNKNOWN_NPM_STATE;
  return `npm availability unavailable: ${because}`;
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
        `changelog section [${facts.version}] present` :
        facts.changelog.problem,
    ].join('; '),
  };
}

function buildHeadHistoryCheck(facts) {
  let detail;
  if (facts.headSha === facts.remoteMainSha) {
    detail = `HEAD ${facts.headSha} is ${facts.remote}/${MAIN_BRANCH}`;
  } else if (facts.headMergeBaseWithRemoteMain === facts.headSha) {
    detail = `HEAD ${facts.headSha} is on ${facts.remote}/${MAIN_BRANCH} ` +
      `history (remote head ${facts.remoteMainSha} has moved past it)`;
  } else {
    detail = `HEAD ${facts.headSha} is not on ${facts.remote}/${MAIN_BRANCH} ` +
      `history (remote head ${facts.remoteMainSha})`;
  }
  return {
    id: CHECK.HEAD_ON_REMOTE_MAIN,
    ok: facts.headMergeBaseWithRemoteMain === facts.headSha,
    detail,
  };
}

/**
 * The six checks over gathered facts. Pure.
 * @param {Object} facts
 * @return {{ok: boolean, version: string, headSha: string, checks: Object[],
 *   commands: string[]}}
 */
function evaluateReleasePreflight(facts) {
  const proofIsValid = facts.releaseProof?.outcome === PROOF_OUTCOME.PROVEN;
  const tagAbsent = facts.localTags.length === 0 && facts.remoteTagLines.length === 0;
  const npmAvailable = facts.npmAvailability?.outcome === NPM_AVAILABILITY.AVAILABLE;
  const checks = [
    {
      id: CHECK.CLEAN_TREE,
      ok: facts.statusLines.length === 0,
      detail: facts.statusLines.length === 0 ?
        'release content clean' :
        `${facts.statusLines.length} dirty path(s): ${facts.statusLines.join(', ')}`,
    },
    buildHeadHistoryCheck(facts),
    {
      id: CHECK.RELEASE_PROOF,
      ok: proofIsValid,
      detail: proofDetail(facts.releaseProof, facts.headSha),
    },
    buildVersionCheck(facts),
    {
      id: CHECK.TAG_ABSENT,
      ok: tagAbsent,
      detail: tagAbsent ?
        `${facts.tag} not yet tagged` :
        `${facts.tag} already exists (local ${facts.localTags.length}, ` +
        `remote ${facts.remoteTagLines.length})`,
    },
    {
      id: CHECK.NPM_VERSION_AVAILABLE,
      ok: npmAvailable,
      detail: npmAvailabilityDetail(facts.npmAvailability, facts.version),
    },
  ];
  const allOk = checks.every((check) => check.ok);
  return {
    ok: allOk,
    version: facts.version,
    headSha: facts.headSha,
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
    ...result.checks.map((check) =>
      `  ${check.ok ? OK_MARK : FAIL_MARK} ${check.id}: ${check.detail}`),
  ];
  if (result.ok) {
    lines.push(READY_HINT, ...result.commands.map((command) => `  ${command}`));
  } else {
    lines.push(BLOCKED_HINT);
  }
  return lines.join(LINE_SEPARATOR);
}

function runReleasePreflight({
  json = false,
  log = (line) => process.stdout.write(`${line}${LINE_SEPARATOR}`),
  ...gatherOptions
} = {}) {
  const result = evaluateReleasePreflight(gatherReleaseFacts(gatherOptions));
  log(json ? JSON.stringify(result, null, JSON_INDENT) : renderPreflight(result));
  return {exitCode: result.ok ? EXIT_OK : EXIT_BLOCKED, result};
}

const isMainModule = process.argv[1] &&
  import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href;

if (isMainModule) {
  process.exitCode =
    runReleasePreflight(parseArguments(process.argv.slice(ARGV_OFFSET)))
      .exitCode;
}

export {
  CHECK,
  NPM_AVAILABILITY,
  defaultNpmVersionChecker,
  evaluateReleasePreflight,
  gatherReleaseFacts,
  parseArguments,
  renderPreflight,
  runReleasePreflight,
};
