/**
 * Proof freshness, outstanding behavioral changes, canonical convergence-probe
 * roster, and coupled-pair deferred-witness owner for nightly coverage.
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  CONVERGENCE_PROBE_DISPOSITION, NIGHTLY_CITATION_STATUS, NIGHTLY_EARLY_WARNING_HOURS,
  NIGHTLY_FRESHNESS_STATE, NIGHTLY_MAX_EXCERPT_CHARS, NIGHTLY_MAX_OUTSTANDING_COMMITS,
  NIGHTLY_MAX_OUTSTANDING_PATHS, NIGHTLY_MS_PER_HOUR, NIGHTLY_OUTSTANDING_CHANGES_REASON,
  NIGHTLY_PROOF_OUTCOME_CLEAN, NIGHTLY_PROOF_OUTCOME_QUALIFIED, NIGHTLY_PROOF_SOURCE,
  NIGHTLY_WITNESS_STATE,
} from './nightly-coverage-constants.js';
import {CONVERGENCE_PROBES_SHARD_PATH} from '../checks/test-primary-classification-constants.js';
import {isInertPath, subsystemForSourcePath} from '../checks/change-selection.js';
import {
  evaluateCoupledPairGuards, loadImpactContractRegistry,
} from '../checks/impact-contract-registry.js';
import {spawnGit} from '../checks/git-invocation.js';
import {
  CONTRACTS, OUTCOME, PROOF, buildTagBody, evaluateReceipt, proofRef,
} from '../proof-authority.js';
import {RELEASE_PROOF_IDENTITY_ALGORITHM} from '../release-proof-identity.js';
import {parseAnnotatedTag} from '../release-proof-obligations.js';
import {EXECUTION_PROBLEM} from '../test-execution-report.js';
import {scrubDiagnosticExcerpt} from '../test-retry-policy.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHAR = Object.freeze({
  UTF8: 'utf8', NEWLINE: '\n', TAB: '\t', SLASH: '/', COMMENT: '#', DASH: '-', NULL: '\0',
  RECORD_SEP: '\x1e', RANGE_DOTS: '..',
});
const TAG_HASH = Object.freeze({ALGORITHM: 'sha1', ENCODING: 'hex', HEADER_PREFIX: 'tag '});
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const HEX_DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const PROOF_REF_PREFIX = 'refs/lagrange-proofs/';
const REF_LAYOUT = Object.freeze({
  PROOF_ID_INDEX: 2, SHA_INDEX: 3, DIGEST_INDEX: 4, EXACT_PARTS: 4, IDENTITY_PARTS: 5,
  LIST_MIN_PARTS: 2, CAT_FILE_ARGS: 3, IDENTITY_SEGMENT: 'identity', OFFLINE_REMOTE: 'offline-local',
  ROUND_SCALE: 100, UNKNOWN_REF_COUNT: null, NO_CHANGE_REASON: null,
  EMPTY_PROBES_ERROR: 'convergence probes shard is empty', REUSED_PROOFS_FRAGMENT: 'reusedProofs',
});
const OBJECT_TYPE = Object.freeze({TAG: 'tag', COMMIT: 'commit'});
const GIT_CMD = Object.freeze({
  LS_REMOTE: 'ls-remote', FETCH: 'fetch', CAT_FILE: 'cat-file', FOR_EACH_REF: 'for-each-ref',
  LS_TREE: 'ls-tree', SHOW: 'show', REV_PARSE: 'rev-parse', MERGE_BASE: 'merge-base', DIFF: 'diff',
  LOG: 'log',
});
const ALLOWED_OFFLINE_GIT_CMDS = Object.freeze(new Set([
  GIT_CMD.CAT_FILE, GIT_CMD.FOR_EACH_REF, GIT_CMD.LS_TREE, GIT_CMD.SHOW,
  GIT_CMD.REV_PARSE, GIT_CMD.MERGE_BASE, GIT_CMD.DIFF,
]));
const CAT_FILE_FLAG = Object.freeze({TYPE: '-t', PRETTY: '-p'});
const GIT_ARGS = Object.freeze({
  LIST_PROOFS: Object.freeze([
    GIT_CMD.FOR_EACH_REF, '--format=%(refname)%09%(objectname)%09%(objecttype)', PROOF_REF_PREFIX,
  ]),
  LOOKUP_FORMAT: '--format=%(objectname)%09%(refname)',
  REV_PARSE_HEAD: Object.freeze([GIT_CMD.REV_PARSE, 'HEAD']),
  LOG: Object.freeze([GIT_CMD.LOG, '--format=%x1e%H%x09%cI%x09%s', '--name-only', '--no-renames']),
  DIFF: Object.freeze([GIT_CMD.DIFF, '--name-only', '--no-renames']),
  TIMEOUT_CODE: 'ETIMEDOUT', TIMEOUT_SIGNAL: 'SIGTERM', TIMEOUT_MS: 15_000,
});
const GIT_ENV = Object.freeze({
  PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
});
const BEHAVIORAL_PROOF_IDS = new Set([PROOF.CORPUS_FULL, PROOF.RELEASE_FULL]);
const ALLOWED_PROOF_OUTCOMES = new Set([
  NIGHTLY_PROOF_OUTCOME_CLEAN, NIGHTLY_PROOF_OUTCOME_QUALIFIED,
]);
const REF_KIND = Object.freeze({
  EXACT: 'exact', IDENTITY: 'identity', MALFORMED: 'malformed', IGNORED: 'ignored',
});
const PROOF_PROBLEM = Object.freeze({
  INVALID_REF: 'invalid-proof-ref', INVALID_RECEIPT: 'invalid-proof-receipt',
  FUTURE_TIME: 'future-completion-time', INVALID_REUSED: 'invalid-reused-proofs',
  NOT_CITABLE: 'cited-proof-not-citable', UNAVAILABLE: 'cited-proof-unavailable',
});
const PROBLEM_DETAIL = Object.freeze({
  MALFORMED_REF: 'behavioral proof ref does not match canonical ref format',
  OBJECT_UNREADABLE: 'proof object unreadable in local git store',
  MISSING_IDENTITY_SUBJECT: 'identity proof receipt does not carry a valid subjectSha',
  FUTURE_TIME: 'receipt completion time is in the future',
  CITED_FUTURE_TIME: 'completion time is in the future',
  CITED_UNREADABLE: 'cited proof object unreadable in local git store',
  UNSUPPORTED_VERDICT: 'receipt effective verdict is not an accepted pass outcome',
  ABSENT_LOCALLY: 'proof ref absent locally',
  OFFLINE_REFUSED: 'offline git wrapper refused non-local command',
  INVALID_EXPLICIT: 'explicit proof receipt entry is malformed',
});
const FAILURE_CLASSIFIERS = Object.freeze([
  Object.freeze({
    fragment: EXECUTION_PROBLEM.REUSED_PROOF_NOT_CITABLE, reason: PROOF_PROBLEM.NOT_CITABLE,
  }),
  Object.freeze({
    fragment: EXECUTION_PROBLEM.REUSED_PROOF_UNPROVEN, reason: PROOF_PROBLEM.UNAVAILABLE,
  }),
  Object.freeze({
    fragment: REF_LAYOUT.REUSED_PROOFS_FRAGMENT, reason: PROOF_PROBLEM.INVALID_REUSED,
  }),
]);

function defaultGit(args, {cwd}) {
  return spawnGit(args, {cwd, env: GIT_ENV, encoding: CHAR.UTF8, timeout: GIT_ARGS.TIMEOUT_MS});
}

function toInstantDate(now) {
  if (now instanceof Date) return now;
  return typeof now === 'number' || typeof now === 'string' ? new Date(now) : now();
}

function roundHours(milliseconds) {
  return Math.round((milliseconds / NIGHTLY_MS_PER_HOUR) * REF_LAYOUT.ROUND_SCALE) /
    REF_LAYOUT.ROUND_SCALE;
}

function isValidSha(value) {
  return typeof value === 'string' && SHA_PATTERN.test(value);
}

/** Load canonical convergence-probe paths from `test/shards/convergence-probes.txt`. */
export function loadCanonicalConvergenceProbes(repoRoot = REPO_ROOT) {
  const raw = fs.readFileSync(path.join(repoRoot, CONVERGENCE_PROBES_SHARD_PATH), CHAR.UTF8);
  const probes = raw.split(CHAR.NEWLINE).map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(CHAR.COMMENT));
  if (probes.length === 0) throw new Error(REF_LAYOUT.EMPTY_PROBES_ERROR);
  return Object.freeze(probes);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Resolve canonical 40-char `HEAD` commit SHA from `repoRoot`, or `null`. */
export function resolveGitHeadSha({repoRoot = REPO_ROOT, git = defaultGit} = {}) {
  if (!hasRepoRoot(repoRoot)) return null;
  const result = git(GIT_ARGS.REV_PARSE_HEAD, {cwd: repoRoot});
  if (result.status !== 0 || typeof result.stdout !== 'string') return null;
  const sha = result.stdout.trim();
  return isValidSha(sha) ? sha : null;
}

function hashGitTagBody(body) {
  const bytes = Buffer.from(body, CHAR.UTF8);
  return createHash(TAG_HASH.ALGORITHM)
    .update(`${TAG_HASH.HEADER_PREFIX}${bytes.length}${CHAR.NULL}`)
    .update(bytes).digest(TAG_HASH.ENCODING);
}

function isIdentityProofRef(parts, proofId) {
  return parts.length === REF_LAYOUT.IDENTITY_PARTS &&
    parts[REF_LAYOUT.SHA_INDEX] === REF_LAYOUT.IDENTITY_SEGMENT &&
    HEX_DIGEST_PATTERN.test(parts[REF_LAYOUT.DIGEST_INDEX] ?? '') &&
    CONTRACTS[proofId]?.identityReuse === true;
}

function parseCanonicalProofRef(refName) {
  const parts = typeof refName === 'string' && refName.startsWith(PROOF_REF_PREFIX) ?
    refName.split(CHAR.SLASH) : [];
  const proofId = parts[REF_LAYOUT.PROOF_ID_INDEX] ?? null;
  const segment = parts[REF_LAYOUT.SHA_INDEX] ?? '';
  if (!BEHAVIORAL_PROOF_IDS.has(proofId)) {
    return {kind: REF_KIND.IGNORED, proofId, sha: null, digest: null};
  } else if (parts.length === REF_LAYOUT.EXACT_PARTS && isValidSha(segment)) {
    return {kind: REF_KIND.EXACT, proofId, sha: segment, digest: null};
  } else if (isIdentityProofRef(parts, proofId)) {
    return {kind: REF_KIND.IDENTITY, proofId, sha: null, digest: parts[REF_LAYOUT.DIGEST_INDEX]};
  }
  return {kind: REF_KIND.MALFORMED, proofId, sha: null, digest: null};
}

function hasRepoRoot(repoRoot) {
  return typeof repoRoot === 'string' && repoRoot.length > 0;
}

function positionalGitArgs(args) {
  return args.slice(1).filter((token) => typeof token === 'string' && !token.startsWith(CHAR.DASH));
}

function lookupLocalRefInGit(refName, repoRoot, git) {
  if (!hasRepoRoot(repoRoot) || !refName) return null;
  const result = git([GIT_CMD.FOR_EACH_REF, GIT_ARGS.LOOKUP_FORMAT, refName], {cwd: repoRoot});
  if (result.status !== 0 || typeof result.stdout !== 'string') return null;
  const line = result.stdout.split(CHAR.NEWLINE).map((row) => row.trim()).find(Boolean);
  const parts = line ? line.split(CHAR.TAB) : [];
  return parts.length === REF_LAYOUT.LIST_MIN_PARTS && parts[1] === refName &&
    isValidSha(parts[0]) ? {objectSha: parts[0], objectType: null} : null;
}

function isCatFileBodyFlag(flag) {
  return flag === CAT_FILE_FLAG.PRETTY || flag === OBJECT_TYPE.TAG;
}

function cachedCatFileHit(flag, cached) {
  if (!cached) return null;
  if (flag === CAT_FILE_FLAG.TYPE && cached.objectType) return `${cached.objectType}${CHAR.NEWLINE}`;
  return isCatFileBodyFlag(flag) && cached.objectBody !== undefined ? cached.objectBody : null;
}

function cacheCatFileOutput(flag, oid, stdout, cached, localObjects) {
  const record = cached ?? {};
  if (flag === CAT_FILE_FLAG.TYPE) record.objectType = stdout.trim();
  else if (isCatFileBodyFlag(flag)) record.objectBody = stdout;
  localObjects.set(oid, record);
}

function resolveCatFileOffline(args, opts, {repoRoot, git, localObjects}) {
  if (args.length !== REF_LAYOUT.CAT_FILE_ARGS) {
    return hasRepoRoot(repoRoot) ? git(args, {cwd: opts?.cwd ?? repoRoot}) :
      {status: 1, stdout: '', stderr: PROBLEM_DETAIL.ABSENT_LOCALLY};
  }
  const [, flag, oid] = args;
  const cached = localObjects.get(oid);
  const hit = cachedCatFileHit(flag, cached);
  let result;
  if (hit !== null) result = {status: 0, stdout: hit, stderr: ''};
  else if (!hasRepoRoot(repoRoot)) {
    result = {status: 1, stdout: '', stderr: PROBLEM_DETAIL.ABSENT_LOCALLY};
  } else {
    result = git(args, {cwd: opts?.cwd ?? repoRoot});
    if (result.status === 0 && typeof result.stdout === 'string') {
      cacheCatFileOutput(flag, oid, result.stdout, cached, localObjects);
    }
  }
  return result;
}

function offlineLsRemoteResult(args, findLocalRef) {
  const lines = positionalGitArgs(args).slice(1).map((refName) => {
    const found = findLocalRef(refName);
    return found ? `${found.objectSha}${CHAR.TAB}${refName}` : '';
  }).filter(Boolean);
  const stdout = lines.length > 0 ? `${lines.join(CHAR.NEWLINE)}${CHAR.NEWLINE}` : '';
  return {status: 0, stdout, stderr: ''};
}

function createOfflineProofGit({repoRoot, git, localRefs, localObjects, completeRefScan}) {
  const findLocalRef = (refName) => (localRefs.has(refName) ? localRefs.get(refName) :
    (completeRefScan && refName.startsWith(PROOF_REF_PREFIX) ? null :
      lookupLocalRefInGit(refName, repoRoot, git)));
  return (args, opts = {}) => {
    const cmd = Array.isArray(args) ? args[0] : '';
    if (cmd === GIT_CMD.LS_REMOTE) return offlineLsRemoteResult(args, findLocalRef);
    if (cmd === GIT_CMD.FETCH) {
      return findLocalRef(positionalGitArgs(args).at(-1) ?? '') ?
        {status: 0, stdout: '', stderr: ''} :
        {status: 1, stdout: '', stderr: PROBLEM_DETAIL.ABSENT_LOCALLY};
    }
    if (cmd === GIT_CMD.CAT_FILE) {
      return resolveCatFileOffline(args, opts, {repoRoot, git, localObjects});
    }
    if (ALLOWED_OFFLINE_GIT_CMDS.has(cmd) && hasRepoRoot(repoRoot)) {
      return git(args, {cwd: opts?.cwd ?? repoRoot});
    }
    return {status: 1, stdout: '', stderr: PROBLEM_DETAIL.OFFLINE_REFUSED};
  };
}

function classifyReceiptFailure(because) {
  const detail = typeof because === 'string' ? because : '';
  const matched = FAILURE_CLASSIFIERS.find((entry) => detail.includes(entry.fragment));
  return matched ? {reason: matched.reason, isCitation: true, detail} :
    {reason: PROOF_PROBLEM.INVALID_RECEIPT, isCitation: false, detail};
}

function buildFailureRecord(candidate, {reason, isCitation, detail}) {
  return {
    ok: false, isCitation,
    record: {
      proofId: candidate.proofId ?? null, sha: candidate.sha ?? null,
      refName: candidate.refName ?? '', reason, detail,
    },
  };
}

function readCandidateObject(candidate, offlineGit, cwd) {
  let {objectType} = candidate;
  if (!objectType) {
    const typed = offlineGit([GIT_CMD.CAT_FILE, CAT_FILE_FLAG.TYPE, candidate.objectSha], {cwd});
    if (typed.status !== 0 || typeof typed.stdout !== 'string') return {ok: false};
    objectType = typed.stdout.trim();
  }
  if (objectType !== OBJECT_TYPE.TAG) return {ok: true, objectType, objectBody: ''};
  if (typeof candidate.objectBody === 'string') {
    return {ok: true, objectType, objectBody: candidate.objectBody};
  }
  const read = offlineGit([GIT_CMD.CAT_FILE, CAT_FILE_FLAG.PRETTY, candidate.objectSha], {cwd});
  return read.status === 0 && typeof read.stdout === 'string' ?
    {ok: true, objectType, objectBody: read.stdout} : {ok: false};
}

function runAuthorityEvaluation(candidate, objectType, objectBody, {offlineGit, cwd}) {
  let sha = candidate.sha ?? '';
  let identity = null;
  if (candidate.kind === REF_KIND.IDENTITY) {
    const parsed = parseAnnotatedTag(objectBody);
    const receiptSha = parsed.ok ? parsed.receipt?.subjectSha : null;
    if (!isValidSha(receiptSha)) {
      return {outcome: OUTCOME.UNAVAILABLE, because: PROBLEM_DETAIL.MISSING_IDENTITY_SUBJECT};
    }
    sha = receiptSha;
    identity = {algorithm: RELEASE_PROOF_IDENTITY_ALGORITHM, digest: candidate.digest};
  }
  return evaluateReceipt({
    proofId: candidate.proofId, sha, objectSha: candidate.objectSha ?? '', objectType, objectBody,
    identity, remote: REF_LAYOUT.OFFLINE_REMOTE, cwd, git: offlineGit,
  });
}

function failReceipt(reason, detail) {
  return {ok: false, failure: {reason, isCitation: false, detail}};
}

function normalizeProvenReceipt(evaluated, refName, nowMs) {
  const completedMs = Date.parse(evaluated.receipt.completedAt);
  const effectiveVerdict = evaluated.verdict?.effectiveVerdict;
  if (!Number.isFinite(completedMs) || completedMs > nowMs) {
    return failReceipt(PROOF_PROBLEM.FUTURE_TIME, PROBLEM_DETAIL.FUTURE_TIME);
  }
  if (!ALLOWED_PROOF_OUTCOMES.has(effectiveVerdict) || !isValidSha(evaluated.provenBy)) {
    return failReceipt(PROOF_PROBLEM.INVALID_RECEIPT, PROBLEM_DETAIL.UNSUPPORTED_VERDICT);
  }
  return {
    ok: true,
    normalized: {
      proofId: evaluated.proofId, sha: evaluated.provenBy, refName, outcome: effectiveVerdict,
      completedAt: new Date(completedMs).toISOString(), completedMs,
      ownPassedOnRetry: evaluated.verdict?.ownPassedOnRetry ?? 0,
      inheritedPassedOnRetry: evaluated.verdict?.inheritedPassedOnRetry ?? 0,
    },
  };
}

function failCitedProof(reason, detail) {
  return {reason, isCitation: true, detail};
}

function validateCitedProofTimes(receipt, {offlineGit, cwd, nowMs, visited}) {
  const reused = receipt?.execution?.summary?.reusedProofs;
  if (!Array.isArray(reused) || reused.length === 0) return null;
  for (const entry of reused) {
    const objectSha = entry?.objectSha;
    const label = `${entry?.proofId ?? ''} (${objectSha ?? ''})`;
    const unreadable = () => failCitedProof(
      PROOF_PROBLEM.UNAVAILABLE, `cited proof ${label}: ${PROBLEM_DETAIL.CITED_UNREADABLE}`,
    );
    if (!isValidSha(objectSha)) return unreadable();
    if (visited.has(objectSha)) continue;
    visited.add(objectSha);
    const bodyRead = offlineGit([GIT_CMD.CAT_FILE, CAT_FILE_FLAG.PRETTY, objectSha], {cwd});
    const parsed = bodyRead.status === 0 && typeof bodyRead.stdout === 'string' ?
      parseAnnotatedTag(bodyRead.stdout) : null;
    if (!parsed?.ok) return unreadable();
    const citedMs = Date.parse(parsed.receipt?.completedAt);
    if (!Number.isFinite(citedMs) || citedMs > nowMs) {
      return failCitedProof(
        PROOF_PROBLEM.FUTURE_TIME, `cited proof ${label} ${PROBLEM_DETAIL.CITED_FUTURE_TIME}`,
      );
    }
    const nested = validateCitedProofTimes(parsed.receipt, {offlineGit, cwd, nowMs, visited});
    if (nested) return nested;
  }
  return null;
}

function evaluateProofCandidate(candidate, {offlineGit, resolveCwd, nowMs}) {
  if (candidate.kind === REF_KIND.MALFORMED) {
    return buildFailureRecord(candidate, {
      reason: candidate.reason ?? PROOF_PROBLEM.INVALID_REF, isCitation: false,
      detail: candidate.detail ?? PROBLEM_DETAIL.MALFORMED_REF,
    });
  }
  const cwd = resolveCwd(candidate);
  const loaded = readCandidateObject(candidate, offlineGit, cwd);
  if (!loaded.ok) {
    return buildFailureRecord(candidate, failReceipt(
      PROOF_PROBLEM.INVALID_RECEIPT, PROBLEM_DETAIL.OBJECT_UNREADABLE,
    ).failure);
  }
  const evaluated = runAuthorityEvaluation(
    candidate, loaded.objectType, loaded.objectBody, {offlineGit, cwd},
  );
  if (evaluated.outcome !== OUTCOME.PROVEN) {
    return buildFailureRecord(candidate, classifyReceiptFailure(evaluated.because));
  }
  const checked = normalizeProvenReceipt(evaluated, candidate.refName, nowMs);
  if (!checked.ok) return buildFailureRecord(candidate, checked.failure);
  const visited = new Set(isValidSha(candidate.objectSha) ? [candidate.objectSha] : []);
  const cited = validateCitedProofTimes(evaluated.receipt, {offlineGit, cwd, nowMs, visited});
  return cited ? buildFailureRecord(candidate, cited) : checked;
}

function resolveCitationStatus(incompleteCount, invalidCount, verifiedCount) {
  if (incompleteCount > 0 || invalidCount > 0) return NIGHTLY_CITATION_STATUS.INCOMPLETE;
  return verifiedCount > 0 ? NIGHTLY_CITATION_STATUS.VERIFIED : NIGHTLY_CITATION_STATUS.UNKNOWN;
}

function evaluateCandidates(candidates, context) {
  const receipts = [];
  const incompleteCitations = [];
  const invalidProofs = [];
  for (const candidate of candidates) {
    const result = evaluateProofCandidate(candidate, context);
    if (result.ok) receipts.push(result.normalized);
    else {
      invalidProofs.push(result.record);
      if (result.isCitation) incompleteCitations.push(result.record);
    }
  }
  const citationStatus = resolveCitationStatus(
    incompleteCitations.length, invalidProofs.length, receipts.length,
  );
  return {receipts, incompleteCitations, invalidProofs, citationStatus};
}

function readGitProofRefIndex(repoRoot, git) {
  const listed = git(GIT_ARGS.LIST_PROOFS, {cwd: repoRoot});
  if (listed.status !== 0 || typeof listed.stdout !== 'string') {
    return {
      candidates: null, localRefs: null, localObjects: null,
      proofRefCount: REF_LAYOUT.UNKNOWN_REF_COUNT,
    };
  }
  const candidates = [];
  const localRefs = new Map();
  const localObjects = new Map();
  let proofRefCount = 0;
  for (const line of listed.stdout.split(CHAR.NEWLINE)) {
    if (!line.trim()) continue;
    const [refName = '', objectSha = null, rawType = ''] = line.split(CHAR.TAB);
    const objectType = rawType || null;
    if (!isValidSha(objectSha)) continue;
    proofRefCount += 1;
    localRefs.set(refName, {objectSha, objectType});
    if (objectType) localObjects.set(objectSha, {objectType});
    const parsedRef = parseCanonicalProofRef(refName);
    if (parsedRef.kind !== REF_KIND.IGNORED) {
      candidates.push({...parsedRef, refName, objectSha, objectType});
    }
  }
  return {candidates, localRefs, localObjects, proofRefCount};
}

function explicitCandidateTarget(explicitRefName, receipt) {
  const proofId = typeof receipt?.proofId === 'string' ? receipt.proofId : null;
  if (explicitRefName.length > 0) return parseCanonicalProofRef(explicitRefName);
  else if (proofId && Object.hasOwn(CONTRACTS, proofId) && !BEHAVIORAL_PROOF_IDS.has(proofId)) {
    return {kind: REF_KIND.IGNORED, proofId, sha: null, digest: null};
  } else if (BEHAVIORAL_PROOF_IDS.has(proofId)) {
    const sha = typeof receipt?.subjectSha === 'string' ? receipt.subjectSha : '';
    return {kind: REF_KIND.EXACT, proofId, sha, digest: null};
  }
  return {kind: REF_KIND.MALFORMED, proofId, sha: null, digest: null};
}

function explicitReceiptBody(entry) {
  const hasRawBody = typeof entry.objectBody === 'string';
  const rawParsed = hasRawBody ? parseAnnotatedTag(entry.objectBody) : null;
  const receipt = isPlainObject(entry.receipt) ? entry.receipt :
    (hasRawBody && rawParsed?.ok ? rawParsed.receipt : entry);
  const objectBody = hasRawBody ? entry.objectBody : buildTagBody({
    proofId: typeof receipt?.proofId === 'string' ? receipt.proofId : '',
    sha: typeof receipt?.subjectSha === 'string' ? receipt.subjectSha : '',
    receipt,
  });
  return {receipt, objectBody};
}

function normalizeExplicitCandidate(entry) {
  if (!isPlainObject(entry)) {
    return {
      kind: REF_KIND.MALFORMED, proofId: null, sha: null, digest: null, refName: '',
      reason: PROOF_PROBLEM.INVALID_RECEIPT, detail: PROBLEM_DETAIL.INVALID_EXPLICIT,
    };
  }
  const {receipt, objectBody} = explicitReceiptBody(entry);
  const explicitRefName = typeof entry.refName === 'string' ? entry.refName : '';
  const objectType = typeof entry.objectType === 'string' ? entry.objectType : OBJECT_TYPE.TAG;
  const objectSha = isValidSha(entry.objectSha) ? entry.objectSha : hashGitTagBody(objectBody);
  const target = explicitCandidateTarget(explicitRefName, receipt);
  const canonicalRef = explicitRefName.length > 0 ? explicitRefName :
    (target.kind === REF_KIND.EXACT && isValidSha(target.sha) ?
      proofRef(target.proofId, target.sha) : '');
  return {...target, refName: canonicalRef, objectSha, objectType, objectBody};
}

function indexExplicitCandidates(rawEntries) {
  const candidates = [];
  const localRefs = new Map();
  const localObjects = new Map();
  for (const entry of rawEntries) {
    const item = normalizeExplicitCandidate(entry);
    if (item.kind === REF_KIND.IGNORED) continue;
    if (item.objectSha && item.objectBody !== undefined) {
      localObjects.set(item.objectSha, {objectType: item.objectType, objectBody: item.objectBody});
      if (item.refName && item.kind !== REF_KIND.MALFORMED) {
        localRefs.set(item.refName, {objectSha: item.objectSha, objectType: item.objectType});
      }
    }
    candidates.push(item);
  }
  return {candidates, localRefs, localObjects};
}

function explicitCandidateCwdResolver(repoRoot, git) {
  if (!hasRepoRoot(repoRoot)) return () => null;
  const commitExistsCache = new Map();
  return (candidate) => {
    let sha = candidate.sha;
    if (!isValidSha(sha) && typeof candidate.objectBody === 'string') {
      const parsed = parseAnnotatedTag(candidate.objectBody);
      sha = parsed.ok ? parsed.receipt?.subjectSha : null;
    }
    if (!isValidSha(sha)) return null;
    if (!commitExistsCache.has(sha)) {
      const checked = git([GIT_CMD.CAT_FILE, CAT_FILE_FLAG.TYPE, sha], {cwd: repoRoot});
      commitExistsCache.set(
        sha, checked.status === 0 && String(checked.stdout ?? '').trim() === OBJECT_TYPE.COMMIT,
      );
    }
    return commitExistsCache.get(sha) ? repoRoot : null;
  };
}

const PROOF_FRESHNESS_DEFAULTS = Object.freeze({
  now: () => new Date(), proofReceipts: null, repoRoot: null, readGitProofs: false, git: defaultGit,
});

function emptyProofInventory(proofSource, proofRefCount) {
  return {
    receipts: [], incompleteCitations: [], invalidProofs: [],
    citationStatus: NIGHTLY_CITATION_STATUS.UNKNOWN, proofSource, proofRefCount,
  };
}

function loadValidatedReceipts(opts, nowMs) {
  if (Array.isArray(opts.proofReceipts)) {
    const {candidates, localRefs, localObjects} = indexExplicitCandidates(opts.proofReceipts);
    const offlineGit = createOfflineProofGit({
      repoRoot: opts.repoRoot, git: opts.git, localRefs, localObjects, completeRefScan: false,
    });
    const resolveCwd = explicitCandidateCwdResolver(opts.repoRoot, opts.git);
    const evaluated = evaluateCandidates(candidates, {offlineGit, resolveCwd, nowMs});
    return {
      ...evaluated, proofSource: NIGHTLY_PROOF_SOURCE.EXPLICIT_RECEIPTS,
      proofRefCount: opts.proofReceipts.length,
    };
  }
  if (opts.readGitProofs && hasRepoRoot(opts.repoRoot)) {
    const indexed = readGitProofRefIndex(opts.repoRoot, opts.git);
    if (indexed.candidates === null) {
      return emptyProofInventory(NIGHTLY_PROOF_SOURCE.LOCAL_GIT_REFS, REF_LAYOUT.UNKNOWN_REF_COUNT);
    }
    const offlineGit = createOfflineProofGit({
      repoRoot: opts.repoRoot, git: opts.git, localRefs: indexed.localRefs,
      localObjects: indexed.localObjects, completeRefScan: true,
    });
    const evaluated = evaluateCandidates(
      indexed.candidates, {offlineGit, resolveCwd: () => opts.repoRoot, nowMs},
    );
    return {
      ...evaluated, proofSource: NIGHTLY_PROOF_SOURCE.LOCAL_GIT_REFS,
      proofRefCount: indexed.proofRefCount,
    };
  }
  return emptyProofInventory(NIGHTLY_PROOF_SOURCE.NONE, 0);
}

function compareLexical(left, right) {
  return left === right ? 0 : (left < right ? -1 : 1);
}

function isNewerReceipt(candidate, current) {
  if (!current) return true;
  if (candidate.completedMs !== current.completedMs) {
    return candidate.completedMs > current.completedMs;
  }
  return (compareLexical(candidate.sha, current.sha) ||
    compareLexical(candidate.proofId, current.proofId) ||
    compareLexical(candidate.refName ?? '', current.refName ?? '')) > 0;
}

function newestReceipt(receipts, filterFn) {
  let newest = null;
  for (const receipt of receipts) {
    if (filterFn(receipt) && isNewerReceipt(receipt, newest)) newest = receipt;
  }
  return newest;
}

function formatProofWindow(receipt, nowMs) {
  const ageHours = receipt ? roundHours(nowMs - receipt.completedMs) : null;
  return {
    ageHours, status: receipt ? NIGHTLY_FRESHNESS_STATE.KNOWN : NIGHTLY_FRESHNESS_STATE.UNKNOWN,
    sha: receipt ? receipt.sha : null, at: receipt ? receipt.completedAt : null,
    stale: ageHours === null || ageHours >= NIGHTLY_EARLY_WARNING_HOURS,
  };
}

function mergeDefined(defaults, options) {
  const merged = {...defaults};
  for (const [key, value] of Object.entries(options ?? {})) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/** Compute verifiable clean and qualified proof ages relative to `now`. */
export function summarizeProofFreshness(options = {}) {
  const opts = mergeDefined(PROOF_FRESHNESS_DEFAULTS, options);
  const nowMs = toInstantDate(opts.now).getTime();
  const {
    receipts, incompleteCitations, invalidProofs, citationStatus, proofSource, proofRefCount,
  } = loadValidatedReceipts(opts, nowMs);
  const cleanReceipt = newestReceipt(receipts, (r) => r.outcome === NIGHTLY_PROOF_OUTCOME_CLEAN);
  const qualifiedReceipt = newestReceipt(receipts, () => true);
  const clean = formatProofWindow(cleanReceipt, nowMs);
  const qualified = formatProofWindow(qualifiedReceipt, nowMs);
  return {
    lastCleanProofAgeHours: clean.ageHours, lastCleanProofStatus: clean.status,
    lastCleanProofSha: clean.sha, lastCleanProofAt: clean.at,
    lastQualifiedProofAgeHours: qualified.ageHours, lastQualifiedProofStatus: qualified.status,
    lastQualifiedProofSha: qualified.sha, lastQualifiedProofAt: qualified.at,
    lastQualifiedProofVerdict: qualifiedReceipt ? qualifiedReceipt.outcome : null,
    lastQualifiedOwnPassedOnRetry: qualifiedReceipt ? qualifiedReceipt.ownPassedOnRetry : null,
    lastQualifiedInheritedPassedOnRetry: qualifiedReceipt ?
      qualifiedReceipt.inheritedPassedOnRetry : null,
    staleCleanProof: clean.stale, staleQualifiedProof: qualified.stale,
    citationStatus, incompleteCitations, invalidProofs, proofSource, proofRefCount,
  };
}

function unknownOutstandingChanges(baseProofSha, headSha, reason) {
  return {
    state: NIGHTLY_FRESHNESS_STATE.UNKNOWN, reason, baseProofSha, headSha,
    commitCount: null, commits: [], pathCount: null, paths: [],
    behavioralPathCount: null, behavioralPaths: [], hasBehavioralChanges: null,
    earliestUnverifiedBehavioralChangeAt: null, unverifiedBehavioralChangeAgeHours: null,
  };
}

function earliestBehavioralCommitMs(commits, nowMs) {
  let earliest = null;
  for (const commit of commits) {
    if (typeof commit.committedAt !== 'string') continue;
    const ms = Date.parse(commit.committedAt);
    if (!Number.isFinite(ms) || ms > nowMs) continue;
    const paths = Array.isArray(commit.paths) ? commit.paths : null;
    if (paths && !paths.some((file) => !isInertPath(file))) continue;
    if (earliest === null || ms < earliest) earliest = ms;
  }
  return earliest;
}

function normalizeCommitRecord(entry) {
  return {
    sha: isValidSha(entry?.sha) ? entry.sha : null,
    subject: typeof entry?.subject === 'string' ?
      scrubDiagnosticExcerpt(entry.subject, NIGHTLY_MAX_EXCERPT_CHARS) : '',
    committedAt: typeof entry?.committedAt === 'string' ? entry.committedAt : null,
    paths: Array.isArray(entry?.paths) ?
      entry.paths.filter((file) => typeof file === 'string') : null,
  };
}

function parseGitCommitRecord(chunk) {
  const lines = chunk.split(CHAR.NEWLINE);
  const header = lines[0] ?? '';
  const firstTab = header.indexOf(CHAR.TAB);
  const secondTab = firstTab >= 0 ? header.indexOf(CHAR.TAB, firstTab + 1) : -1;
  if (firstTab < 0 || secondTab < 0) return null;
  const paths = lines.slice(1).map((line) => line.trim()).filter(Boolean);
  return {
    sha: header.slice(0, firstTab), committedAt: header.slice(firstTab + 1, secondTab),
    subject: header.slice(secondTab + 1), paths,
  };
}

function gitRangeFailure(result) {
  const timedOut = result?.error?.code === GIT_ARGS.TIMEOUT_CODE ||
    result?.signal === GIT_ARGS.TIMEOUT_SIGNAL;
  const reason = timedOut ? NIGHTLY_OUTSTANDING_CHANGES_REASON.GIT_RANGE_TIMEOUT :
    NIGHTLY_OUTSTANDING_CHANGES_REASON.GIT_RANGE_UNAVAILABLE;
  return {ok: false, reason};
}

function readGitOutstandingData({repoRoot, baseProofSha, headSha, git}) {
  const diffRes = git([...GIT_ARGS.DIFF, baseProofSha, headSha], {cwd: repoRoot});
  if (diffRes.status !== 0 || typeof diffRes.stdout !== 'string') return gitRangeFailure(diffRes);
  const paths = diffRes.stdout.split(CHAR.NEWLINE).map((line) => line.trim()).filter(Boolean);
  const range = `${baseProofSha}${CHAR.RANGE_DOTS}${headSha}`;
  const logRes = git([...GIT_ARGS.LOG, range], {cwd: repoRoot});
  if (logRes.status !== 0 || typeof logRes.stdout !== 'string') return gitRangeFailure(logRes);
  const commits = logRes.stdout.split(CHAR.RECORD_SEP)
    .map((chunk) => (chunk.trim() ? parseGitCommitRecord(chunk) : null)).filter(Boolean);
  return {ok: true, commits, paths};
}

function assembleOutstandingChanges({baseProofSha, headSha, commits, paths, nowMs}) {
  const uniquePaths = [...new Set(paths)].sort();
  const behavioralPaths = uniquePaths.filter((file) => !isInertPath(file));
  const hasBehavioralChanges = behavioralPaths.length > 0;
  const normalizedAll = commits.map(normalizeCommitRecord);
  const earliestMs = hasBehavioralChanges ? earliestBehavioralCommitMs(normalizedAll, nowMs) : null;
  const preview = normalizedAll.slice(0, NIGHTLY_MAX_OUTSTANDING_COMMITS);
  return {
    state: NIGHTLY_FRESHNESS_STATE.KNOWN, reason: REF_LAYOUT.NO_CHANGE_REASON,
    baseProofSha, headSha, commitCount: normalizedAll.length,
    commits: preview.map(({sha, subject, committedAt}) => ({sha, subject, committedAt})),
    pathCount: uniquePaths.length, paths: uniquePaths.slice(0, NIGHTLY_MAX_OUTSTANDING_PATHS),
    behavioralPathCount: behavioralPaths.length,
    behavioralPaths: behavioralPaths.slice(0, NIGHTLY_MAX_OUTSTANDING_PATHS), hasBehavioralChanges,
    earliestUnverifiedBehavioralChangeAt: earliestMs !== null ?
      new Date(earliestMs).toISOString() : null,
    unverifiedBehavioralChangeAgeHours: earliestMs !== null ? roundHours(nowMs - earliestMs) : null,
  };
}

const OUTSTANDING_CHANGES_DEFAULTS = Object.freeze({
  repoRoot: null, baseProofSha: null, headSha: null, changedCommits: null, changedPaths: null,
  now: () => new Date(), git: defaultGit,
});

function explicitOutstandingData(changedCommits, changedPaths) {
  const commits = Array.isArray(changedCommits) ? changedCommits : [];
  const paths = Array.isArray(changedPaths) ? changedPaths :
    commits.flatMap((commit) => (Array.isArray(commit?.paths) ? commit.paths : []));
  return {commits, paths};
}

/** Summarize commits and paths that have landed since the last verified proof. */
export function summarizeOutstandingChanges(options = {}) {
  const opts = mergeDefined(OUTSTANDING_CHANGES_DEFAULTS, options);
  const nowMs = toInstantDate(opts.now).getTime();
  const base = {baseProofSha: opts.baseProofSha, headSha: opts.headSha};
  const reasons = NIGHTLY_OUTSTANDING_CHANGES_REASON;
  const unknown = (reason) => unknownOutstandingChanges(opts.baseProofSha, opts.headSha, reason);
  if (Array.isArray(opts.changedCommits) || Array.isArray(opts.changedPaths)) {
    const data = explicitOutstandingData(opts.changedCommits, opts.changedPaths);
    return assembleOutstandingChanges({...base, commits: data.commits, paths: data.paths, nowMs});
  }
  if (!isValidSha(opts.baseProofSha)) return unknown(reasons.MISSING_BASE_PROOF);
  if (!isValidSha(opts.headSha)) return unknown(reasons.MISSING_HEAD_SHA);
  if (opts.baseProofSha === opts.headSha) {
    return assembleOutstandingChanges({...base, commits: [], paths: [], nowMs});
  }
  if (!hasRepoRoot(opts.repoRoot)) return unknown(reasons.MISSING_REPO_ROOT);
  const observed = readGitOutstandingData(opts);
  return observed.ok ?
    assembleOutstandingChanges({...base, commits: observed.commits, paths: observed.paths, nowMs}) :
    unknown(observed.reason);
}

function summarizeCoupledPairObligations(repoRoot, behavioralPaths, corpusComplete) {
  if (!behavioralPaths.length || !hasRepoRoot(repoRoot)) {
    return {coupledPairs: [], registryProblems: []};
  }
  const loaded = loadImpactContractRegistry(repoRoot);
  if (loaded.problems.length > 0) return {coupledPairs: [], registryProblems: loaded.problems};
  const evaluated = evaluateCoupledPairGuards(loaded.registry, behavioralPaths);
  const state = corpusComplete ?
    NIGHTLY_WITNESS_STATE.SATISFIED : NIGHTLY_WITNESS_STATE.OUTSTANDING;
  const coupledPairs = evaluated.touchedPairs.map((pair) => ({
    id: pair.id,
    changedPaths: [...new Set(Object.values(pair.matchedPaths).flat())].sort(),
    owedSubsystems: [...new Set(pair.oppositeOwnerSpecs
      .map((spec) => subsystemForSourcePath(spec).subsystem).filter(Boolean))].sort(),
    witnessTests: [...pair.witnessTests].sort(),
    state,
  }));
  return {coupledPairs, registryProblems: []};
}

/** Summarize convergence-probe and coupled-pair witness obligations owed to nightly. */
export function summarizeDeferredWitnesses({
  repoRoot, outstandingChanges, convergenceProbes, corpusComplete,
}) {
  const {coupledPairs, registryProblems} = summarizeCoupledPairObligations(
    repoRoot, outstandingChanges.behavioralPaths, corpusComplete,
  );
  const probes = convergenceProbes.probes.map(({path: probePath, disposition, reason}) => (
    {path: probePath, disposition, reason}
  ));
  const outstandingProbeCount = probes
    .filter((probe) => probe.disposition !== CONVERGENCE_PROBE_DISPOSITION.PASSED).length;
  const outstandingCoupledPairCount = coupledPairs
    .filter((pair) => pair.state !== NIGHTLY_WITNESS_STATE.SATISFIED).length;
  const outstandingCount = outstandingProbeCount + outstandingCoupledPairCount;
  return {
    convergenceProbes: probes, coupledPairs, registryProblems, outstandingProbeCount,
    outstandingCoupledPairCount, outstandingCount,
  };
}
