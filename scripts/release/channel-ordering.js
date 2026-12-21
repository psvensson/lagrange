/**
 * Pure zero-dependency release channel ordering and SemVer 2.0.0 authority.
 *
 * Evaluates a candidate version against all five live release authorities
 * (git release tags, npm `dist-tags.latest`, npm `versions`, Docker `:latest`,
 * and GitHub `latest` release, plus npm `dist-tags.next` for prereleases).
 * Fails closed on unreadable/malformed channel state (`CHANNEL_STATE_UNKNOWN`),
 * contradictory channel state (`CHANNEL_STATE_CONFLICT`), or a candidate
 * older than any higher published head (`STALE_RELEASE_VERSION`).
 */

const CFG = Object.freeze({
  EMPTY: '',
  NL: '\n',
  DOT: '.',
  TAG_PREFIX: 'v',
  CANONICAL_PACKAGE_NAME: 'lagrange-server',
  DIST_TAGS_KEY: 'dist-tags',
  OCI_VERSION_LABEL: 'org.opencontainers.image.version',
  ERR_MANIFEST_INVALID: 'PACKAGE_MANIFEST_INVALID',
  ERR_NAME: 'ReconcileError',
  COMMA_SPACE: ', ',
  NONE: 'none',
});

const RELEASE_CHANNEL = Object.freeze({
  RELEASE: 'release',
  PRERELEASE: 'prerelease',
});

const DIST_TAG = Object.freeze({
  LATEST: 'latest',
  NEXT: 'next',
});

const ORDERING_OUTCOME = Object.freeze({
  STALE_RELEASE_VERSION: 'STALE_RELEASE_VERSION',
  CHANNEL_STATE_UNKNOWN: 'CHANNEL_STATE_UNKNOWN',
  CHANNEL_STATE_CONFLICT: 'CHANNEL_STATE_CONFLICT',
});

const CHANNEL_STATE = Object.freeze({
  ABSENT: 'ABSENT',
  MATCHES_CANDIDATE: 'MATCHES_CANDIDATE',
  CONFLICT: 'CONFLICT',
  UNAVAILABLE: 'UNAVAILABLE',
});

const CHANNEL_OUTCOME = Object.freeze({
  PUBLISHED_COMPLETE: 'PUBLISHED_COMPLETE',
  ALREADY_PUBLISHED_COMPLETE: 'ALREADY_PUBLISHED_COMPLETE',
  ALREADY_PUBLISHED_MATCH: 'ALREADY_PUBLISHED_MATCH',
  PUBLISHED_MATCH: 'PUBLISHED_MATCH',
  PUBLISHED_MATCH_AFTER_AMBIGUOUS_RESPONSE: 'PUBLISHED_MATCH_AFTER_AMBIGUOUS_RESPONSE',
  PUBLISHED_CHANNEL_PENDING: 'PUBLISHED_CHANNEL_PENDING',
  PUBLISH_FAILED: 'PUBLISH_FAILED',
  AUTH_UNAVAILABLE: 'AUTH_UNAVAILABLE',
  OWNERSHIP_DENIED: 'OWNERSHIP_DENIED',
  OCCUPIED_FOREIGN: 'OCCUPIED_FOREIGN',
  VERSION_CONTENT_CONFLICT: 'VERSION_CONTENT_CONFLICT',
  VERSION_COMMIT_CONFLICT: 'VERSION_COMMIT_CONFLICT',
  NPM_PROVENANCE_MISSING: 'NPM_PROVENANCE_MISSING',
  DOCKER_TAG_CONFLICT: 'DOCKER_TAG_CONFLICT',
  DOCKER_PUSH_FAILED: 'DOCKER_PUSH_FAILED',
  GITHUB_RELEASE_ASSET_CONFLICT: 'GITHUB_RELEASE_ASSET_CONFLICT',
  GITHUB_RELEASE_COMMIT_CONFLICT: 'GITHUB_RELEASE_COMMIT_CONFLICT',
  GITHUB_RELEASE_FAILED: 'GITHUB_RELEASE_FAILED',
  RECEIPT_CONFLICT: 'RECEIPT_CONFLICT',
  RECEIPT_UPLOAD_FAILED: 'RECEIPT_UPLOAD_FAILED',
  FINAL_CHANNEL_DRIFT: 'FINAL_CHANNEL_DRIFT',
  AUTHORIZATION_REFUSED: 'AUTHORIZATION_REFUSED',
  INVALID_CLI_ARGUMENT: 'INVALID_CLI_ARGUMENT',
  PROOF_UNPROVEN: 'PROOF_UNPROVEN',
  CHANNEL_UNAVAILABLE: 'CHANNEL_UNAVAILABLE',
});

const POST_TAG_OUTCOME = Object.freeze({
  REPOSITORY_MISMATCH: 'REPOSITORY_MISMATCH',
  PACKAGE_NAME_MISMATCH: 'PACKAGE_NAME_MISMATCH',
  PACKAGE_VERSION_MISMATCH: 'PACKAGE_VERSION_MISMATCH',
  PROOF_SUBJECT_MISMATCH: 'PROOF_SUBJECT_MISMATCH',
  TAG_IDENTITY_ABSENT: 'TAG_IDENTITY_ABSENT',
  TAG_IDENTITY_NOT_ANNOTATED: 'TAG_IDENTITY_NOT_ANNOTATED',
  TAG_IDENTITY_MISMATCH: 'TAG_IDENTITY_MISMATCH',
  TAG_IDENTITY_OFF_MAIN: 'TAG_IDENTITY_OFF_MAIN',
  TAG_IDENTITY_MOVED: 'TAG_IDENTITY_MOVED',
  TAG_IDENTITY_UNAVAILABLE: 'TAG_IDENTITY_UNAVAILABLE',
});

const RECEIPT_READ_STATE = Object.freeze({
  ABSENT: 'ABSENT',
  PRESENT: 'PRESENT',
});

class ReconcileError extends Error {
  constructor(code, message, details = undefined, cause = undefined) {
    super(message, cause !== undefined ? {cause} : undefined);
    this.name = CFG.ERR_NAME;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const CANONICAL_PACKAGE_NAME = CFG.CANONICAL_PACKAGE_NAME;

const RECEIPT_CHANNELS = Object.freeze(['npm', 'docker', 'helm', 'github']);

const DETERMINISTIC_NPM_CODES = new Set([
  CHANNEL_OUTCOME.AUTH_UNAVAILABLE,
  CHANNEL_OUTCOME.OWNERSHIP_DENIED,
]);

const AUTHORITY = Object.freeze({
  GIT_TAGS: 'git tags',
  NPM_LATEST: 'npm dist-tags.latest',
  NPM_VERSIONS: 'npm versions',
  NPM_NEXT: 'npm dist-tags.next',
  DOCKER_LATEST: 'Docker :latest',
  GITHUB_LATEST: 'GitHub latest release',
});

const PATTERNS = Object.freeze({
  SEMVER_CORE: /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/u,
  PRE_IDENT: /^[0-9A-Za-z-]+$/u,
  DIGITS_ONLY: /^\d+$/u,
  LEADING_ZERO_DIGITS: /^0\d+$/u,
  GIT_PLUS_PREFIX: /^git\+/u,
  DOT_GIT_SUFFIX: /\.git$/u,
  TRAILING_SLASH: /\/$/u,
  AUTH_ERR: /ENEEDAUTH|E401|Unable to authenticate/iu,
  OWNERSHIP_ERR: /E403|forbidden|permission/iu,
  GH_CLI_PREFIX: /^gh\s+[^\n]*?\bexited\s+\d+:\s*/u,
  GH_CLI_EMPTY: /^gh\s+[^\n]*?\bexited\s+\d+\s*$/u,
  SHA256_DIGEST: /^sha256:[0-9a-f]{64}$/u,
});

const GH_NOT_FOUND_PATTERNS = Object.freeze([
  /\brelease not found\b/iu,
  /\bHTTP\s+404\b/iu,
  /\b404\s+Not\s+Found\b/iu,
  /"status"\s*:\s*"?404"?/u,
  /\bNot\s+Found\s*\(HTTP\s+404\)/iu,
]);

const GH_ARTIFACT_NOT_FOUND_PATTERNS = Object.freeze([
  ...GH_NOT_FOUND_PATTERNS,
  /\bno valid artifacts found\b/iu,
  /\bcould not find artifact\b/iu,
]);

const MSG = Object.freeze({
  INVALID_SEMVER_COMPARE: 'compareSemver requires valid SemVer 2.0.0 strings',
  INVALID_CANDIDATE_VERSION: 'candidate version is missing or invalid SemVer 2.0.0',
  CANDIDATE_PRERELEASE_CONFLICT: 'candidate prerelease flag disagrees with candidate version',
  GIT_TAGS_UNREADABLE: 'git release tags are unreadable or not an array',
  NPM_META_UNREADABLE: 'npm package metadata is unreadable or malformed',
  NPM_NAME_MALFORMED: 'npm package metadata is missing a valid package name',
  NPM_VERSIONS_MALFORMED: 'npm package metadata is missing a valid versions map',
  NPM_DIST_TAGS_MALFORMED: 'npm package metadata is missing a valid dist-tags map',
  NPM_STABLE_WITHOUT_LATEST: 'npm has published stable versions without a valid dist-tags.latest',
  DOCKER_LATEST_UNREADABLE: 'Docker :latest inspection result is missing or malformed',
  DOCKER_LATEST_DIGEST_INVALID: 'Docker :latest is missing a valid sha256 manifest digest',
  DOCKER_LATEST_LABEL_INVALID:
    'Docker :latest is missing a valid org.opencontainers.image.version label',
  GITHUB_LATEST_UNREADABLE: 'GitHub latest release tag is unreadable or malformed',
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidSha256Digest(value) {
  return typeof value === 'string' && PATTERNS.SHA256_DIGEST.test(value);
}

function hasMethod(target, name) {
  return Boolean(target) && typeof target === 'object' &&
    Reflect.get(target, name) instanceof Function;
}

function normalizeRepositoryUrl(repository) {
  const raw = typeof repository === 'string' ? repository : repository?.url;
  return String(raw || CFG.EMPTY)
    .replace(PATTERNS.GIT_PLUS_PREFIX, CFG.EMPTY)
    .replace(PATTERNS.DOT_GIT_SUFFIX, CFG.EMPTY)
    .replace(PATTERNS.TRAILING_SLASH, CFG.EMPTY);
}

function parsePrereleaseIdentifiers(rawPrerelease) {
  if (rawPrerelease === undefined) return [];
  const parts = rawPrerelease.split(CFG.DOT);
  for (const part of parts) {
    if (!PATTERNS.PRE_IDENT.test(part)) return null;
    if (PATTERNS.LEADING_ZERO_DIGITS.test(part)) return null;
  }
  return parts;
}

/**
 * Strict SemVer 2.0.0 parser. Rejects leading zeros in numeric core and
 * prerelease identifiers, rejects `+build` metadata, and rejects malformed
 * strings.
 * @param {string} raw
 * @return {{raw: string, major: number, minor: number, patch: number,
 *   prerelease: string[], isPrerelease: boolean}|null}
 */
function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const match = PATTERNS.SEMVER_CORE.exec(raw);
  if (!match) return null;
  const [, majorText, minorText, patchText, rawPre] = match;
  const prerelease = parsePrereleaseIdentifiers(rawPre);
  if (prerelease === null) return null;
  return {
    raw,
    major: Number(majorText),
    minor: Number(minorText),
    patch: Number(patchText),
    prerelease,
    isPrerelease: prerelease.length > 0,
  };
}

function coerceParsedSemver(value) {
  if (typeof value === 'string') return parseSemver(value);
  if (value && typeof value.raw === 'string' && Number.isInteger(value.major)) return value;
  return null;
}

function comparePrereleaseIdentifier(left, right) {
  if (left === right) return 0;
  const leftNum = PATTERNS.DIGITS_ONLY.test(left);
  const rightNum = PATTERNS.DIGITS_ONLY.test(right);
  if (leftNum && rightNum) return Number(left) < Number(right) ? -1 : 1;
  if (leftNum !== rightNum) return leftNum ? -1 : 1;
  return left < right ? -1 : 1;
}

function comparePrereleaseLists(left, right) {
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    const delta = comparePrereleaseIdentifier(left[index], right[index]);
    if (delta !== 0) return delta;
  }
  if (left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

/**
 * Compare two strict SemVer 2.0.0 values (`-1`, `0`, or `1`).
 * @param {string|Object} leftInput
 * @param {string|Object} rightInput
 * @return {number}
 */
function compareSemver(leftInput, rightInput) {
  const left = coerceParsedSemver(leftInput);
  const right = coerceParsedSemver(rightInput);
  if (!left || !right) throw new TypeError(MSG.INVALID_SEMVER_COMPARE);
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  if (left.isPrerelease !== right.isPrerelease) return left.isPrerelease ? -1 : 1;
  if (!left.isPrerelease) return 0;
  return comparePrereleaseLists(left.prerelease, right.prerelease);
}

/**
 * Derive the release channel and npm dist-tag for a bare SemVer 2.0.0 version.
 * Refuses any malformed string rather than defaulting to `latest`.
 * @param {string} version
 * @return {{channel: string, distTag: string, prerelease: boolean}}
 */
function releaseChannel(version) {
  const parsed = parseSemver(version);
  if (!parsed) {
    const error = new Error(`not a release or prerelease semver: ${version}`);
    error.code = CFG.ERR_MANIFEST_INVALID;
    throw error;
  }
  return parsed.isPrerelease ?
    {channel: RELEASE_CHANNEL.PRERELEASE, distTag: DIST_TAG.NEXT, prerelease: true} :
    {channel: RELEASE_CHANNEL.RELEASE, distTag: DIST_TAG.LATEST, prerelease: false};
}

function failOrdering(code, detail) {
  return {ok: false, code, detail};
}

function highestSemver(current, candidate) {
  if (!current) return candidate;
  return compareSemver(candidate, current) > 0 ? candidate : current;
}

function inspectGitReleaseTags(releaseTags) {
  if (!Array.isArray(releaseTags)) {
    return failOrdering(ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, MSG.GIT_TAGS_UNREADABLE);
  }
  let gitHighestStable = null;
  let gitHighestAny = null;
  for (const tag of releaseTags) {
    if (typeof tag !== 'string' || !tag.startsWith(CFG.TAG_PREFIX)) {
      return failOrdering(
        ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
        `malformed git release tag: ${String(tag)}`,
      );
    }
    const parsed = parseSemver(tag.slice(1));
    if (!parsed) {
      return failOrdering(
        ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
        `malformed git release tag semver: ${tag}`,
      );
    }
    gitHighestAny = highestSemver(gitHighestAny, parsed);
    if (!parsed.isPrerelease) gitHighestStable = highestSemver(gitHighestStable, parsed);
  }
  return {ok: true, gitHighestStable, gitHighestAny};
}

function inspectNpmVersionsMap(versions) {
  let npmHighestStable = null;
  let npmHighestAny = null;
  for (const versionKey of Object.keys(versions)) {
    const parsed = parseSemver(versionKey);
    if (!parsed) {
      return failOrdering(
        ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
        `malformed npm version key: ${versionKey}`,
      );
    }
    if (!isPlainObject(versions[versionKey])) {
      return failOrdering(
        ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
        `malformed npm version entry for ${versionKey}`,
      );
    }
    npmHighestAny = highestSemver(npmHighestAny, parsed);
    if (!parsed.isPrerelease) npmHighestStable = highestSemver(npmHighestStable, parsed);
  }
  return {ok: true, npmHighestStable, npmHighestAny};
}

function inspectNpmLatestDistTag(distTags, versions, npmHighestStable, candidateVersion) {
  const rawLatest = distTags[DIST_TAG.LATEST];
  if (rawLatest === undefined || rawLatest === null) {
    if (npmHighestStable !== null) {
      return failOrdering(ORDERING_OUTCOME.CHANNEL_STATE_CONFLICT, MSG.NPM_STABLE_WITHOUT_LATEST);
    }
    return {ok: true, npmLatest: null};
  }
  const npmLatest = parseSemver(rawLatest);
  if (!npmLatest) {
    return failOrdering(
      ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      `malformed npm dist-tags.latest: ${String(rawLatest)}`,
    );
  }
  if (npmLatest.isPrerelease) {
    return failOrdering(
      ORDERING_OUTCOME.CHANNEL_STATE_CONFLICT,
      `npm dist-tags.latest points to prerelease ${npmLatest.raw}`,
    );
  }
  if (!Object.hasOwn(versions, npmLatest.raw)) {
    return failOrdering(
      ORDERING_OUTCOME.CHANNEL_STATE_CONFLICT,
      `npm dist-tags.latest (${npmLatest.raw}) is absent from published versions`,
    );
  }
  if (npmHighestStable && compareSemver(npmHighestStable, npmLatest) > 0 &&
      npmHighestStable.raw !== candidateVersion) {
    return failOrdering(
      ORDERING_OUTCOME.CHANNEL_STATE_CONFLICT,
      `npm highest stable ${npmHighestStable.raw} exceeds dist-tags.latest ${npmLatest.raw}`,
    );
  }
  return {ok: true, npmLatest};
}

function inspectNpmNextDistTag(distTags) {
  const rawNext = distTags[DIST_TAG.NEXT];
  if (rawNext === undefined || rawNext === null) return {ok: true, npmNext: null};
  const npmNext = parseSemver(rawNext);
  if (!npmNext) {
    return failOrdering(
      ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      `malformed npm dist-tags.next: ${String(rawNext)}`,
    );
  }
  return {ok: true, npmNext};
}

function inspectNpmOwnership(npmMeta, expectedPackageName, expectedRepositoryUrl) {
  if (!hasValidNpmMetadataName(npmMeta)) {
    return failOrdering(ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, MSG.NPM_NAME_MALFORMED);
  }
  if (npmMeta.name !== CANONICAL_PACKAGE_NAME ||
      (expectedPackageName && npmMeta.name !== expectedPackageName)) {
    return failOrdering(
      CHANNEL_OUTCOME.OCCUPIED_FOREIGN,
      `npm package metadata name "${npmMeta.name}" does not match "${expectedPackageName}"`,
    );
  }
  if (expectedRepositoryUrl !== null && expectedRepositoryUrl !== undefined &&
      !npmMetadataOwnedByCandidate(
        {packageName: expectedPackageName, repositoryUrl: expectedRepositoryUrl}, npmMeta,
      )) {
    const actualRepo = normalizeRepositoryUrl(npmMeta.repository) || CFG.NONE;
    const expectedRepo = normalizeRepositoryUrl(expectedRepositoryUrl) || CFG.NONE;
    return failOrdering(
      CHANNEL_OUTCOME.OCCUPIED_FOREIGN,
      `npm package metadata repository "${actualRepo}" does not match "${expectedRepo}"`,
    );
  }
  return {ok: true};
}

function inspectNpmState(
  npmMeta, candidateVersion, expectedPackageName = CANONICAL_PACKAGE_NAME,
  expectedRepositoryUrl = null,
) {
  if (npmMeta === null) {
    return {
      ok: true, npmLatest: null, npmHighestStable: null, npmHighestAny: null, npmNext: null,
    };
  }
  if (!isPlainObject(npmMeta)) {
    return failOrdering(ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, MSG.NPM_META_UNREADABLE);
  }
  const ownership = inspectNpmOwnership(npmMeta, expectedPackageName, expectedRepositoryUrl);
  if (!ownership.ok) return ownership;
  if (!isPlainObject(npmMeta.versions)) {
    return failOrdering(ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, MSG.NPM_VERSIONS_MALFORMED);
  }
  const distTags = npmMeta[CFG.DIST_TAGS_KEY];
  if (!isPlainObject(distTags)) {
    return failOrdering(ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, MSG.NPM_DIST_TAGS_MALFORMED);
  }
  const versionsResult = inspectNpmVersionsMap(npmMeta.versions);
  if (!versionsResult.ok) return versionsResult;
  const latestResult = inspectNpmLatestDistTag(
    distTags, npmMeta.versions, versionsResult.npmHighestStable, candidateVersion,
  );
  if (!latestResult.ok) return latestResult;
  const nextResult = inspectNpmNextDistTag(distTags);
  if (!nextResult.ok) return nextResult;
  return {
    ok: true,
    npmLatest: latestResult.npmLatest,
    npmHighestStable: versionsResult.npmHighestStable,
    npmHighestAny: versionsResult.npmHighestAny,
    npmNext: nextResult.npmNext,
  };
}

function inspectDockerLatest(dockerLatestInfo) {
  if (dockerLatestInfo === null) return {ok: true, dockerLatest: null};
  if (!isPlainObject(dockerLatestInfo)) {
    return failOrdering(ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, MSG.DOCKER_LATEST_UNREADABLE);
  }
  if (!isValidSha256Digest(dockerLatestInfo.manifestDigest)) {
    return failOrdering(ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, MSG.DOCKER_LATEST_DIGEST_INVALID);
  }
  const labels = isPlainObject(dockerLatestInfo.labels) ? dockerLatestInfo.labels : null;
  const rawVersion = labels ? labels[CFG.OCI_VERSION_LABEL] : null;
  const parsed = parseSemver(rawVersion);
  if (!parsed) {
    return failOrdering(ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, MSG.DOCKER_LATEST_LABEL_INVALID);
  }
  if (parsed.isPrerelease) {
    return failOrdering(
      ORDERING_OUTCOME.CHANNEL_STATE_CONFLICT,
      `prerelease ${parsed.raw} occupies Docker :latest`,
    );
  }
  return {ok: true, dockerLatest: parsed};
}

function inspectGitHubLatest(githubLatestTag) {
  if (githubLatestTag === null) return {ok: true, githubLatest: null};
  if (typeof githubLatestTag !== 'string' || !githubLatestTag.startsWith(CFG.TAG_PREFIX)) {
    return failOrdering(ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, MSG.GITHUB_LATEST_UNREADABLE);
  }
  const parsed = parseSemver(githubLatestTag.slice(1));
  if (!parsed) {
    return failOrdering(
      ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN,
      `malformed GitHub latest tag semver: ${githubLatestTag}`,
    );
  }
  if (parsed.isPrerelease) {
    return failOrdering(
      ORDERING_OUTCOME.CHANNEL_STATE_CONFLICT,
      `prerelease ${githubLatestTag} occupies GitHub latest release`,
    );
  }
  return {ok: true, githubLatest: parsed};
}

function inspectCandidateVersion(candidate) {
  const parsed = parseSemver(candidate?.version);
  if (!parsed) {
    return failOrdering(ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN, MSG.INVALID_CANDIDATE_VERSION);
  }
  if (typeof candidate.prerelease === 'boolean' &&
      candidate.prerelease !== parsed.isPrerelease) {
    return failOrdering(
      ORDERING_OUTCOME.CHANNEL_STATE_CONFLICT,
      MSG.CANDIDATE_PRERELEASE_CONFLICT,
    );
  }
  return {ok: true, parsed};
}

function findNewerAuthorities(parsedCandidate, comparisons) {
  const newer = [];
  for (const [label, head] of comparisons) {
    if (head && compareSemver(head, parsedCandidate) > 0) {
      newer.push(`${label}=${head.raw}`);
    }
  }
  return newer;
}

/**
 * Evaluate candidate version monotonicity and cross-channel state invariants
 * across git tags, npm (`dist-tags` + `versions`), Docker `:latest`, and
 * GitHub `latest` release.
 * @param {{candidate: {version: string, prerelease?: boolean},
 *   releaseTags: string[], npmMeta: Object|null, dockerLatestInfo: Object|null,
 *   githubLatestTag: string|null}} input
 * @return {{ok: boolean, code?: string, detail?: string, heads?: Object}}
 */
function evaluateChannelOrdering({
  candidate, releaseTags, npmMeta, dockerLatestInfo, githubLatestTag,
} = {}) {
  const cand = inspectCandidateVersion(candidate);
  if (!cand.ok) return cand;
  const gitState = inspectGitReleaseTags(releaseTags);
  if (!gitState.ok) return gitState;
  const npmState = inspectNpmState(
    npmMeta,
    cand.parsed.raw,
    candidate?.packageName || CANONICAL_PACKAGE_NAME,
    candidate?.repositoryUrl,
  );
  if (!npmState.ok) return npmState;
  const dockerState = inspectDockerLatest(dockerLatestInfo);
  if (!dockerState.ok) return dockerState;
  const githubState = inspectGitHubLatest(githubLatestTag);
  if (!githubState.ok) return githubState;

  const comparisons = [
    [AUTHORITY.GIT_TAGS, cand.parsed.isPrerelease ?
      gitState.gitHighestAny : gitState.gitHighestStable],
    [AUTHORITY.NPM_LATEST, npmState.npmLatest],
    [AUTHORITY.NPM_VERSIONS, cand.parsed.isPrerelease ?
      npmState.npmHighestAny : npmState.npmHighestStable],
    [AUTHORITY.DOCKER_LATEST, dockerState.dockerLatest],
    [AUTHORITY.GITHUB_LATEST, githubState.githubLatest],
  ];
  if (cand.parsed.isPrerelease) comparisons.push([AUTHORITY.NPM_NEXT, npmState.npmNext]);

  const heads = {
    gitHighestStable: gitState.gitHighestStable?.raw ?? null,
    npmLatest: npmState.npmLatest?.raw ?? null,
    npmHighestStable: npmState.npmHighestStable?.raw ?? null,
    npmNext: npmState.npmNext?.raw ?? null,
    dockerLatest: dockerState.dockerLatest?.raw ?? null,
    githubLatest: githubState.githubLatest?.raw ?? null,
  };
  const newer = findNewerAuthorities(cand.parsed, comparisons);
  if (newer.length > 0) {
    return {
      ok: false,
      code: ORDERING_OUTCOME.STALE_RELEASE_VERSION,
      detail: `candidate ${cand.parsed.raw} is older than published release state ` +
        `(${newer.join(CFG.COMMA_SPACE)})`,
      heads,
    };
  }
  return {ok: true, heads};
}

function npmVersionConflictCode(entry, candidate) {
  const dist = entry.dist || {};
  if (dist.integrity !== candidate.verifiedCandidate.npmTarballSha512) {
    return CHANNEL_OUTCOME.VERSION_CONTENT_CONFLICT;
  }
  if (entry.gitHead !== candidate.sha) return CHANNEL_OUTCOME.VERSION_COMMIT_CONFLICT;
  const hasAtt = Boolean(dist.attestations && typeof dist.attestations === 'object');
  return hasAtt ? null : CHANNEL_OUTCOME.NPM_PROVENANCE_MISSING;
}

function observeNpmVersionMatch(entry, candidate, metadata) {
  const conflict = npmVersionConflictCode(entry, candidate);
  const distTags = metadata[CFG.DIST_TAGS_KEY] || {};
  if (conflict) {
    return {state: CHANNEL_STATE.CONFLICT, code: conflict};
  } else if (distTags[candidate.distTag] !== candidate.version) {
    return {
      state: CHANNEL_STATE.CONFLICT, code: CHANNEL_OUTCOME.PUBLISHED_CHANNEL_PENDING, distTags,
    };
  } else {
    return {state: CHANNEL_STATE.MATCHES_CANDIDATE, distTags};
  }
}

function hasValidNpmMetadataName(metadata) {
  return typeof metadata.name === 'string' && metadata.name.trim().length > 0;
}

function npmMetadataOwnedByCandidate(candidate, metadata) {
  const expectedRepo = normalizeRepositoryUrl(candidate.repositoryUrl);
  const actualRepo = normalizeRepositoryUrl(metadata.repository);
  return metadata.name === CANONICAL_PACKAGE_NAME &&
    (!candidate?.packageName || metadata.name === candidate.packageName) &&
    Boolean(expectedRepo) && expectedRepo === actualRepo;
}

function observeNpmVersionEntry(candidate, metadata) {
  if (!Object.values(metadata.versions).every(isPlainObject)) {
    return {state: CHANNEL_STATE.CONFLICT, code: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN};
  } else if (!Object.hasOwn(metadata.versions, candidate.version)) {
    return {state: CHANNEL_STATE.ABSENT};
  } else {
    return observeNpmVersionMatch(metadata.versions[candidate.version], candidate, metadata);
  }
}

function observeNpmState(candidate, metadata) {
  if (metadata === null) {
    return {state: CHANNEL_STATE.ABSENT};
  } else if (!isPlainObject(metadata)) {
    return {state: CHANNEL_STATE.UNAVAILABLE, code: CHANNEL_OUTCOME.CHANNEL_UNAVAILABLE};
  } else if (!hasValidNpmMetadataName(metadata)) {
    return {state: CHANNEL_STATE.CONFLICT, code: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN};
  } else if (!npmMetadataOwnedByCandidate(candidate, metadata)) {
    return {state: CHANNEL_STATE.CONFLICT, code: CHANNEL_OUTCOME.OCCUPIED_FOREIGN};
  } else if (!isPlainObject(metadata.versions)) {
    return {state: CHANNEL_STATE.CONFLICT, code: ORDERING_OUTCOME.CHANNEL_STATE_UNKNOWN};
  } else {
    return observeNpmVersionEntry(candidate, metadata);
  }
}

function classifyNpmPublishError(error) {
  if (error?.code && DETERMINISTIC_NPM_CODES.has(error.code)) return error.code;
  const text = `${error?.message || CFG.EMPTY} ${error?.stdout || CFG.EMPTY} ` +
    `${error?.stderr || CFG.EMPTY}`;
  if (PATTERNS.AUTH_ERR.test(text)) return CHANNEL_OUTCOME.AUTH_UNAVAILABLE;
  if (PATTERNS.OWNERSHIP_ERR.test(text)) return CHANNEL_OUTCOME.OWNERSHIP_DENIED;
  return CHANNEL_OUTCOME.PUBLISH_FAILED;
}

function extractGhDiagnosticText(error) {
  if (!error || typeof error !== 'object') return CFG.EMPTY;
  if (error.stderr !== undefined || error.stdout !== undefined) {
    const parts = [];
    if (typeof error.stderr === 'string' && error.stderr.length > 0) parts.push(error.stderr);
    if (typeof error.stdout === 'string' && error.stdout.length > 0) parts.push(error.stdout);
    return parts.join(CFG.NL);
  }
  const msg = typeof error.message === 'string' ? error.message : CFG.EMPTY;
  if (PATTERNS.GH_CLI_EMPTY.test(msg)) return CFG.EMPTY;
  return msg.replace(PATTERNS.GH_CLI_PREFIX, CFG.EMPTY);
}

function isAuthoritativeGitHubNotFoundError(error, {allowArtifactPatterns = false} = {}) {
  const diagnostic = extractGhDiagnosticText(error).trim();
  if (!diagnostic) return false;
  const patterns = allowArtifactPatterns ? GH_ARTIFACT_NOT_FOUND_PATTERNS : GH_NOT_FOUND_PATTERNS;
  return patterns.some((pattern) => pattern.test(diagnostic));
}

function receiptsMatchCandidate(existing, candidate) {
  if (!existing || typeof existing !== 'object') return false;
  const vc = existing.verifiedCandidate || {};
  const expected = candidate.verifiedCandidate;
  return existing.sha === candidate.sha && existing.version === candidate.version &&
    existing.tag === candidate.tag &&
    vc.npmTarballSha512 === expected.npmTarballSha512 &&
    vc.dockerImageId === expected.dockerImageId &&
    vc.dockerRootFsDigest === expected.dockerRootFsDigest &&
    vc.sha256sumsDigest === expected.sha256sumsDigest;
}

function receiptShowsAllFourPublished(receipt) {
  const pub = receipt?.published;
  return Boolean(pub) && RECEIPT_CHANNELS.every((key) => pub[key]?.published === true);
}

export {
  CANONICAL_PACKAGE_NAME,
  CHANNEL_OUTCOME,
  CHANNEL_STATE,
  DETERMINISTIC_NPM_CODES,
  ORDERING_OUTCOME,
  POST_TAG_OUTCOME,
  RECEIPT_READ_STATE,
  ReconcileError,
  classifyNpmPublishError,
  compareSemver,
  evaluateChannelOrdering,
  extractGhDiagnosticText,
  hasMethod,
  inspectNpmState,
  isAuthoritativeGitHubNotFoundError,
  isValidSha256Digest,
  normalizeRepositoryUrl,
  observeNpmState,
  parseSemver,
  receiptShowsAllFourPublished,
  receiptsMatchCandidate,
  releaseChannel,
};
