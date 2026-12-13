/**
 * Unified release CLI (`status` [default], `prepare`, `publish`).
 *
 *   node scripts/release-preflight.js [status] [--live] [--json] [--remote <name>] [--offline]
 *   node scripts/release-preflight.js prepare [--stage-dir <dir>] [--run-id <id>] [--live] [--record-proof] [--github-output <file>] [--json]
 *   node scripts/release-preflight.js publish --authorize-version <v> [--bundle-dir <dir>] [--remote <name>] [--json]
 */

import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {CLI_VERSION} from '../src/cli/cli-constants.js';
import {ENTRYPOINT_VERSION} from '../src/constants/entrypoint.js';
import {refuseUnderProbe} from '../src/test-helpers/probe-guard.js';
import {execGit} from './checks/git-invocation.js';
import {OUTCOME as PROOF_OUTCOME, PROOF, resolveProof} from './proof-authority.js';
import {OVERVIEW_MODE, extractChangelogSection, renderReleaseNotes} from './release-notes.js';
import {prepareCandidateBundle, verifyAndLoadCandidateBundle} from './release/candidate-bundle.js';
import {
  RECONCILE_OUTCOME, ReconcileError, reconcileReleasePublication,
} from './release/channel-reconciler.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CFG = Object.freeze({
  ENCODING: 'utf8', ARGV_OFFSET: 2, EXIT_OK: 0, EXIT_BLOCKED: 1, INDENT: 2,
  REMOTE: 'origin', MAIN: 'main', TAG_PREFIX: 'v', PKG_JSON: 'package.json',
  PKG_LOCK: 'package-lock.json', CHANGELOG: 'CHANGELOG.md',
  CHART: 'charts/lagrange-node/Chart.yaml', OVERVIEW: 'docs/dockerhub-overview.md',
  SOLVE_EXCL: ':!solve', NL: '\n', ABSENT: 'absent', EMPTY: '',
  UNKNOWN_PROOF: 'unknown proof state', UNKNOWN_NPM: 'npm availability not checked',
  OK_MARK: 'ok  ', FAIL_MARK: 'FAIL', READY_HINT:
    'release with (the tag workflow consumes this proof and publishes the rest):',
  BLOCKED_HINT: 'fix the failing checks; nothing was tagged',
  WIN32: 'win32', NPM_WIN: 'npm.cmd', NPM_POSIX: 'npm', NPM_VIEW: 'view',
  NPM_VERSIONS: 'versions', NPM_JSON: '--json', NPM_REG_FLAG: '--registry',
  NPM_REG: 'https://registry.npmjs.org/', NPM_TIMEOUT: 30000,
  NPM_OFFLINE_REASON: 'offline mode requested; npm registry not queried',
  NPM_VIEW_FAIL: 'npm view failed', NPM_PROBE: 'npm version availability check',
  DEFAULT_PKG: 'lagrange-server', DEFAULT_REPO: 'psvensson/lagrange',
  DOCKER_HOST: 'docker.io', GIT_REV_PARSE: 'rev-parse', GIT_MERGE_BASE: 'merge-base',
  GIT_HEAD: 'HEAD',
});
const NPM_COMMAND = process.platform === CFG.WIN32 ? CFG.NPM_WIN : CFG.NPM_POSIX;
const GIT_FETCH_ARGS = Object.freeze(['fetch', '--quiet']);
const GIT_STATUS_ARGS = Object.freeze(['status', '--porcelain', '--', '.', CFG.SOLVE_EXCL]);
const GIT_TAG_LIST_ARGS = Object.freeze(['tag', '--list']);
const GIT_LS_REMOTE_TAGS_ARGS = Object.freeze(['ls-remote', '--tags']);
const NPM_VIEW_STDIO = Object.freeze(['ignore', 'pipe', 'pipe']);
const PATTERNS = Object.freeze({
  CHART_VER: /^version:\s*"?([^"\s]+)"?\s*$/mu,
  CHART_APP: /^appVersion:\s*"?([^"\s]+)"?\s*$/mu,
  REPO_URL: /github\.com[/:]([^/]+\/[^/.]+)/u,
  FULL_SHA: /^[0-9a-f]{40}$/u,
  GH_NOT_FOUND: /release not found|404|Not Found/iu,
});

const LIVE = Object.freeze({
  DOCKER_AUTH: 'https://auth.docker.io/token',
  DOCKER_REG: 'https://registry-1.docker.io/v2',
  DOCKERHUB_API: 'https://hub.docker.com/v2',
  OIDC_AUDIENCE: 'npm:registry.npmjs.org',
  WORKFLOW_MARKER: '/.github/workflows/release.yml@',
  GITHUB_HOSTED: 'github-hosted', DOCKER_BIN: 'docker', GH_BIN: 'gh',
  MAX_BUF: 16 * 1024 * 1024, HTTP_404: 404, RELEASES_DIR: 'data/releases',
  RECEIPT_ASSET: 'release-receipt.json', SHA256: 'sha256', HEX: 'hex', BASE64: 'base64',
  BASE64URL: 'base64url', SHA256_PREFIX: 'sha256:', LATEST: 'latest', PRE_MARK: '-',
  HDR_AUTH: 'authorization', HDR_ACCEPT: 'accept', HDR_CACHE: 'cache-control',
  HDR_CTYPE: 'content-type', HDR_DIGEST: 'docker-content-digest',
  MIME_JSON: 'application/json', NO_STORE: 'no-store', NO_CACHE: 'no-cache',
  MANIFEST_ACCEPT: 'application/vnd.oci.image.manifest.v1+json, ' +
    'application/vnd.docker.distribution.manifest.v2+json',
  POST: 'POST', PATCH: 'PATCH', SCOPE_PULL: 'pull', SCOPE_PULL_PUSH: 'pull,push',
  ACCESS_REPO: 'repository', ACT_PULL: 'pull', ACT_PUSH: 'push',
  PUBLISH: 'publish', ACCESS: '--access', PUBLIC: 'public', PROVENANCE: '--provenance',
  TAG_OPT: '--tag', LOGIN: 'login', USERNAME: '--username', PASS_STDIN: '--password-stdin',
  PUSH: 'push', TAG: 'tag', RELEASE: 'release', VIEW: 'view', CREATE: 'create',
  UPLOAD: 'upload', EDIT: 'edit', API: 'api', DRAFT: '--draft', DRAFT_FALSE: '--draft=false',
  VERIFY_TAG: '--verify-tag', TITLE: '--title', NOTES_FILE: '--notes-file',
  PRERELEASE: '--prerelease', LATEST_OPT: '--latest', LATEST_FALSE: '--latest=false',
  CLOBBER: '--clobber', JQ: '--jq', JQ_TAG: '.tag_name',
  GH_FIELDS: 'isDraft,isPrerelease,url,assets,targetCommitish',
  GIT_C: '-c', GIT_VERSORT: 'versionsort.suffix=-', GIT_SORT: '--sort=-version:refname',
  GIT_TAG_GLOB: 'v[0-9]*', DEFAULT_STAGE: 'dist/release-candidate',
  CHECK_NPM: 'live_npm_registry', CHECK_OIDC: 'live_npm_oidc',
  CHECK_DOCKER: 'live_docker_scope', DOT: '.', SPACE: ' ', TRUE_STR: 'true',
  ERR_MALFORMED_JWT: 'malformed JWT token',
  ERR_OIDC_UNAVAILABLE: 'GitHub OIDC token endpoint unavailable',
  ERR_OIDC_MISMATCH: 'OIDC claims mismatch',
  ERR_DOCKER_CREDS: 'Docker Hub credentials missing',
  ERR_DOCKER_SCOPE: 'Docker scope lacks pull+push',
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

function queryNpmPublishedVersions(packageName) {
  const stdout = execFileSync(
    NPM_COMMAND,
    [CFG.NPM_VIEW, packageName, CFG.NPM_VERSIONS, CFG.NPM_JSON, CFG.NPM_REG_FLAG, CFG.NPM_REG],
    {encoding: CFG.ENCODING, timeout: CFG.NPM_TIMEOUT, stdio: [...NPM_VIEW_STDIO]},
  );
  return parseNpmVersionsJson(stdout);
}

function defaultNpmVersionChecker({packageName, version, offline = false}) {
  if (offline) {
    return {
      outcome: NPM_AVAILABILITY.OFFLINE_UNVERIFIED, packageName, version,
      because: CFG.NPM_OFFLINE_REASON,
    };
  }
  refuseUnderProbe(CFG.NPM_PROBE);
  try {
    const versions = queryNpmPublishedVersions(packageName);
    return versions.includes(version) ?
      {outcome: NPM_AVAILABILITY.ALREADY_PUBLISHED, packageName, version} :
      {outcome: NPM_AVAILABILITY.AVAILABLE, packageName, version, existingCount: versions.length};
  } catch (error) {
    const detail = String(error?.stderr || error?.message || CFG.NPM_VIEW_FAIL).trim();
    return {outcome: NPM_AVAILABILITY.UNAVAILABLE, packageName, version, because: detail};
  }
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
  sourceVersions = {cli: CLI_VERSION, entrypoint: ENTRYPOINT_VERSION},
} = {}) {
  const manifests = readReleaseManifests(root, sourceVersions);
  git([...GIT_FETCH_ARGS, remote]);
  const headSha = git([CFG.GIT_REV_PARSE, CFG.GIT_HEAD]);
  const remoteMainSha = git([CFG.GIT_REV_PARSE, `${remote}/${CFG.MAIN}`]);
  return {
    ...manifests, remote, headSha, remoteMainSha,
    headMergeBaseWithRemoteMain: git([CFG.GIT_MERGE_BASE, headSha, remoteMainSha]),
    statusLines: git([...GIT_STATUS_ARGS]).split(CFG.NL).map((l) => l.trim()).filter(Boolean),
    releaseProof: proofResolver({proofId: PROOF.RELEASE_FULL, sha: headSha, remote, root}),
    artifactProof: proofResolver({proofId: PROOF.RELEASE_ARTIFACT, sha: headSha, remote, root}),
    localTags: git([...GIT_TAG_LIST_ARGS, manifests.tag]).split(CFG.NL).filter(Boolean),
    remoteTagLines: git([...GIT_LS_REMOTE_TAGS_ARGS, remote, `refs/tags/${manifests.tag}`])
      .split(CFG.NL).filter(Boolean),
    npmAvailability: npmVersionChecker({
      packageName: manifests.packageName, version: manifests.version, offline,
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

function evaluateReleasePreflight(facts) {
  const proofIsValid = facts.releaseProof?.outcome === PROOF_OUTCOME.PROVEN;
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
    {
      id: CHECK.RELEASE_PROOF, ok: proofIsValid,
      detail: proofDetailFor(PROOF.RELEASE_FULL, facts.releaseProof, facts.headSha),
    },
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
    ...result.checks.map((c) => `  ${c.ok ? CFG.OK_MARK : CFG.FAIL_MARK} ${c.id}: ${c.detail}`),
  ];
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

function runToolChecked(bin, args, {cwd, env, input} = {}) {
  const res = spawnSync(bin, args, {
    cwd, env: env || process.env, input, encoding: CFG.ENCODING, maxBuffer: LIVE.MAX_BUF,
  });
  if (res.status !== 0) {
    const err = new Error(
      `${bin} ${args.join(LIVE.SPACE)} exited ${res.status}: ${res.stderr || res.stdout}`,
    );
    err.stdout = res.stdout || CFG.EMPTY;
    err.stderr = res.stderr || CFG.EMPTY;
    err.status = res.status;
    throw err;
  }
  return res.stdout || CFG.EMPTY;
}

async function fetchDockerBearerToken(dockerRepo, scope, auth, fetchImpl = fetch) {
  const url = `${LIVE.DOCKER_AUTH}?service=registry.docker.io&scope=repository:${dockerRepo}:${scope}`;
  const headers = {};
  if (auth.username && auth.token) {
    const encoded = Buffer.from(`${auth.username}:${auth.token}`, CFG.ENCODING)
      .toString(LIVE.BASE64);
    headers[LIVE.HDR_AUTH] = `Basic ${encoded}`;
  }
  const res = await fetchImpl(url, {headers, cache: LIVE.NO_STORE});
  if (!res.ok) throw new Error(`Docker auth HTTP ${res.status}`);
  return (await res.json()).token;
}

function decodeJwtPayload(token) {
  const parts = String(token || CFG.EMPTY).split(LIVE.DOT);
  if (parts.length < 2) throw new Error(LIVE.ERR_MALFORMED_JWT);
  return JSON.parse(Buffer.from(parts[1], LIVE.BASE64URL).toString(CFG.ENCODING));
}

async function checkLiveNpm({packageName, version, allowExisting, fetchImpl}) {
  const res = await fetchImpl(new URL(encodeURIComponent(packageName), CFG.NPM_REG), {
    cache: LIVE.NO_STORE, headers: {[LIVE.HDR_ACCEPT]: LIVE.MIME_JSON},
  });
  if (!res.ok) return {id: LIVE.CHECK_NPM, ok: false, detail: `npm HTTP ${res.status}`};
  const meta = await res.json();
  const exists = Boolean(meta.versions && meta.versions[version]);
  const ok = meta.name === packageName && (allowExisting || !exists);
  return {
    id: LIVE.CHECK_NPM, ok,
    detail: ok ? `${packageName}@${version} publishable (existing=${exists})` :
      `${packageName}@${version} rejected (name=${meta.name}, existing=${exists})`,
  };
}

async function checkLiveOidc({env, fetchImpl}) {
  const reqUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const reqToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!reqUrl || !reqToken) {
    return {id: LIVE.CHECK_OIDC, ok: false, detail: LIVE.ERR_OIDC_UNAVAILABLE};
  }
  const res = await fetchImpl(`${reqUrl}&audience=${LIVE.OIDC_AUDIENCE}`, {
    headers: {[LIVE.HDR_AUTH]: `bearer ${reqToken}`}, cache: LIVE.NO_STORE,
  });
  if (!res.ok) return {id: LIVE.CHECK_OIDC, ok: false, detail: `OIDC HTTP ${res.status}`};
  const payload = decodeJwtPayload((await res.json()).value);
  const valid = payload.repository === env.GITHUB_REPOSITORY &&
    String(payload.workflow_ref || CFG.EMPTY).includes(LIVE.WORKFLOW_MARKER) &&
    (!payload.runner_environment || payload.runner_environment === LIVE.GITHUB_HOSTED);
  return {
    id: LIVE.CHECK_OIDC, ok: valid,
    detail: valid ? `OIDC verified for ${payload.repository}` : LIVE.ERR_OIDC_MISMATCH,
  };
}

async function checkLiveDocker({dockerRepo, env, fetchImpl}) {
  const username = env.DOCKERHUB_USERNAME;
  const token = env.DOCKERHUB_TOKEN;
  if (!username || !token) {
    return {id: LIVE.CHECK_DOCKER, ok: false, detail: LIVE.ERR_DOCKER_CREDS};
  }
  try {
    const bearer = await fetchDockerBearerToken(
      dockerRepo, LIVE.SCOPE_PULL_PUSH, {username, token}, fetchImpl,
    );
    const payload = decodeJwtPayload(bearer);
    const entry = (payload.access || []).find(
      (a) => a.type === LIVE.ACCESS_REPO && a.name === dockerRepo,
    );
    const actions = new Set(entry?.actions || []);
    const ok = actions.has(LIVE.ACT_PULL) && actions.has(LIVE.ACT_PUSH);
    return {
      id: LIVE.CHECK_DOCKER, ok,
      detail: ok ? `Docker Hub pull+push verified on ${dockerRepo}` : LIVE.ERR_DOCKER_SCOPE,
    };
  } catch (error) {
    return {id: LIVE.CHECK_DOCKER, ok: false, detail: error.message};
  }
}

async function runLivePublishabilityChecks({
  packageName = CFG.DEFAULT_PKG, version, dockerRepo = CFG.DEFAULT_REPO,
  allowExisting = false, env = process.env, fetchImpl = fetch,
} = {}) {
  const checks = [await checkLiveNpm({packageName, version, allowExisting, fetchImpl})];
  if (env.GITHUB_ACTIONS === LIVE.TRUE_STR) checks.push(await checkLiveOidc({env, fetchImpl}));
  checks.push(await checkLiveDocker({dockerRepo, env, fetchImpl}));
  return {ok: checks.every((c) => c.ok), checks};
}

function parseDockerRemoteConfig(manifestDigest, configDigest, config) {
  const rootFsDiffIds = Array.isArray(config?.rootfs?.diff_ids) ? config.rootfs.diff_ids : [];
  const labels = (config?.config && config.config.Labels) ? config.config.Labels : {};
  return {manifestDigest, configDigest, rootFsDiffIds, labels};
}

async function inspectDockerRemoteTag(dockerRepo, tag, auth) {
  const bearer = await fetchDockerBearerToken(dockerRepo, LIVE.SCOPE_PULL, auth);
  const mRes = await fetch(`${LIVE.DOCKER_REG}/${dockerRepo}/manifests/${tag}`, {
    headers: {[LIVE.HDR_AUTH]: `Bearer ${bearer}`, [LIVE.HDR_ACCEPT]: LIVE.MANIFEST_ACCEPT},
    cache: LIVE.NO_STORE,
  });
  if (mRes.status === LIVE.HTTP_404) return null;
  if (!mRes.ok) throw new Error(`manifest HTTP ${mRes.status}`);
  const manifestDigest = mRes.headers.get(LIVE.HDR_DIGEST) || CFG.EMPTY;
  const manifest = await mRes.json();
  const configDigest = (manifest.config && manifest.config.digest) || CFG.EMPTY;
  const cRes = await fetch(`${LIVE.DOCKER_REG}/${dockerRepo}/blobs/${configDigest}`, {
    headers: {[LIVE.HDR_AUTH]: `Bearer ${bearer}`}, cache: LIVE.NO_STORE,
  });
  if (!cRes.ok) throw new Error(`config blob HTTP ${cRes.status}`);
  return parseDockerRemoteConfig(manifestDigest, configDigest, await cRes.json());
}

function createLiveDockerAdapter({root, username, token}) {
  let loggedIn = false;
  const ensureLogin = () => {
    if (loggedIn || !username || !token) return;
    runToolChecked(LIVE.DOCKER_BIN, [LIVE.LOGIN, LIVE.USERNAME, username, LIVE.PASS_STDIN], {
      input: token,
    });
    loggedIn = true;
  };
  return {
    inspectRemoteTag: (dockerRepo, tag) =>
      inspectDockerRemoteTag(dockerRepo, tag, {username, token}),
    async pushTag(dockerRepo, tag) {
      ensureLogin();
      runToolChecked(LIVE.DOCKER_BIN, [LIVE.PUSH, `${CFG.DOCKER_HOST}/${dockerRepo}:${tag}`]);
    },
    async pushLatest(dockerRepo, version) {
      ensureLogin();
      const full = `${CFG.DOCKER_HOST}/${dockerRepo}`;
      runToolChecked(LIVE.DOCKER_BIN, [LIVE.TAG, `${full}:${version}`, `${full}:${LIVE.LATEST}`]);
      runToolChecked(LIVE.DOCKER_BIN, [LIVE.PUSH, `${full}:${LIVE.LATEST}`]);
    },
    async assertLatestMonotonic(tag) {
      const raw = execGit([
        LIVE.GIT_C, LIVE.GIT_VERSORT, LIVE.TAG, ...GIT_TAG_LIST_ARGS.slice(1),
        LIVE.GIT_TAG_GLOB, LIVE.GIT_SORT,
      ], {cwd: root}).toString(CFG.ENCODING);
      const tags = raw.split(CFG.NL).map((l) => l.trim()).filter(Boolean);
      const latestTag = tags.find((entry) => !entry.includes(LIVE.PRE_MARK));
      if (latestTag && latestTag !== tag) {
        throw new ReconcileError(
          RECONCILE_OUTCOME.DOCKER_TAG_CONFLICT,
          `Refusing to move latest backward from ${latestTag} to ${tag}`,
        );
      }
    },
    async updateDescription({dockerRepo, overviewPath}) {
      if (!username || !token) return;
      const loginRes = await fetch(`${LIVE.DOCKERHUB_API}/users/login`, {
        method: LIVE.POST, headers: {[LIVE.HDR_CTYPE]: LIVE.MIME_JSON},
        body: JSON.stringify({username, password: token}),
      });
      if (!loginRes.ok) throw new Error(`Docker Hub login HTTP ${loginRes.status}`);
      const jwt = (await loginRes.json()).token;
      const patchRes = await fetch(`${LIVE.DOCKERHUB_API}/repositories/${dockerRepo}/`, {
        method: LIVE.PATCH,
        headers: {[LIVE.HDR_CTYPE]: LIVE.MIME_JSON, [LIVE.HDR_AUTH]: `JWT ${jwt}`},
        body: JSON.stringify({full_description: fs.readFileSync(overviewPath, CFG.ENCODING)}),
      });
      if (!patchRes.ok) throw new Error(`Docker Hub overview PATCH HTTP ${patchRes.status}`);
    },
  };
}

function createLiveGitHubAdapter({repository}) {
  return {
    async getRelease(tag) {
      try {
        const parsed = JSON.parse(runToolChecked(LIVE.GH_BIN, [
          LIVE.RELEASE, LIVE.VIEW, tag, ARG.JSON, LIVE.GH_FIELDS,
        ]));
        const sha = PATTERNS.FULL_SHA.test(parsed.targetCommitish || CFG.EMPTY) ?
          parsed.targetCommitish : null;
        return {
          isDraft: Boolean(parsed.isDraft), isPrerelease: Boolean(parsed.isPrerelease),
          url: parsed.url || null, commitSha: sha,
          assets: (parsed.assets || []).map((a) => ({
            name: a.name, url: a.url,
            sha256: typeof a.digest === 'string' && a.digest.startsWith(LIVE.SHA256_PREFIX) ?
              a.digest : null,
          })),
        };
      } catch (error) {
        if (PATTERNS.GH_NOT_FOUND.test(error.stderr || error.message)) return null;
        throw error;
      }
    },
    async getAssetSha256(_release, asset) {
      const headers = process.env.GH_TOKEN ? {[LIVE.HDR_AUTH]: `Bearer ${process.env.GH_TOKEN}`} : {};
      const res = await fetch(asset.url, {headers});
      if (!res.ok) throw new Error(`download asset ${asset.name} HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const hex = createHash(LIVE.SHA256).update(buf).digest(LIVE.HEX);
      return `${LIVE.SHA256_PREFIX}${hex}`;
    },
    async createDraftRelease({tag, title, notesPath, prerelease}) {
      const args = [
        LIVE.RELEASE, LIVE.CREATE, tag, LIVE.DRAFT, LIVE.VERIFY_TAG,
        LIVE.TITLE, title, LIVE.NOTES_FILE, notesPath,
      ];
      if (prerelease) args.push(LIVE.PRERELEASE);
      runToolChecked(LIVE.GH_BIN, args);
    },
    async uploadAsset({tag, filePath}) {
      runToolChecked(LIVE.GH_BIN, [LIVE.RELEASE, LIVE.UPLOAD, tag, filePath]);
    },
    async finalizeRelease({tag, title, notesPath, prerelease}) {
      const flags = prerelease ? [LIVE.PRERELEASE, LIVE.LATEST_FALSE] : [LIVE.LATEST_OPT];
      runToolChecked(LIVE.GH_BIN, [
        LIVE.RELEASE, LIVE.EDIT, tag, LIVE.DRAFT_FALSE,
        LIVE.TITLE, title, LIVE.NOTES_FILE, notesPath, ...flags,
      ]);
    },
    async getLatestTag() {
      try {
        return runToolChecked(LIVE.GH_BIN, [
          LIVE.API, `repos/${repository}/releases/latest`, LIVE.JQ, LIVE.JQ_TAG,
        ]).trim();
      } catch (error) {
        if (PATTERNS.GH_NOT_FOUND.test(error.stderr || error.message)) return null;
        throw error;
      }
    },
  };
}

function createLivePublishAdapters({root = REPO_ROOT, repository} = {}) {
  return {
    npm: {
      async readMetadata(packageName) {
        const res = await fetch(new URL(encodeURIComponent(packageName), CFG.NPM_REG), {
          cache: LIVE.NO_STORE,
          headers: {[LIVE.HDR_ACCEPT]: LIVE.MIME_JSON, [LIVE.HDR_CACHE]: LIVE.NO_CACHE},
        });
        if (res.status === LIVE.HTTP_404) return null;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      },
      async publish({tarballPath, distTag}) {
        runToolChecked(NPM_COMMAND, [
          LIVE.PUBLISH, tarballPath, LIVE.ACCESS, LIVE.PUBLIC,
          LIVE.PROVENANCE, CFG.NPM_REG_FLAG, CFG.NPM_REG, LIVE.TAG_OPT, distTag,
        ]);
      },
    },
    docker: createLiveDockerAdapter({
      root,
      username: process.env.DOCKERHUB_USERNAME || CFG.EMPTY,
      token: process.env.DOCKERHUB_TOKEN || CFG.EMPTY,
    }),
    github: createLiveGitHubAdapter({repository}),
    receiptStore: {
      async readExisting(tag) {
        const localPath = path.join(root, LIVE.RELEASES_DIR, `${tag}.json`);
        if (!fs.existsSync(localPath)) return null;
        return JSON.parse(fs.readFileSync(localPath, CFG.ENCODING));
      },
      async writeReceipt(tag, receipt) {
        const dir = path.join(root, LIVE.RELEASES_DIR);
        fs.mkdirSync(dir, {recursive: true});
        const body = `${JSON.stringify(receipt, null, CFG.INDENT)}${CFG.NL}`;
        fs.writeFileSync(path.join(dir, `${tag}.json`), body, CFG.ENCODING);
        const uploadPath = path.join(root, LIVE.RECEIPT_ASSET);
        fs.writeFileSync(uploadPath, body, CFG.ENCODING);
        try {
          runToolChecked(LIVE.GH_BIN, [LIVE.RELEASE, LIVE.UPLOAD, tag, uploadPath, LIVE.CLOBBER]);
        } finally {
          fs.rmSync(uploadPath, {force: true});
        }
      },
    },
    artifactStore: {loadAndVerify: verifyAndLoadCandidateBundle},
  };
}

function writeGitHubOutputs(outputPath, values) {
  if (!outputPath) return;
  const lines = Object.entries(values).map(([key, val]) => `${key}=${String(val)}`);
  fs.appendFileSync(outputPath, `${lines.join(CFG.NL)}${CFG.NL}`, CFG.ENCODING);
}

async function runPrepareCommand(options, {
  root = REPO_ROOT, log = (line) => process.stdout.write(`${line}${CFG.NL}`),
} = {}) {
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
  const result = await prepareCandidateBundle({
    root,
    stageDir: options.stageDir ? path.resolve(root, options.stageDir) : undefined,
    remote: options.remote,
    runId: options.runId || undefined,
    artifactName: options.artifactName || undefined,
    recordProofAfter: options.recordProof === true,
  });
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
  const bundleDir = path.resolve(root, options.bundleDir || LIVE.DEFAULT_STAGE);
  try {
    const result = await reconcileReleasePublication({
      authorizedVersion: options.authorizeVersion, sha, bundleDir, remote: options.remote,
      root, packageName: pkg.name || CFG.DEFAULT_PKG, repository,
      dockerRepo: CFG.DEFAULT_REPO,
      adapters: adapters || createLivePublishAdapters({root, repository}),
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
  CHECK, COMMAND, NPM_AVAILABILITY,
  createLivePublishAdapters, defaultNpmVersionChecker, evaluateReleasePreflight,
  gatherReleaseFacts, parseArguments, parseCommand, renderPreflight,
  runLivePublishabilityChecks, runPrepareCommand, runPublishCommand, runReleasePreflight,
};
