/**
 * Post-tag release identity authority for shared publication reconciliation.
 *
 * Binds canonical repository ownership (checked-out `package.json`, git remote
 * URL, options, and ambient `GH_REPO`), checked-out package version, durable
 * proof subjects (`release-full-v1` and `release-artifact-v1`), and the
 * remote-authoritative annotated tag + peeled commit + remote `main` ancestry.
 * Revalidates mutable remote tag facts at every mutation boundary so a moved,
 * deleted, replaced, off-main, or wrong-repository tag stops publication with
 * zero further writes.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  CANONICAL_PACKAGE_NAME,
  CHANNEL_OUTCOME,
  POST_TAG_OUTCOME,
  ReconcileError,
  hasMethod,
  parseSemver,
} from './channel-ordering.js';

const CFG = Object.freeze({
  ENCODING: 'utf8',
  EMPTY: '',
  NL: '\n',
  DOT_SEG: '.',
  DOTDOT_SEG: '..',
  PKG_JSON: 'package.json',
  GITHUB_HOST: 'github.com',
  GH_HOST_KEY: 'GH_HOST',
  GITHUB_HOST_KEY: 'GITHUB_HOST',
  GH_REPO_KEY: 'GH_REPO',
  TAG_PREFIX: 'v',
  REFS_TAGS: 'refs/tags/',
  REFS_HEADS_MAIN: 'refs/heads/main',
  PEELED_SUFFIX: '^{}',
  TAG_TYPE: 'tag',
  COMMIT_TYPE: 'commit',
  IDENTITY_REUSE_RESOLUTION: 'release-content-identity',
  INSPECT_RELEASE_TAG_METHOD: 'inspectReleaseTag',
  STATUS_NOT_ANCESTOR: 1,
});

const GITHUB_HOST = CFG.GITHUB_HOST;

const GIT_CMD = Object.freeze({
  REMOTE: 'remote',
  GET_URL: 'get-url',
  LS_REMOTE: 'ls-remote',
  TAGS: '--tags',
  REFS: '--refs',
  HEADS: '--heads',
  FETCH: 'fetch',
  QUIET: '--quiet',
  NO_TAGS: '--no-tags',
  CAT_FILE: 'cat-file',
  TYPE_FLAG: '-t',
  PRINT_FLAG: '-p',
  MERGE_BASE: 'merge-base',
  IS_ANCESTOR: '--is-ancestor',
  TAG_GLOB: 'v[0-9]*',
});

const TAG_INSPECTION_STATE = Object.freeze({
  ANNOTATED_ON_MAIN: 'ANNOTATED_ON_MAIN',
  ABSENT: 'ABSENT',
  LIGHTWEIGHT: 'LIGHTWEIGHT',
  OFF_MAIN: 'OFF_MAIN',
  REPOSITORY_MISMATCH: 'REPOSITORY_MISMATCH',
  UNAVAILABLE: 'UNAVAILABLE',
});

const PATTERNS = Object.freeze({
  FULL_SHA: /^[0-9a-f]{40}$/u,
  BARE_SLUG: /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u,
  QUALIFIED_GITHUB_SLUG: /^github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu,
  HTTPS_GITHUB: /^(?:git\+)?https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu,
  SSH_GITHUB: /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu,
  TRANSPORT_HTTPS_GITHUB: /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu,
  TRANSPORT_SSH_URL_GITHUB: /^ssh:\/\/git@github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu,
  TRANSPORT_SCP_GITHUB: /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu,
  LS_REMOTE_LINE: /^([0-9a-f]{40})\s+(\S+)$/u,
  REMOTE_TAG_REF_LINE: /^([0-9a-f]{40})\s+refs\/tags\/(.+)$/u,
  DOT_GIT_SUFFIX: /\.git$/u,
  TRAILING_SLASH: /\/$/u,
  HEADER_LINE: /^([a-z]+)\s+(.+)$/u,
});

const MSG = Object.freeze({
  INSPECT_METHOD_MISSING: 'releaseTags adapter missing inspectReleaseTag()',
  PACKAGE_JSON_UNREADABLE: 'checked-out package.json is missing or unreadable',
  PACKAGE_VERSION_INVALID: 'checked-out package.json version is missing or invalid SemVer 2.0.0',
  PACKAGE_REPO_INVALID: 'checked-out package.json repository is missing or not a GitHub owner/repo',
  REMOTE_MAIN_ABSENT: 'canonical remote refs/heads/main is absent or unreadable',
  TAG_HEADER_INVALID: 'remote annotated tag object header does not match peeled commit and tag name',
  TAG_NOT_TAG_OBJECT: 'remote tag object is not an annotated Git tag object',
});

function formatSlugPair(owner, repo) {
  if (owner === CFG.DOT_SEG || owner === CFG.DOTDOT_SEG ||
      repo === CFG.DOT_SEG || repo === CFG.DOTDOT_SEG) {
    return null;
  }
  return `${owner}/${repo}`;
}

/**
 * Parse a GitHub repository slug (`owner/repo`) from a slug, HTTPS/SSH URL,
 * or `package.json` repository object. Rejects non-GitHub hosts and local paths.
 * @param {string|{url?: string}|null|undefined} input
 * @return {string|null}
 */
function parseGitHubRepositorySlug(input) {
  const raw = typeof input === 'string' ?
    input.trim() :
    (input && typeof input.url === 'string' ? input.url.trim() : CFG.EMPTY);
  if (!raw) return null;
  const httpsMatch = PATTERNS.HTTPS_GITHUB.exec(raw);
  if (httpsMatch) return formatSlugPair(httpsMatch[1], httpsMatch[2]);
  const sshMatch = PATTERNS.SSH_GITHUB.exec(raw);
  if (sshMatch) return formatSlugPair(sshMatch[1], sshMatch[2]);
  const stripped = raw.replace(PATTERNS.TRAILING_SLASH, CFG.EMPTY)
    .replace(PATTERNS.DOT_GIT_SUFFIX, CFG.EMPTY);
  const bareMatch = PATTERNS.BARE_SLUG.exec(stripped);
  return bareMatch ? formatSlugPair(bareMatch[1], bareMatch[2]) : null;
}

/**
 * Parse a strict Git remote transport URL pointing at real `github.com`
 * (`https://github.com/owner/repo`, `ssh://git@github.com/owner/repo`, or
 * `git@github.com:owner/repo`). Rejects bare slugs, filesystem paths,
 * `file://` URLs, and non-`github.com` hosts.
 * @param {string|null|undefined} url
 * @return {string|null}
 */
function parseGitHubTransportUrl(url) {
  const raw = typeof url === 'string' ? url.trim() : CFG.EMPTY;
  if (!raw) return null;
  const match = PATTERNS.TRANSPORT_HTTPS_GITHUB.exec(raw) ||
    PATTERNS.TRANSPORT_SSH_URL_GITHUB.exec(raw) ||
    PATTERNS.TRANSPORT_SCP_GITHUB.exec(raw);
  return match ? formatSlugPair(match[1], match[2]) : null;
}

function formatQualifiedGitHubRepo(canonicalRepository) {
  const slug = parseGitHubRepositorySlug(canonicalRepository);
  if (!slug) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.REPOSITORY_MISMATCH,
      `invalid canonical GitHub repository slug: ${String(canonicalRepository)}`,
    );
  }
  return `${GITHUB_HOST}/${slug}`;
}

function parseAmbientGhRepoTarget(raw) {
  const transport = parseGitHubTransportUrl(raw);
  if (transport) return transport;
  const qualified = PATTERNS.QUALIFIED_GITHUB_SLUG.exec(raw);
  if (qualified) return formatSlugPair(qualified[1], qualified[2]);
  const bare = PATTERNS.BARE_SLUG.exec(raw);
  return bare ? formatSlugPair(bare[1], bare[2]) : null;
}

function assertGhHostMatchesCanonical(env = process.env) {
  for (const key of [CFG.GH_HOST_KEY, CFG.GITHUB_HOST_KEY]) {
    const raw = typeof env?.[key] === 'string' ? env[key].trim() : CFG.EMPTY;
    if (raw && raw.toLowerCase() !== GITHUB_HOST) {
      throw new ReconcileError(
        POST_TAG_OUTCOME.REPOSITORY_MISMATCH,
        `ambient ${key} (${raw}) does not match canonical host ${GITHUB_HOST}`,
      );
    }
  }
}

/**
 * Refuse if ambient `GH_HOST`, `GITHUB_HOST`, or `GH_REPO` points at a
 * different host or repository than the canonical publication target.
 * @param {string} canonicalRepository
 * @param {Object} [env]
 */
function assertGhRepoMatchesCanonical(canonicalRepository, env = process.env) {
  assertGhHostMatchesCanonical(env);
  const ambient = typeof env?.[CFG.GH_REPO_KEY] === 'string' ?
    env[CFG.GH_REPO_KEY].trim() : CFG.EMPTY;
  if (!ambient) return;
  const parsed = parseAmbientGhRepoTarget(ambient);
  if (!parsed || parsed !== canonicalRepository) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.REPOSITORY_MISMATCH,
      `ambient GH_REPO (${ambient}) does not match canonical repository ${canonicalRepository}`,
    );
  }
}

function buildCanonicalGhEnv(canonicalRepository, env = process.env) {
  if (canonicalRepository) assertGhRepoMatchesCanonical(canonicalRepository, env);
  else assertGhHostMatchesCanonical(env);
  return {...(env || {}), [CFG.GH_HOST_KEY]: GITHUB_HOST};
}

function assertRequestedRepoMatches(optionsRepository, canonicalRepository) {
  if (optionsRepository === undefined || optionsRepository === null) return;
  const requested = parseGitHubRepositorySlug(optionsRepository);
  if (!requested || requested !== canonicalRepository) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.REPOSITORY_MISMATCH,
      `requested repository "${String(optionsRepository)}" disagrees with ` +
        `checked-out package.json repository "${canonicalRepository}"`,
    );
  }
}

function assertPackageNameBinding(packageName, optionsPackageName) {
  if (packageName !== CANONICAL_PACKAGE_NAME) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.PACKAGE_NAME_MISMATCH,
      `checked-out package.json name "${packageName}" must equal "${CANONICAL_PACKAGE_NAME}"`,
    );
  }
  if (optionsPackageName !== undefined && optionsPackageName !== null) {
    const requested = typeof optionsPackageName === 'string' ?
      optionsPackageName.trim() : CFG.EMPTY;
    if (requested !== CANONICAL_PACKAGE_NAME || requested !== packageName) {
      throw new ReconcileError(
        POST_TAG_OUTCOME.PACKAGE_NAME_MISMATCH,
        `requested packageName "${String(optionsPackageName)}" disagrees with ` +
          `canonical package "${CANONICAL_PACKAGE_NAME}"`,
      );
    }
  }
}

function readCheckedOutPackageBinding(
  root, optionsRepository = undefined, optionsPackageName = undefined,
) {
  const pkgPath = path.join(root, CFG.PKG_JSON);
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, CFG.ENCODING));
  } catch (error) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.PACKAGE_VERSION_MISMATCH,
      `${MSG.PACKAGE_JSON_UNREADABLE}: ${error.message}`,
    );
  }
  const packageName = typeof pkg?.name === 'string' ? pkg.name.trim() : CFG.EMPTY;
  assertPackageNameBinding(packageName, optionsPackageName);
  const packageVersion = typeof pkg?.version === 'string' ? pkg.version.trim() : CFG.EMPTY;
  if (!parseSemver(packageVersion)) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.PACKAGE_VERSION_MISMATCH,
      `${MSG.PACKAGE_VERSION_INVALID}: "${packageVersion}"`,
    );
  }
  const canonicalRepository = parseGitHubRepositorySlug(pkg?.repository);
  if (!canonicalRepository) {
    throw new ReconcileError(POST_TAG_OUTCOME.REPOSITORY_MISMATCH, MSG.PACKAGE_REPO_INVALID);
  }
  assertRequestedRepoMatches(optionsRepository, canonicalRepository);
  return {canonicalRepository, packageVersion, packageName};
}

function assertFullProofSubject(proofs, expectedSha) {
  if (proofs.releaseFullSubjectSha !== expectedSha) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.PROOF_SUBJECT_MISMATCH,
      `release-full-v1 subjectSha (${String(proofs.releaseFullSubjectSha)}) ` +
        `does not match requested sha ${expectedSha}`,
    );
  }
  if (proofs.releaseFullResolution !== CFG.IDENTITY_REUSE_RESOLUTION &&
      proofs.releaseFullProvenBy && proofs.releaseFullProvenBy !== expectedSha) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.PROOF_SUBJECT_MISMATCH,
      `release-full-v1 provenBy (${String(proofs.releaseFullProvenBy)}) ` +
        `does not match requested sha ${expectedSha}`,
    );
  }
}

function assertArtifactProofSubject(proofs, expectedSha) {
  const artifactSummarySha = proofs.artifactReceipt?.execution?.summary?.sha;
  const artifactReceiptSha = proofs.artifactReceipt?.subjectSha;
  const mismatch = proofs.releaseArtifactResolution === CFG.IDENTITY_REUSE_RESOLUTION ||
    proofs.releaseArtifactSubjectSha !== expectedSha ||
    artifactReceiptSha !== expectedSha ||
    artifactSummarySha !== expectedSha;
  if (mismatch) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.PROOF_SUBJECT_MISMATCH,
      `release-artifact-v1 subject (${String(proofs.releaseArtifactSubjectSha)}, ` +
        `receipt=${String(artifactReceiptSha)}, summary=${String(artifactSummarySha)}) ` +
        `does not match requested sha ${expectedSha}`,
    );
  }
}

function assertProofSubjectsMatch({proofs, expectedSha}) {
  if (!proofs || !PATTERNS.FULL_SHA.test(String(expectedSha || CFG.EMPTY))) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.PROOF_SUBJECT_MISMATCH,
      `invalid expectedSha for proof binding: ${String(expectedSha)}`,
    );
  }
  assertFullProofSubject(proofs, expectedSha);
  assertArtifactProofSubject(proofs, expectedSha);
}

function runGitText(gitExec, args, cwd) {
  return gitExec(args, {cwd}).toString(CFG.ENCODING).trim();
}

function readRemoteUrl(gitExec, remote, root) {
  try {
    return {ok: true, url: runGitText(gitExec, [GIT_CMD.REMOTE, GIT_CMD.GET_URL, remote], root)};
  } catch (error) {
    return {ok: false, detail: `git remote get-url ${remote} failed: ${error.message}`};
  }
}

function verifyRemoteMatchesRepository({root, remote, repository, gitExec}) {
  const canonical = parseGitHubRepositorySlug(repository);
  const remoteUrl = canonical ? readRemoteUrl(gitExec, remote, root) : null;
  const actual = remoteUrl?.ok ? parseGitHubTransportUrl(remoteUrl.url) : null;
  if (!canonical) {
    return {
      ok: false,
      state: TAG_INSPECTION_STATE.REPOSITORY_MISMATCH,
      actualRepository: null,
      detail: `invalid canonical repository: ${String(repository)}`,
    };
  } else if (!remoteUrl.ok) {
    return {
      ok: false,
      state: TAG_INSPECTION_STATE.UNAVAILABLE,
      actualRepository: null,
      detail: remoteUrl.detail,
    };
  } else if (!actual || actual !== canonical) {
    return {
      ok: false,
      state: TAG_INSPECTION_STATE.REPOSITORY_MISMATCH,
      actualRepository: actual || remoteUrl.url,
      detail: `git remote "${remote}" targets "${remoteUrl.url}" (expected ${canonical})`,
    };
  } else {
    return {ok: true, repository: canonical};
  }
}

function collectRemoteTagRefs(raw, tag) {
  const directRef = `${CFG.REFS_TAGS}${tag}`;
  const peeledRef = `${directRef}${CFG.PEELED_SUFFIX}`;
  let directSha = null;
  let peeledSha = null;
  const lines = String(raw || CFG.EMPTY).split(CFG.NL).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const match = PATTERNS.LS_REMOTE_LINE.exec(line);
    if (!match) {
      return {ok: false, detail: `malformed git ls-remote line for ${tag}: ${line}`};
    }
    const [, sha, ref] = match;
    if (ref === directRef) directSha = sha;
    else if (ref === peeledRef) peeledSha = sha;
  }
  return {ok: true, directSha, peeledSha};
}

function parseRemoteTagLsOutput(raw, tag) {
  const refs = collectRemoteTagRefs(raw, tag);
  if (!refs.ok) {
    return {state: TAG_INSPECTION_STATE.UNAVAILABLE, detail: refs.detail};
  } else if (!refs.directSha && !refs.peeledSha) {
    return {state: TAG_INSPECTION_STATE.ABSENT, detail: `remote tag ${tag} is absent`};
  } else if (refs.directSha && !refs.peeledSha) {
    return {
      state: TAG_INSPECTION_STATE.LIGHTWEIGHT,
      tagObjectSha: refs.directSha,
      detail: `remote tag ${tag} is lightweight (no peeled commit entry)`,
    };
  } else if (!refs.directSha) {
    return {
      state: TAG_INSPECTION_STATE.UNAVAILABLE,
      detail: `remote tag ${tag} returned peeled ref without tag object ref`,
    };
  } else {
    return {
      state: TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN,
      tagObjectSha: refs.directSha,
      peeledCommitSha: refs.peeledSha,
    };
  }
}

function parseTagObjectHeaders(rawTagText) {
  const headers = {};
  for (const line of String(rawTagText || CFG.EMPTY).split(CFG.NL)) {
    if (line.length === 0) break;
    const match = PATTERNS.HEADER_LINE.exec(line);
    if (match && !Object.hasOwn(headers, match[1])) {
      headers[match[1]] = match[2].trim();
    }
  }
  return headers;
}

function readObjectTypeOrFetch({root, remote, ref, objectSha, gitExec}) {
  const catTypeArgs = [GIT_CMD.CAT_FILE, GIT_CMD.TYPE_FLAG, objectSha];
  try {
    return {ok: true, type: runGitText(gitExec, catTypeArgs, root)};
  } catch {
    try {
      gitExec([GIT_CMD.FETCH, GIT_CMD.QUIET, GIT_CMD.NO_TAGS, remote, ref], {cwd: root});
      return {ok: true, type: runGitText(gitExec, catTypeArgs, root)};
    } catch (fetchError) {
      return {ok: false, detail: `failed to fetch ${ref} (${objectSha}): ${fetchError.message}`};
    }
  }
}

function readPrintedTagObject(gitExec, directSha, root) {
  try {
    const text = runGitText(gitExec, [GIT_CMD.CAT_FILE, GIT_CMD.PRINT_FLAG, directSha], root);
    return {ok: true, text};
  } catch (error) {
    return {ok: false, detail: `cat-file -p failed: ${error.message}`};
  }
}

function verifyAnnotatedTagObject({root, remote, tag, directSha, peeledSha, gitExec}) {
  const typeResult = readObjectTypeOrFetch({
    root, remote, ref: `${CFG.REFS_TAGS}${tag}`, objectSha: directSha, gitExec,
  });
  const printed = typeResult.ok && typeResult.type === CFG.TAG_TYPE ?
    readPrintedTagObject(gitExec, directSha, root) : null;
  const headers = printed?.ok ? parseTagObjectHeaders(printed.text) : null;
  if (!typeResult.ok) {
    return {state: TAG_INSPECTION_STATE.UNAVAILABLE, detail: typeResult.detail};
  } else if (typeResult.type === CFG.COMMIT_TYPE) {
    return {
      state: TAG_INSPECTION_STATE.LIGHTWEIGHT,
      tagObjectSha: directSha,
      detail: `remote tag ${tag} points directly to commit ${directSha}`,
    };
  } else if (typeResult.type !== CFG.TAG_TYPE) {
    return {
      state: TAG_INSPECTION_STATE.UNAVAILABLE,
      detail: `${MSG.TAG_NOT_TAG_OBJECT} (got ${typeResult.type})`,
    };
  } else if (!printed.ok) {
    return {state: TAG_INSPECTION_STATE.UNAVAILABLE, detail: printed.detail};
  } else if (headers.object !== peeledSha || headers.type !== CFG.COMMIT_TYPE ||
      headers.tag !== tag) {
    return {
      state: TAG_INSPECTION_STATE.UNAVAILABLE,
      detail: `${MSG.TAG_HEADER_INVALID}: object=${String(headers.object)} ` +
        `type=${String(headers.type)} tag=${String(headers.tag)}`,
    };
  } else {
    return {state: TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN};
  }
}

function parseRemoteMainSha(raw) {
  const lines = String(raw || CFG.EMPTY).split(CFG.NL).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const match = PATTERNS.LS_REMOTE_LINE.exec(line);
    if (!match) return null;
    if (match[2] === CFG.REFS_HEADS_MAIN) return match[1];
  }
  return null;
}

function readRemoteMainSha(gitExec, remote, root) {
  try {
    const rawHeads = runGitText(
      gitExec, [GIT_CMD.LS_REMOTE, GIT_CMD.HEADS, remote, CFG.REFS_HEADS_MAIN], root,
    );
    const sha = parseRemoteMainSha(rawHeads);
    return sha ? {ok: true, sha} : {ok: false, detail: MSG.REMOTE_MAIN_ABSENT};
  } catch (error) {
    return {ok: false, detail: `ls-remote main failed: ${error.message}`};
  }
}

function checkAncestryAgainstMain({root, remote, peeledSha, remoteMainSha, gitExec}) {
  try {
    gitExec([GIT_CMD.MERGE_BASE, GIT_CMD.IS_ANCESTOR, peeledSha, remoteMainSha], {cwd: root});
    return {state: TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN, remoteMainSha};
  } catch (error) {
    if (error?.status === CFG.STATUS_NOT_ANCESTOR) {
      return {
        state: TAG_INSPECTION_STATE.OFF_MAIN,
        remoteMainSha,
        detail: `peeled commit ${peeledSha} is not an ancestor of ${remote}/main (${remoteMainSha})`,
      };
    }
    return {
      state: TAG_INSPECTION_STATE.UNAVAILABLE,
      detail: `merge-base --is-ancestor failed: ${error.message}`,
    };
  }
}

function verifyCommitOnRemoteMain({root, remote, peeledSha, gitExec}) {
  const remoteMain = readRemoteMainSha(gitExec, remote, root);
  const mainObj = remoteMain.ok ?
    readObjectTypeOrFetch({
      root, remote, ref: CFG.REFS_HEADS_MAIN, objectSha: remoteMain.sha, gitExec,
    }) : null;
  if (!remoteMain.ok) {
    return {state: TAG_INSPECTION_STATE.UNAVAILABLE, detail: remoteMain.detail};
  } else if (!mainObj.ok || mainObj.type !== CFG.COMMIT_TYPE) {
    return {
      state: TAG_INSPECTION_STATE.UNAVAILABLE,
      detail: mainObj.detail || `remote main ${remoteMain.sha} is not a commit`,
    };
  } else {
    return checkAncestryAgainstMain({
      root, remote, peeledSha, remoteMainSha: remoteMain.sha, gitExec,
    });
  }
}

/**
 * Live remote-authoritative tag inspection: verifies remote repository URL,
 * queries `ls-remote` for exact annotated tag + peeled commit (never satisfied
 * by local-only tags), verifies the Git tag object headers, and checks
 * ancestry against canonical remote `main`.
 */
function inspectRemoteReleaseTagLive({root, remote, tag, repository, gitExec}) {
  const remoteCheck = verifyRemoteMatchesRepository({root, remote, repository, gitExec});
  if (!remoteCheck.ok) {
    return {
      state: remoteCheck.state,
      tag,
      repository: remoteCheck.actualRepository,
      detail: remoteCheck.detail,
    };
  }
  let lsRemoteRaw;
  try {
    lsRemoteRaw = runGitText(
      gitExec,
      [GIT_CMD.LS_REMOTE, GIT_CMD.TAGS, remote, `${CFG.REFS_TAGS}${tag}`,
        `${CFG.REFS_TAGS}${tag}${CFG.PEELED_SUFFIX}`],
      root,
    );
  } catch (error) {
    return {
      state: TAG_INSPECTION_STATE.UNAVAILABLE,
      tag,
      repository: remoteCheck.repository,
      detail: `git ls-remote failed for ${tag}: ${error.message}`,
    };
  }
  const parsed = parseRemoteTagLsOutput(lsRemoteRaw, tag);
  if (parsed.state !== TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN) {
    return {...parsed, tag, repository: remoteCheck.repository};
  }
  const tagObj = verifyAnnotatedTagObject({
    root, remote, tag, directSha: parsed.tagObjectSha, peeledSha: parsed.peeledCommitSha, gitExec,
  });
  if (tagObj.state !== TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN) {
    return {...tagObj, tag, repository: remoteCheck.repository};
  }
  const mainCheck = verifyCommitOnRemoteMain({
    root, remote, peeledSha: parsed.peeledCommitSha, gitExec,
  });
  if (mainCheck.state !== TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN) {
    return {
      ...mainCheck,
      tag,
      repository: remoteCheck.repository,
      tagObjectSha: parsed.tagObjectSha,
      peeledCommitSha: parsed.peeledCommitSha,
    };
  }
  return {
    state: TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN,
    tag,
    repository: remoteCheck.repository,
    tagObjectSha: parsed.tagObjectSha,
    peeledCommitSha: parsed.peeledCommitSha,
    remoteMainSha: mainCheck.remoteMainSha,
  };
}

/**
 * Read canonical remote release tags (`v[0-9]*`) after verifying the remote URL
 * targets the canonical repository. Never includes local-only tags.
 */
function readCanonicalRemoteReleaseTags({root, remote, repository, gitExec}) {
  if (repository) {
    const remoteCheck = verifyRemoteMatchesRepository({root, remote, repository, gitExec});
    if (!remoteCheck.ok) {
      const code = remoteCheck.state === TAG_INSPECTION_STATE.REPOSITORY_MISMATCH ?
        POST_TAG_OUTCOME.REPOSITORY_MISMATCH :
        CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE;
      throw new ReconcileError(code, remoteCheck.detail);
    }
  }
  const raw = gitExec(
    [GIT_CMD.LS_REMOTE, GIT_CMD.TAGS, GIT_CMD.REFS, remote, GIT_CMD.TAG_GLOB],
    {cwd: root},
  ).toString(CFG.ENCODING);
  const tags = [];
  for (const line of String(raw || CFG.EMPTY).split(CFG.NL)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = PATTERNS.REMOTE_TAG_REF_LINE.exec(trimmed);
    if (!match) {
      throw new ReconcileError(
        CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE,
        `malformed git ls-remote tag line: ${trimmed}`,
      );
    }
    tags.push(match[2]);
  }
  return [...new Set(tags)];
}

function hasCompleteAnnotatedPayload(inspected) {
  return inspected.state === TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN &&
    PATTERNS.FULL_SHA.test(String(inspected.tagObjectSha || CFG.EMPTY)) &&
    PATTERNS.FULL_SHA.test(String(inspected.peeledCommitSha || CFG.EMPTY)) &&
    PATTERNS.FULL_SHA.test(String(inspected.remoteMainSha || CFG.EMPTY));
}

function tagMovedSinceBaseline(inspected, baseline) {
  return Boolean(baseline) && (
    inspected.tagObjectSha !== baseline.tagObjectSha ||
    inspected.peeledCommitSha !== baseline.peeledCommitSha ||
    inspected.repository !== baseline.repository
  );
}

function evaluateNonAnnotatedTagState(inspected, candidate) {
  if (inspected.state === TAG_INSPECTION_STATE.REPOSITORY_MISMATCH ||
      inspected.repository !== candidate.repository) {
    return {
      ok: false,
      code: POST_TAG_OUTCOME.REPOSITORY_MISMATCH,
      message: inspected.detail ||
        `remote tag repository "${String(inspected.repository)}" disagrees with ` +
        `canonical repository "${candidate.repository}"`,
    };
  } else if (inspected.state === TAG_INSPECTION_STATE.ABSENT) {
    return {
      ok: false,
      code: POST_TAG_OUTCOME.TAG_IDENTITY_ABSENT,
      message: inspected.detail || `canonical remote tag ${candidate.tag} is absent`,
    };
  } else if (inspected.state === TAG_INSPECTION_STATE.LIGHTWEIGHT) {
    return {
      ok: false,
      code: POST_TAG_OUTCOME.TAG_IDENTITY_NOT_ANNOTATED,
      message: inspected.detail || `canonical remote tag ${candidate.tag} is not an annotated tag`,
    };
  } else if (inspected.state === TAG_INSPECTION_STATE.OFF_MAIN) {
    return {
      ok: false,
      code: POST_TAG_OUTCOME.TAG_IDENTITY_OFF_MAIN,
      message: inspected.detail ||
        `canonical remote tag ${candidate.tag} target is not on remote main`,
    };
  } else {
    return {
      ok: false,
      code: POST_TAG_OUTCOME.TAG_IDENTITY_UNAVAILABLE,
      message: `incomplete remote tag inspection payload for ${candidate.tag}`,
    };
  }
}

function evaluateTagInspectionVerdict(inspected, candidate, expectedSha, baseline) {
  if (!inspected || typeof inspected !== 'object' ||
      inspected.state === TAG_INSPECTION_STATE.UNAVAILABLE) {
    return {
      ok: false,
      code: POST_TAG_OUTCOME.TAG_IDENTITY_UNAVAILABLE,
      message: inspected?.detail || `remote tag ${candidate.tag} inspection unavailable`,
    };
  } else if (inspected.state !== TAG_INSPECTION_STATE.ANNOTATED_ON_MAIN ||
      inspected.repository !== candidate.repository ||
      !hasCompleteAnnotatedPayload(inspected)) {
    return evaluateNonAnnotatedTagState(inspected, candidate);
  } else if (tagMovedSinceBaseline(inspected, baseline)) {
    return {
      ok: false,
      code: POST_TAG_OUTCOME.TAG_IDENTITY_MOVED,
      message: `remote tag ${candidate.tag} moved between publication boundaries ` +
        `(tagObject ${baseline.tagObjectSha} -> ${inspected.tagObjectSha}, ` +
        `commit ${baseline.peeledCommitSha} -> ${inspected.peeledCommitSha})`,
    };
  } else if (inspected.peeledCommitSha !== expectedSha) {
    return {
      ok: false,
      code: POST_TAG_OUTCOME.TAG_IDENTITY_MISMATCH,
      message: `remote tag ${candidate.tag} peels to ${inspected.peeledCommitSha}, ` +
        `expected ${expectedSha}`,
    };
  } else {
    return {ok: true};
  }
}

/**
 * Verify all post-tag publication identity facts in Phase 0 and revalidate
 * mutable remote tag identity at each mutation boundary.
 */
async function verifyPostTagIdentity({
  candidate, expectedSha, authorizedVersion, checkedOutPackage, proofs,
  releaseTags, baseline = null, env = process.env,
}) {
  assertGhRepoMatchesCanonical(candidate.repository, env);
  if (!baseline) {
    assertPackageNameBinding(checkedOutPackage.packageName, candidate.packageName);
    if (checkedOutPackage.canonicalRepository !== candidate.repository) {
      throw new ReconcileError(
        POST_TAG_OUTCOME.REPOSITORY_MISMATCH,
        `candidate repository ${candidate.repository} disagrees with checked-out ` +
          `package.json repository ${checkedOutPackage.canonicalRepository}`,
      );
    }
    if (checkedOutPackage.packageVersion !== candidate.version) {
      throw new ReconcileError(
        POST_TAG_OUTCOME.PACKAGE_VERSION_MISMATCH,
        `checked-out package.json version ${checkedOutPackage.packageVersion} ` +
          `disagrees with candidate version ${candidate.version}`,
      );
    }
    if (authorizedVersion && checkedOutPackage.packageVersion !== authorizedVersion) {
      throw new ReconcileError(
        POST_TAG_OUTCOME.PACKAGE_VERSION_MISMATCH,
        `checked-out package.json version ${checkedOutPackage.packageVersion} ` +
          `disagrees with authorized version ${authorizedVersion}`,
      );
    }
    assertProofSubjectsMatch({proofs, expectedSha});
  }
  if (!hasMethod(releaseTags, CFG.INSPECT_RELEASE_TAG_METHOD)) {
    throw new ReconcileError(
      POST_TAG_OUTCOME.TAG_IDENTITY_UNAVAILABLE,
      MSG.INSPECT_METHOD_MISSING,
    );
  }
  let inspected;
  try {
    inspected = await releaseTags.inspectReleaseTag({
      tag: candidate.tag,
      expectedSha,
      repository: candidate.repository,
    });
  } catch (error) {
    if (error instanceof ReconcileError) throw error;
    throw new ReconcileError(
      POST_TAG_OUTCOME.TAG_IDENTITY_UNAVAILABLE,
      `remote tag ${candidate.tag} inspection failed: ${error.message}`,
      undefined,
      error,
    );
  }
  const verdict = evaluateTagInspectionVerdict(inspected, candidate, expectedSha, baseline);
  if (!verdict.ok) throw new ReconcileError(verdict.code, verdict.message, {inspected, baseline});
  return {
    tag: candidate.tag,
    repository: inspected.repository,
    tagObjectSha: inspected.tagObjectSha,
    peeledCommitSha: inspected.peeledCommitSha,
    remoteMainSha: inspected.remoteMainSha,
  };
}

export {
  GITHUB_HOST,
  TAG_INSPECTION_STATE,
  assertGhRepoMatchesCanonical,
  assertProofSubjectsMatch,
  buildCanonicalGhEnv,
  formatQualifiedGitHubRepo,
  inspectRemoteReleaseTagLive,
  parseGitHubRepositorySlug,
  parseGitHubTransportUrl,
  parseRemoteTagLsOutput,
  parseTagObjectHeaders,
  readCanonicalRemoteReleaseTags,
  readCheckedOutPackageBinding,
  verifyPostTagIdentity,
  verifyRemoteMatchesRepository,
};
