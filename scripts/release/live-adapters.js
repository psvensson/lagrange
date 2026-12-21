/**
 * Live CLI and HTTP adapters for release publishability checks, pre-tag
 * candidate bundle reuse, and post-tag channel reconciliation (remote git
 * release tag identity, npm, Docker Hub, GitHub Releases, and separated
 * remote/local publication receipt custody).
 */

import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {refuseUnderProbe} from '../../src/test-helpers/probe-guard.js';
import {execGit} from '../checks/git-invocation.js';
import {
  BUNDLE_ERROR, CandidateBundleError, verifyAndLoadCandidateBundle,
} from './candidate-bundle.js';
import {
  CHANNEL_OUTCOME, CHANNEL_STATE, ORDERING_OUTCOME, POST_TAG_OUTCOME, RECEIPT_READ_STATE,
  ReconcileError, compareSemver, evaluateChannelOrdering, isAuthoritativeGitHubNotFoundError,
  observeNpmState, parseSemver,
} from './channel-ordering.js';
import {
  GITHUB_HOST, assertGhRepoMatchesCanonical, buildCanonicalGhEnv, formatQualifiedGitHubRepo,
  inspectRemoteReleaseTagLive, parseGitHubRepositorySlug, readCanonicalRemoteReleaseTags,
} from './post-tag-identity.js';

const CFG = Object.freeze({
  ENCODING: 'utf8', INDENT: 2, NL: '\n', EMPTY: '', DOT: '.', SPACE: ' ', TRUE_STR: 'true',
  WIN32: 'win32', NPM_WIN: 'npm.cmd', NPM_POSIX: 'npm', DOCKER_BIN: 'docker', GH_BIN: 'gh',
  NPM_REG: 'https://registry.npmjs.org/', NPM_REG_FLAG: '--registry',
  GITHUB_URL_PREFIX: 'https://github.com/',
  DEFAULT_PKG: 'lagrange-server', DEFAULT_REPO: 'psvensson/lagrange',
  DEFAULT_REMOTE: 'origin', TAG_PREFIX: 'v',
  DOCKER_HOST: 'docker.io', DOCKER_AUTH: 'https://auth.docker.io/token',
  DOCKER_REG: 'https://registry-1.docker.io/v2', DOCKERHUB_API: 'https://hub.docker.com/v2',
  OIDC_AUDIENCE: 'npm:registry.npmjs.org', WORKFLOW_MARKER: '/.github/workflows/release.yml@',
  GITHUB_HOSTED: 'github-hosted', MAX_BUF: 16 * 1024 * 1024, HTTP_404: 404,
  RELEASES_DIR: 'data/releases', RECEIPT_ASSET: 'release-receipt.json',
  SHA256: 'sha256', HEX: 'hex', BASE64: 'base64', BASE64URL: 'base64url',
  SHA256_PREFIX: 'sha256:', LATEST: 'latest', ENOENT: 'ENOENT',
  HDR_AUTH: 'authorization', HDR_ACCEPT: 'accept', HDR_CACHE: 'cache-control',
  HDR_CTYPE: 'content-type', HDR_DIGEST: 'docker-content-digest',
  MIME_JSON: 'application/json', MIME_OCTET: 'application/octet-stream',
  NO_STORE: 'no-store', NO_CACHE: 'no-cache',
  MANIFEST_ACCEPT: 'application/vnd.oci.image.manifest.v1+json, ' +
    'application/vnd.docker.distribution.manifest.v2+json',
  POST: 'POST', PATCH: 'PATCH', SCOPE_PULL: 'pull', SCOPE_PULL_PUSH: 'pull,push',
  ACCESS_REPO: 'repository', ACT_PULL: 'pull', ACT_PUSH: 'push',
  CHECK_NPM: 'live_npm_registry', CHECK_OIDC: 'live_npm_oidc',
  CHECK_DOCKER: 'live_docker_scope',
  ERR_MALFORMED_JWT: 'malformed JWT token',
  ERR_OIDC_UNAVAILABLE: 'GitHub OIDC token endpoint unavailable',
  ERR_OIDC_MISMATCH: 'OIDC claims mismatch',
  ERR_DOCKER_CREDS: 'Docker Hub credentials missing',
  ERR_DOCKER_SCOPE: 'Docker scope lacks pull+push',
  ERR_NPM_META_NON_OBJECT: 'npm registry returned malformed non-object metadata',
  ERR_NPM_PKG_INVALID: 'npm package name must be a non-empty string',
  PROBE_NPM: 'npm registry metadata read',
  PROBE_ACTION: 'live release action', PROBE_ENV: 'LAGRANGE_PROBE', PROBE_ON: '1',
  ERR_REMOTE_RECEIPT_MALFORMED: 'remote release-receipt.json is malformed JSON',
  ERR_LOCAL_RECEIPT_MALFORMED: 'local release receipt is malformed JSON',
  ERR_GITHUB_ADAPTER_REQUIRED: 'remote receipt inspection requires a GitHub adapter',
  TMP_ASSET_PREFIX: 'lagrange-gh-asset-',
  TMP_RECEIPT_PREFIX: 'lagrange-receipt-upload-',
  NPM_READ_TIMEOUT_MS: 30000,
  NPM_POLL_ATTEMPTS: 40,
  NPM_POLL_DELAY_MS: 15000,
});

const CLI = Object.freeze({
  PUBLISH: 'publish', ACCESS: '--access', PUBLIC: 'public', PROVENANCE: '--provenance',
  TAG_OPT: '--tag', LOGIN: 'login', USERNAME: '--username', PASS_STDIN: '--password-stdin',
  PUSH: 'push', TAG: 'tag', RELEASE: 'release', VIEW: 'view', CREATE: 'create',
  UPLOAD: 'upload', EDIT: 'edit', API: 'api', DOWNLOAD: 'download', RUN: 'run',
  REPO_OPT: '-R', HOSTNAME_OPT: '--hostname', JSON_OPT: '--json', DRAFT: '--draft',
  DRAFT_FALSE: '--draft=false',
  VERIFY_TAG: '--verify-tag', TITLE: '--title', NOTES_FILE: '--notes-file',
  PRERELEASE: '--prerelease', LATEST_OPT: '--latest', LATEST_FALSE: '--latest=false',
  JQ: '--jq', JQ_TAG: '.tag_name', PATTERN_OPT: '--pattern', OUTPUT_OPT: '--output',
  NAME_OPT: '-n', DIR_OPT: '-D',
  GH_FIELDS: 'isDraft,isPrerelease,url,assets,targetCommitish',
  GIT_C: '-c', GIT_VERSORT: 'versionsort.suffix=-', GIT_LIST: '--list',
  GIT_TAG_GLOB: 'v[0-9]*', GIT_SORT: '--sort=-version:refname',
});

const PATTERNS = Object.freeze({
  FULL_SHA: /^[0-9a-f]{40}$/u,
});

const NPM_BIN = process.platform === CFG.WIN32 ? CFG.NPM_WIN : CFG.NPM_POSIX;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function refuseReleaseProbe(action, env = process.env) {
  if (env) refuseUnderProbe(action, env);
  refuseUnderProbe(action, process.env);
}

function mergeAdapterEnv(outerEnv, innerEnv) {
  if (!innerEnv || typeof innerEnv !== 'object') return outerEnv;
  const merged = {...outerEnv, ...innerEnv};
  if (outerEnv?.[CFG.PROBE_ENV] === CFG.PROBE_ON || innerEnv[CFG.PROBE_ENV] === CFG.PROBE_ON) {
    merged[CFG.PROBE_ENV] = CFG.PROBE_ON;
  }
  return merged;
}

function runToolChecked(bin, args, {cwd, env, input} = {}) {
  refuseReleaseProbe(CFG.PROBE_ACTION, env);
  const res = spawnSync(bin, args, {
    cwd, env: env || process.env, input, encoding: CFG.ENCODING, maxBuffer: CFG.MAX_BUF,
  });
  if (res.status !== 0) {
    const err = new Error(
      `${bin} ${args.join(CFG.SPACE)} exited ${res.status}: ${res.stderr || res.stdout}`,
    );
    err.stdout = res.stdout || CFG.EMPTY;
    err.stderr = res.stderr || CFG.EMPTY;
    err.status = res.status;
    throw err;
  }
  return res.stdout || CFG.EMPTY;
}

function requireCanonicalRepository(repository) {
  const canonical = parseGitHubRepositorySlug(repository);
  if (!canonical) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.REPOSITORY_MISMATCH,
      `invalid GitHub repository slug: ${String(repository)}`,
    );
  }
  return canonical;
}

async function fetchDockerBearerToken(
  dockerRepo, scope, auth, fetchImpl = globalThis.fetch, env = process.env,
) {
  refuseReleaseProbe(CFG.PROBE_ACTION, env);
  const url = `${CFG.DOCKER_AUTH}?service=registry.docker.io&scope=repository:${dockerRepo}:${scope}`;
  const headers = {};
  if (auth.username && auth.token) {
    const encoded = Buffer.from(`${auth.username}:${auth.token}`, CFG.ENCODING)
      .toString(CFG.BASE64);
    headers[CFG.HDR_AUTH] = `Basic ${encoded}`;
  }
  const res = await fetchImpl(url, {headers, cache: CFG.NO_STORE});
  if (!res.ok) throw new Error(`Docker auth HTTP ${res.status}`);
  return (await res.json()).token;
}

function decodeJwtPayload(token) {
  const parts = String(token || CFG.EMPTY).split(CFG.DOT);
  if (parts.length < 2) throw new Error(CFG.ERR_MALFORMED_JWT);
  return JSON.parse(Buffer.from(parts[1], CFG.BASE64URL).toString(CFG.ENCODING));
}

function runBoundedPromise(task, timeoutMs, controller) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return task();
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    timer = setTimeout(() => {
      controller?.abort();
      finish(reject, new Error(`npm registry request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    Promise.resolve().then(task).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

async function readNpmRegistryMetadata(packageName, {
  registryUrl = CFG.NPM_REG,
  fetchImpl = globalThis.fetch,
  timeoutMs = CFG.NPM_READ_TIMEOUT_MS,
  allowNotFound = true,
  env = process.env,
} = {}) {
  refuseReleaseProbe(CFG.PROBE_NPM, env);
  if (typeof packageName !== 'string' || packageName.trim().length === 0) {
    throw new Error(CFG.ERR_NPM_PKG_INVALID);
  }
  const url = new URL(encodeURIComponent(packageName), registryUrl);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const init = {
    cache: CFG.NO_STORE,
    headers: {[CFG.HDR_ACCEPT]: CFG.MIME_JSON, [CFG.HDR_CACHE]: CFG.NO_CACHE},
    ...(controller ? {signal: controller.signal} : {}),
  };
  const readOnce = async () => {
    const res = await fetchImpl(url, init);
    if (res.status === CFG.HTTP_404 && allowNotFound) return null;
    if (!res.ok) {
      const err = new Error(`npm HTTP ${res.status}`);
      err.httpStatus = res.status;
      throw err;
    }
    const body = await res.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error(CFG.ERR_NPM_META_NON_OBJECT);
    }
    return body;
  };
  return runBoundedPromise(readOnce, timeoutMs, controller);
}

async function checkLiveNpm({
  packageName, version, repository = CFG.DEFAULT_REPO, allowExisting, fetchImpl,
  registryUrl = CFG.NPM_REG, timeoutMs = CFG.NPM_READ_TIMEOUT_MS, env = process.env,
}) {
  let meta;
  try {
    meta = await readNpmRegistryMetadata(packageName, {
      registryUrl, fetchImpl, timeoutMs, allowNotFound: false, env,
    });
  } catch (error) {
    return {id: CFG.CHECK_NPM, ok: false, detail: error.message};
  }
  const repoSlug = parseGitHubRepositorySlug(repository);
  const repositoryUrl = repoSlug ? `${CFG.GITHUB_URL_PREFIX}${repoSlug}` : CFG.EMPTY;
  const ordering = evaluateChannelOrdering({
    candidate: {version, packageName, repositoryUrl},
    releaseTags: [],
    npmMeta: meta,
    dockerLatestInfo: null,
    githubLatestTag: null,
  });
  if (!ordering.ok) {
    return {
      id: CFG.CHECK_NPM, ok: false, code: ordering.code,
      detail: `${ordering.code}: ${ordering.detail}`,
    };
  }
  const exists = Object.hasOwn(meta.versions, version);
  const ok = allowExisting || !exists;
  return {
    id: CFG.CHECK_NPM, ok,
    detail: ok ? `${packageName}@${version} publishable (existing=${exists})` :
      `${packageName}@${version} rejected (existing=${exists})`,
  };
}

async function checkLiveOidc({env, fetchImpl}) {
  const reqUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const reqToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!reqUrl || !reqToken) {
    return {id: CFG.CHECK_OIDC, ok: false, detail: CFG.ERR_OIDC_UNAVAILABLE};
  }
  const res = await fetchImpl(`${reqUrl}&audience=${CFG.OIDC_AUDIENCE}`, {
    headers: {[CFG.HDR_AUTH]: `bearer ${reqToken}`}, cache: CFG.NO_STORE,
  });
  if (!res.ok) return {id: CFG.CHECK_OIDC, ok: false, detail: `OIDC HTTP ${res.status}`};
  const payload = decodeJwtPayload((await res.json()).value);
  const valid = payload.repository === env.GITHUB_REPOSITORY &&
    String(payload.workflow_ref || CFG.EMPTY).includes(CFG.WORKFLOW_MARKER) &&
    (!payload.runner_environment || payload.runner_environment === CFG.GITHUB_HOSTED);
  return {
    id: CFG.CHECK_OIDC, ok: valid,
    detail: valid ? `OIDC verified for ${payload.repository}` : CFG.ERR_OIDC_MISMATCH,
  };
}

async function checkLiveDocker({dockerRepo, env, fetchImpl}) {
  const username = env.DOCKERHUB_USERNAME;
  const token = env.DOCKERHUB_TOKEN;
  if (!username || !token) {
    return {id: CFG.CHECK_DOCKER, ok: false, detail: CFG.ERR_DOCKER_CREDS};
  }
  try {
    const bearer = await fetchDockerBearerToken(
      dockerRepo, CFG.SCOPE_PULL_PUSH, {username, token}, fetchImpl, env,
    );
    const payload = decodeJwtPayload(bearer);
    const entry = (payload.access || []).find(
      (a) => a.type === CFG.ACCESS_REPO && a.name === dockerRepo,
    );
    const actions = new Set(entry?.actions || []);
    const ok = actions.has(CFG.ACT_PULL) && actions.has(CFG.ACT_PUSH);
    return {
      id: CFG.CHECK_DOCKER, ok,
      detail: ok ? `Docker Hub pull+push verified on ${dockerRepo}` : CFG.ERR_DOCKER_SCOPE,
    };
  } catch (error) {
    return {id: CFG.CHECK_DOCKER, ok: false, detail: error.message};
  }
}

async function runLivePublishabilityChecks({
  packageName = CFG.DEFAULT_PKG, version, dockerRepo = CFG.DEFAULT_REPO,
  repository = CFG.DEFAULT_REPO, allowExisting = false, env = process.env,
  fetchImpl = globalThis.fetch, registryUrl = CFG.NPM_REG, npmTimeoutMs = CFG.NPM_READ_TIMEOUT_MS,
} = {}) {
  refuseReleaseProbe(CFG.PROBE_ACTION, env);
  const checks = [await checkLiveNpm({
    packageName, version, repository, allowExisting, fetchImpl, registryUrl,
    timeoutMs: npmTimeoutMs, env,
  })];
  if (env.GITHUB_ACTIONS === CFG.TRUE_STR) checks.push(await checkLiveOidc({env, fetchImpl}));
  checks.push(await checkLiveDocker({dockerRepo, env, fetchImpl}));
  return {ok: checks.every((c) => c.ok), checks};
}

function pollNpmAttempt({readMetadata, candidate, remaining, delayMs, sleep}) {
  return readMetadata(candidate.packageName).then((meta) => {
    const state = observeNpmState(candidate, meta);
    if (state.state === CHANNEL_STATE.MATCHES_CANDIDATE ||
        state.state === CHANNEL_STATE.CONFLICT) {
      return meta;
    }
    if (remaining <= 1) return meta;
    return sleep(delayMs).then(() => pollNpmAttempt({
      readMetadata, candidate, remaining: remaining - 1, delayMs, sleep,
    }));
  }, (error) => {
    if (remaining <= 1) {
      throw new ReconcileError(
        CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE, `npm propagation poll failed: ${error.message}`,
      );
    }
    return sleep(delayMs).then(() => pollNpmAttempt({
      readMetadata, candidate, remaining: remaining - 1, delayMs, sleep,
    }));
  });
}

function createLiveNpmAdapter({
  registryUrl = CFG.NPM_REG,
  fetchImpl = globalThis.fetch,
  timeoutMs = CFG.NPM_READ_TIMEOUT_MS,
  runTool = runToolChecked,
  pollAttempts = CFG.NPM_POLL_ATTEMPTS,
  pollDelayMs = CFG.NPM_POLL_DELAY_MS,
  sleep = defaultSleep,
  env = process.env,
} = {}) {
  const readMetadata = (packageName) => readNpmRegistryMetadata(packageName, {
    registryUrl, fetchImpl, timeoutMs, allowNotFound: true, env,
  });
  return {
    readMetadata,
    async publish({tarballPath, distTag}) {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      runTool(NPM_BIN, [
        CLI.PUBLISH, tarballPath, CLI.ACCESS, CLI.PUBLIC, CLI.PROVENANCE,
        CFG.NPM_REG_FLAG, registryUrl, CLI.TAG_OPT, distTag,
      ], {env});
    },
    async observePublishedCandidate(candidate) {
      refuseReleaseProbe(CFG.PROBE_NPM, env);
      return pollNpmAttempt({
        readMetadata, candidate, remaining: Math.max(1, pollAttempts),
        delayMs: pollDelayMs, sleep,
      });
    },
  };
}

function parseDockerRemoteConfig(manifestDigest, configDigest, config) {
  const rootFsDiffIds = Array.isArray(config?.rootfs?.diff_ids) ? config.rootfs.diff_ids : [];
  const labels = (config?.config && config.config.Labels) ? config.config.Labels : {};
  return {manifestDigest, configDigest, rootFsDiffIds, labels};
}

async function inspectDockerRemoteTag(
  dockerRepo, tag, auth, fetchImpl = globalThis.fetch, env = process.env,
) {
  const bearer = await fetchDockerBearerToken(dockerRepo, CFG.SCOPE_PULL, auth, fetchImpl, env);
  const mRes = await fetchImpl(`${CFG.DOCKER_REG}/${dockerRepo}/manifests/${tag}`, {
    headers: {[CFG.HDR_AUTH]: `Bearer ${bearer}`, [CFG.HDR_ACCEPT]: CFG.MANIFEST_ACCEPT},
    cache: CFG.NO_STORE,
  });
  if (mRes.status === CFG.HTTP_404) return null;
  if (!mRes.ok) throw new Error(`manifest HTTP ${mRes.status}`);
  const manifestDigest = mRes.headers.get(CFG.HDR_DIGEST) || CFG.EMPTY;
  const manifest = await mRes.json();
  const configDigest = (manifest.config && manifest.config.digest) || CFG.EMPTY;
  const cRes = await fetchImpl(`${CFG.DOCKER_REG}/${dockerRepo}/blobs/${configDigest}`, {
    headers: {[CFG.HDR_AUTH]: `Bearer ${bearer}`}, cache: CFG.NO_STORE,
  });
  if (!cRes.ok) throw new Error(`config blob HTTP ${cRes.status}`);
  return parseDockerRemoteConfig(manifestDigest, configDigest, await cRes.json());
}

function createLiveReleaseTagsAdapter({
  root = process.cwd(), remote = CFG.DEFAULT_REMOTE, repository = CFG.DEFAULT_REPO,
  gitExec = execGit, env = process.env,
} = {}) {
  const canonicalRepository = requireCanonicalRepository(repository);
  return {
    async listReleaseTags() {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      return readCanonicalRemoteReleaseTags({
        root, remote, repository: canonicalRepository, gitExec,
      });
    },
    async inspectReleaseTag({tag, repository: requestedRepository = canonicalRepository}) {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      return inspectRemoteReleaseTagLive({
        root, remote, tag, repository: requestedRepository, gitExec,
      });
    },
  };
}

function highestStableReleaseTag(tags) {
  let highest = null;
  for (const entry of tags) {
    if (typeof entry !== 'string' || !entry.startsWith(CFG.TAG_PREFIX)) {
      throw new ReconcileError(
        ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
        `malformed release tag: ${String(entry)}`,
      );
    }
    const parsed = parseSemver(entry.slice(1));
    if (!parsed) {
      throw new ReconcileError(
        ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
        `malformed release tag semver: ${entry}`,
      );
    }
    if (!parsed.isPrerelease && (!highest || compareSemver(parsed, highest) > 0)) {
      highest = parsed;
    }
  }
  return highest;
}

function readMonotonicReleaseTags({root, remote, repository, gitExec}) {
  const remoteTags = readCanonicalRemoteReleaseTags({root, remote, repository, gitExec});
  const localRaw = gitExec([
    CLI.GIT_C, CLI.GIT_VERSORT, CLI.TAG, CLI.GIT_LIST, CLI.GIT_TAG_GLOB, CLI.GIT_SORT,
  ], {cwd: root}).toString(CFG.ENCODING);
  const localTags = localRaw.split(CFG.NL).map((line) => line.trim()).filter(Boolean);
  return [...new Set([...remoteTags, ...localTags])];
}

function createLiveDockerAdapter({
  root = process.cwd(), remote = CFG.DEFAULT_REMOTE, repository = CFG.DEFAULT_REPO,
  username = CFG.EMPTY, token = CFG.EMPTY,
  fetchImpl = globalThis.fetch, runTool = runToolChecked, gitExec = execGit, env = process.env,
} = {}) {
  const canonicalRepository = requireCanonicalRepository(repository);
  let loggedIn = false;
  const ensureLogin = () => {
    if (loggedIn || !username || !token) return;
    runTool(CFG.DOCKER_BIN, [CLI.LOGIN, CLI.USERNAME, username, CLI.PASS_STDIN],
      {env, input: token});
    loggedIn = true;
  };
  return {
    inspectRemoteTag: (dockerRepo, tag) =>
      inspectDockerRemoteTag(dockerRepo, tag, {username, token}, fetchImpl, env),
    async pushTag(dockerRepo, tag) {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      ensureLogin();
      runTool(CFG.DOCKER_BIN, [CLI.PUSH, `${CFG.DOCKER_HOST}/${dockerRepo}:${tag}`], {env});
    },
    async pushLatest(dockerRepo, version) {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      ensureLogin();
      const full = `${CFG.DOCKER_HOST}/${dockerRepo}`;
      runTool(CFG.DOCKER_BIN, [CLI.TAG, `${full}:${version}`, `${full}:${CFG.LATEST}`], {env});
      runTool(CFG.DOCKER_BIN, [CLI.PUSH, `${full}:${CFG.LATEST}`], {env});
    },
    async assertLatestMonotonic(tag) {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      const candidate = typeof tag === 'string' && tag.startsWith(CFG.TAG_PREFIX) ?
        parseSemver(tag.slice(1)) : null;
      if (!candidate) {
        throw new ReconcileError(
          ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
          `invalid candidate release tag: ${String(tag)}`,
        );
      }
      const tags = readMonotonicReleaseTags({
        root, remote, repository: canonicalRepository, gitExec,
      });
      const highestStable = highestStableReleaseTag(tags);
      if (highestStable && compareSemver(highestStable, candidate) > 0) {
        throw new ReconcileError(
          CHANNEL_OUTCOME.DOCKER_TAG_CONFLICT,
          `Refusing to move latest backward from ${CFG.TAG_PREFIX}${highestStable.raw} to ${tag}`,
        );
      }
    },
    async updateDescription({dockerRepo, overviewPath}) {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      if (!username || !token) return;
      const loginRes = await fetchImpl(`${CFG.DOCKERHUB_API}/users/login`, {
        method: CFG.POST, headers: {[CFG.HDR_CTYPE]: CFG.MIME_JSON},
        body: JSON.stringify({username, password: token}),
      });
      if (!loginRes.ok) throw new Error(`Docker Hub login HTTP ${loginRes.status}`);
      const jwt = (await loginRes.json()).token;
      const patchRes = await fetchImpl(`${CFG.DOCKERHUB_API}/repositories/${dockerRepo}/`, {
        method: CFG.PATCH,
        headers: {[CFG.HDR_CTYPE]: CFG.MIME_JSON, [CFG.HDR_AUTH]: `JWT ${jwt}`},
        body: JSON.stringify({full_description: fs.readFileSync(overviewPath, CFG.ENCODING)}),
      });
      if (!patchRes.ok) throw new Error(`Docker Hub overview PATCH HTTP ${patchRes.status}`);
    },
  };
}

function downloadAssetViaCli(tag, assetName, qualifiedRepository, runGh) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), CFG.TMP_ASSET_PREFIX));
  const outPath = path.join(tmpDir, assetName);
  try {
    runGh([
      CLI.RELEASE, CLI.DOWNLOAD, tag, CLI.REPO_OPT, qualifiedRepository,
      CLI.PATTERN_OPT, assetName, CLI.OUTPUT_OPT, outPath,
    ]);
    return fs.readFileSync(outPath);
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
}

function createLiveGitHubAdapter({
  repository = CFG.DEFAULT_REPO, fetchImpl = fetch, runTool = runToolChecked, env = process.env,
} = {}) {
  const canonicalRepository = requireCanonicalRepository(repository);
  const qualifiedRepository = formatQualifiedGitHubRepo(canonicalRepository);
  const runGh = (args) => {
    refuseReleaseProbe(CFG.PROBE_ACTION, env);
    return runTool(CFG.GH_BIN, args, {env: buildCanonicalGhEnv(canonicalRepository, env)});
  };
  const downloadAssetBuffer = async (release, asset) => {
    refuseReleaseProbe(CFG.PROBE_ACTION, env);
    assertGhRepoMatchesCanonical(canonicalRepository, env);
    if (asset.apiUrl) {
      const headers = {[CFG.HDR_ACCEPT]: CFG.MIME_OCTET};
      if (env.GH_TOKEN) headers[CFG.HDR_AUTH] = `Bearer ${env.GH_TOKEN}`;
      const res = await fetchImpl(asset.apiUrl, {headers, cache: CFG.NO_STORE});
      if (!res.ok) throw new Error(`download asset ${asset.name} HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    }
    return downloadAssetViaCli(release.tag, asset.name, qualifiedRepository, runGh);
  };
  return {
    repository: canonicalRepository,
    downloadAssetBuffer,
    async getRelease(tag) {
      try {
        const parsed = JSON.parse(runGh([
          CLI.RELEASE, CLI.VIEW, tag, CLI.REPO_OPT, qualifiedRepository,
          CLI.JSON_OPT, CLI.GH_FIELDS,
        ]));
        const sha = PATTERNS.FULL_SHA.test(parsed.targetCommitish || CFG.EMPTY) ?
          parsed.targetCommitish : null;
        return {
          tag, isDraft: Boolean(parsed.isDraft), isPrerelease: Boolean(parsed.isPrerelease),
          url: parsed.url || null, commitSha: sha,
          assets: (parsed.assets || []).map((a) => ({
            name: a.name, url: a.url || null, apiUrl: a.apiUrl || null,
            sha256: typeof a.digest === 'string' && a.digest.startsWith(CFG.SHA256_PREFIX) ?
              a.digest : null,
          })),
        };
      } catch (error) {
        if (error instanceof ReconcileError) throw error;
        if (isAuthoritativeGitHubNotFoundError(error)) return null;
        throw error;
      }
    },
    async getAssetSha256(release, asset) {
      const buf = await downloadAssetBuffer(release, asset);
      const hex = createHash(CFG.SHA256).update(buf).digest(CFG.HEX);
      return `${CFG.SHA256_PREFIX}${hex}`;
    },
    async createDraftRelease({tag, title, notesPath, prerelease}) {
      const args = [
        CLI.RELEASE, CLI.CREATE, tag, CLI.REPO_OPT, qualifiedRepository,
        CLI.DRAFT, CLI.VERIFY_TAG, CLI.TITLE, title, CLI.NOTES_FILE, notesPath,
      ];
      if (prerelease) args.push(CLI.PRERELEASE);
      runGh(args);
    },
    async uploadAsset({tag, filePath}) {
      runGh([CLI.RELEASE, CLI.UPLOAD, tag, CLI.REPO_OPT, qualifiedRepository, filePath]);
    },
    async finalizeRelease({tag, title, notesPath, prerelease}) {
      const flags = prerelease ? [CLI.PRERELEASE, CLI.LATEST_FALSE] : [CLI.LATEST_OPT];
      runGh([
        CLI.RELEASE, CLI.EDIT, tag, CLI.REPO_OPT, qualifiedRepository, CLI.DRAFT_FALSE,
        CLI.TITLE, title, CLI.NOTES_FILE, notesPath, ...flags,
      ]);
    },
    async getLatestTag() {
      try {
        return runGh([
          CLI.API, CLI.HOSTNAME_OPT, GITHUB_HOST,
          `repos/${canonicalRepository}/releases/latest`, CLI.JQ, CLI.JQ_TAG,
        ]).trim();
      } catch (error) {
        if (error instanceof ReconcileError) throw error;
        if (isAuthoritativeGitHubNotFoundError(error)) return null;
        throw error;
      }
    },
  };
}

function parseReceiptObjectJson(raw, malformedMessage) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ReconcileError(
      CHANNEL_OUTCOME.RECEIPT_CONFLICT,
      `${malformedMessage}: ${error.message}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ReconcileError(CHANNEL_OUTCOME.RECEIPT_CONFLICT, malformedMessage);
  }
  return parsed;
}

async function fetchRemoteReleaseForReceipt(tag, github) {
  if (!github) {
    throw new ReconcileError(CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE, CFG.ERR_GITHUB_ADAPTER_REQUIRED);
  }
  try {
    return await github.getRelease(tag);
  } catch (error) {
    if (error instanceof ReconcileError) throw error;
    throw new ReconcileError(
      CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE,
      `remote GitHub release lookup failed for ${tag}: ${error.message}`,
      undefined,
      error,
    );
  }
}

async function downloadRemoteReceiptRaw(tag, release, asset, github) {
  try {
    return (await github.downloadAssetBuffer(release, asset)).toString(CFG.ENCODING);
  } catch (error) {
    if (error instanceof ReconcileError) throw error;
    throw new ReconcileError(
      CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE,
      `remote ${CFG.RECEIPT_ASSET} download failed for ${tag}: ${error.message}`,
      undefined,
      error,
    );
  }
}

async function readRemoteReleaseReceiptState(tag, github) {
  const release = await fetchRemoteReleaseForReceipt(tag, github);
  const asset = release ?
    (release.assets || []).find((entry) => entry.name === CFG.RECEIPT_ASSET) : null;
  if (!release || !asset) {
    return {state: RECEIPT_READ_STATE.ABSENT};
  }
  const raw = await downloadRemoteReceiptRaw(tag, release, asset, github);
  return {
    state: RECEIPT_READ_STATE.PRESENT,
    receipt: parseReceiptObjectJson(raw, CFG.ERR_REMOTE_RECEIPT_MALFORMED),
  };
}

function readLocalReleaseReceiptState(root, tag) {
  const localPath = path.join(root, CFG.RELEASES_DIR, `${tag}.json`);
  let raw;
  try {
    raw = fs.readFileSync(localPath, CFG.ENCODING);
  } catch (error) {
    if (error?.code === CFG.ENOENT) return {state: RECEIPT_READ_STATE.ABSENT};
    throw new ReconcileError(
      CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE,
      `local receipt read failed for ${tag}: ${error.message}`,
      undefined,
      error,
    );
  }
  return {
    state: RECEIPT_READ_STATE.PRESENT,
    receipt: parseReceiptObjectJson(raw, CFG.ERR_LOCAL_RECEIPT_MALFORMED),
  };
}

function createLiveReceiptStore({
  root = process.cwd(), github, repository = null, runTool = runToolChecked, env = process.env,
} = {}) {
  const canonicalRepository = requireCanonicalRepository(
    repository || github?.repository || CFG.DEFAULT_REPO,
  );
  const qualifiedRepository = formatQualifiedGitHubRepo(canonicalRepository);
  return {
    async readRemoteReceipt(tag) {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      assertGhRepoMatchesCanonical(canonicalRepository, env);
      return readRemoteReleaseReceiptState(tag, github);
    },
    async readLocalReceipt(tag) {
      return readLocalReleaseReceiptState(root, tag);
    },
    async uploadRemoteReceipt(tag, receipt) {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      const ghEnv = buildCanonicalGhEnv(canonicalRepository, env);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), CFG.TMP_RECEIPT_PREFIX));
      const uploadPath = path.join(tmpDir, CFG.RECEIPT_ASSET);
      const body = `${JSON.stringify(receipt, null, CFG.INDENT)}${CFG.NL}`;
      try {
        fs.writeFileSync(uploadPath, body, CFG.ENCODING);
        runTool(CFG.GH_BIN, [
          CLI.RELEASE, CLI.UPLOAD, tag, CLI.REPO_OPT, qualifiedRepository, uploadPath,
        ], {env: ghEnv});
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    },
    async materializeLocal(tag, receipt) {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      const dir = path.join(root, CFG.RELEASES_DIR);
      fs.mkdirSync(dir, {recursive: true});
      const body = `${JSON.stringify(receipt, null, CFG.INDENT)}${CFG.NL}`;
      fs.writeFileSync(path.join(dir, `${tag}.json`), body, CFG.ENCODING);
    },
  };
}

function createLiveArtifactStore({
  repository = null, runTool = runToolChecked, env = process.env,
} = {}) {
  return {
    download({runId, artifactName, destDir, repository: requestRepository = repository}) {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      const canonical = requireCanonicalRepository(requestRepository);
      const ghEnv = buildCanonicalGhEnv(canonical, env);
      fs.mkdirSync(destDir, {recursive: true});
      const args = [
        CLI.RUN, CLI.DOWNLOAD, String(runId),
        CLI.REPO_OPT, formatQualifiedGitHubRepo(canonical),
        CLI.NAME_OPT, String(artifactName), CLI.DIR_OPT, destDir,
      ];
      try {
        runTool(CFG.GH_BIN, args, {env: ghEnv});
      } catch (error) {
        throw new CandidateBundleError(
          BUNDLE_ERROR.ARTIFACT_BYTES_UNAVAILABLE,
          `could not download candidate artifact ${artifactName} from run ${runId}: ${error.message}`,
        );
      }
      return {bundleDir: destDir};
    },
    loadAndVerify(opts) {
      refuseReleaseProbe(CFG.PROBE_ACTION, env);
      return verifyAndLoadCandidateBundle({...opts, env: opts?.env || env});
    },
  };
}

function createLivePublishAdapters({
  root = process.cwd(), remote = CFG.DEFAULT_REMOTE, repository = CFG.DEFAULT_REPO,
  npmOptions = {}, fetchImpl = globalThis.fetch, runTool = runToolChecked, env = process.env,
  gitExec = execGit,
} = {}) {
  const repo = requireCanonicalRepository(repository);
  const github = createLiveGitHubAdapter({repository: repo, fetchImpl, runTool, env});
  const npmEnv = mergeAdapterEnv(env, npmOptions?.env);
  return {
    releaseTags: createLiveReleaseTagsAdapter({root, remote, repository: repo, gitExec, env}),
    npm: createLiveNpmAdapter({fetchImpl, runTool, ...npmOptions, env: npmEnv}),
    docker: createLiveDockerAdapter({
      root, remote, repository: repo, fetchImpl, runTool, gitExec, env,
      username: env.DOCKERHUB_USERNAME || CFG.EMPTY, token: env.DOCKERHUB_TOKEN || CFG.EMPTY,
    }),
    github,
    receiptStore: createLiveReceiptStore({root, github, repository: repo, runTool, env}),
    artifactStore: createLiveArtifactStore({repository: repo, runTool, env}),
  };
}

export {
  createLiveArtifactStore, createLiveDockerAdapter, createLiveGitHubAdapter,
  createLiveNpmAdapter, createLivePublishAdapters, createLiveReceiptStore,
  createLiveReleaseTagsAdapter, readNpmRegistryMetadata, runLivePublishabilityChecks,
  runToolChecked,
};
