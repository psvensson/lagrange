/**
 * Proof freshness, outstanding behavioral changes, canonical convergence-probe
 * roster, and coupled-pair deferred-witness owner for nightly coverage.
 */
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
import {isIncrementalCitation} from '../incremental-release-proof.js';
import {CONTRACTS, PROOF, RECEIPT_SCHEMA, REUSE} from '../proof-authority.js';
import {
  parseAnnotatedTag, summarizeEffectiveReceiptVerdict,
} from '../release-proof-obligations.js';
import {scrubDiagnosticExcerpt} from '../test-retry-policy.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const UTF8 = 'utf8';
const NEWLINE = '\n';
const TAB = '\t';
const COMMENT_PREFIX = '#';
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const PROOF_REF_PREFIX = 'refs/lagrange-proofs/';
const GIT_LIST_PROOFS = Object.freeze([
  'for-each-ref', '--format=%(refname)%09%(objectname)', PROOF_REF_PREFIX,
]);
const GIT_CAT_TAG = Object.freeze(['cat-file', 'tag']);
const GIT_REV_PARSE_HEAD = Object.freeze(['rev-parse', 'HEAD']);
const GIT_LOG_FORMAT = '--format=%x1e%H%x09%cI%x09%s';
const GIT_LOG_ARGS = Object.freeze(['log', GIT_LOG_FORMAT, '--name-only', '--no-renames']);
const GIT_DIFF_NAME_ONLY = Object.freeze(['diff', '--name-only', '--no-renames']);
const GIT_TIMEOUT_ERROR_CODE = 'ETIMEDOUT';
const GIT_TIMEOUT_SIGNAL = 'SIGTERM';
const UNKNOWN_REF_COUNT = null;
const GIT_RECORD_SEPARATOR = '\x1e';
const GIT_RANGE_DOTS = '..';
const GIT_ENV = Object.freeze({
  PATH: '/usr/bin:/bin',
  HOME: '/nonexistent',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
});
const GIT_TIMEOUT_MS = 15_000;
const TAG_OBJECT_TYPE_COMMIT = 'commit';
const ROUND_SCALE = 100;
const EMPTY_PROBES_ERROR = 'convergence probes shard is empty';
const NO_CHANGE_REASON = null;
const BEHAVIORAL_PROOF_IDS = new Set([PROOF.CORPUS_FULL, PROOF.RELEASE_FULL]);
const ALLOWED_PROOF_OUTCOMES = new Set([
  NIGHTLY_PROOF_OUTCOME_CLEAN,
  NIGHTLY_PROOF_OUTCOME_QUALIFIED,
]);
const CITATION_PROBLEM = Object.freeze({
  INVALID_REUSED: 'invalid-reused-proofs',
  NOT_CITABLE: 'cited-proof-not-citable',
  CYCLE: 'citation-cycle',
  UNAVAILABLE: 'cited-proof-unavailable',
  PROOF_ID_MISMATCH: 'cited-proof-id-mismatch',
  SUBJECT_MISMATCH: 'cited-proof-subject-mismatch',
});

function defaultGit(args, {cwd}) {
  return spawnGit(args, {cwd, env: GIT_ENV, encoding: UTF8, timeout: GIT_TIMEOUT_MS});
}

function toInstantDate(now) {
  if (now instanceof Date) return now;
  if (typeof now === 'number' || typeof now === 'string') return new Date(now);
  return now();
}

function roundHours(milliseconds) {
  return Math.round((milliseconds / NIGHTLY_MS_PER_HOUR) * ROUND_SCALE) / ROUND_SCALE;
}

function isValidSha(value) {
  return typeof value === 'string' && SHA_PATTERN.test(value);
}

/**
 * Load the canonical convergence-probe test paths from
 * `test/shards/convergence-probes.txt`. Fails closed when absent or empty.
 * @param {string} [repoRoot]
 * @return {readonly string[]}
 */
export function loadCanonicalConvergenceProbes(repoRoot = REPO_ROOT) {
  const shardFile = path.join(repoRoot, CONVERGENCE_PROBES_SHARD_PATH);
  const raw = fs.readFileSync(shardFile, UTF8);
  const probes = [];
  for (const line of raw.split(NEWLINE)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(COMMENT_PREFIX)) continue;
    probes.push(trimmed);
  }
  if (probes.length === 0) throw new Error(EMPTY_PROBES_ERROR);
  return Object.freeze(probes);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Resolve the canonical 40-char `HEAD` commit SHA from `repoRoot`, or `null`
 * when Git or HEAD is unavailable.
 * @param {{repoRoot?: string, git?: Function}} [options]
 * @return {string|null}
 */
export function resolveGitHeadSha({repoRoot = REPO_ROOT, git = defaultGit} = {}) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return null;
  const result = git(GIT_REV_PARSE_HEAD, {cwd: repoRoot});
  if (result.status !== 0 || typeof result.stdout !== 'string') return null;
  const sha = result.stdout.trim();
  return isValidSha(sha) ? sha : null;
}

function validProofTagHeaders(parsed) {
  if (!parsed.ok || parsed.receipt?.schema !== RECEIPT_SCHEMA) return false;
  return parsed.headers?.type === TAG_OBJECT_TYPE_COMMIT &&
    parsed.headers?.object === parsed.receipt?.subjectSha;
}

function loadGitTagObject(objectSha, repoRoot, git) {
  if (!isValidSha(objectSha) || typeof repoRoot !== 'string' || repoRoot.length === 0) return null;
  const tagRead = git([...GIT_CAT_TAG, objectSha], {cwd: repoRoot});
  if (tagRead.status !== 0 || typeof tagRead.stdout !== 'string') return null;
  const parsed = parseAnnotatedTag(tagRead.stdout);
  if (!validProofTagHeaders(parsed)) return null;
  return {objectSha, receipt: parsed.receipt};
}

function extractReceiptCandidate(entry) {
  if (!isPlainObject(entry)) return null;
  const refName = typeof entry.refName === 'string' ? entry.refName : '';
  if (isPlainObject(entry.receipt)) {
    return {
      objectSha: isValidSha(entry.objectSha) ? entry.objectSha : null,
      refName,
      receipt: entry.receipt,
    };
  }
  return {
    objectSha: isValidSha(entry.objectSha) ? entry.objectSha : null,
    refName,
    receipt: entry,
  };
}

function createReceiptStore({entries, repoRoot, git}) {
  const byObjectSha = new Map();
  for (const entry of entries) {
    if (entry?.objectSha) byObjectSha.set(entry.objectSha, entry);
  }
  return {
    loadByObjectSha(objectSha) {
      if (!isValidSha(objectSha)) return null;
      if (byObjectSha.has(objectSha)) return byObjectSha.get(objectSha);
      const loaded = loadGitTagObject(objectSha, repoRoot, git);
      byObjectSha.set(objectSha, loaded);
      return loaded;
    },
  };
}

function baseReceiptInfo(receipt, nowMs) {
  if (!isPlainObject(receipt) || !BEHAVIORAL_PROOF_IDS.has(receipt.proofId)) return null;
  if (receipt.reuse !== REUSE.IMMUTABLE_SHA || !isValidSha(receipt.subjectSha)) return null;
  const completedMs = typeof receipt.completedAt === 'string' ? Date.parse(receipt.completedAt) : NaN;
  if (!Number.isFinite(completedMs) || completedMs > nowMs) return null;
  return {completedMs};
}

function citedSubjectMatches(cited, citedReceipt, parentReceipt) {
  if (isIncrementalCitation(cited)) {
    return isValidSha(cited.baseSha) && citedReceipt.subjectSha === cited.baseSha;
  }
  return citedReceipt.subjectSha === parentReceipt.subjectSha;
}

const CITATION_PRECHECKS = Object.freeze([
  {
    reason: CITATION_PROBLEM.NOT_CITABLE,
    failed: ({validRef}) => !validRef,
  },
  {
    reason: CITATION_PROBLEM.CYCLE,
    failed: ({cited, visiting}) => visiting.has(cited.objectSha),
  },
  {
    reason: CITATION_PROBLEM.UNAVAILABLE,
    failed: ({loaded}) => !loaded,
  },
  {
    reason: CITATION_PROBLEM.PROOF_ID_MISMATCH,
    failed: ({cited, loaded}) => loaded.receipt.proofId !== cited.proofId,
  },
  {
    reason: CITATION_PROBLEM.SUBJECT_MISMATCH,
    failed: ({cited, loaded, parentReceipt}) =>
      !citedSubjectMatches(cited, loaded.receipt, parentReceipt),
  },
]);

function validateSingleCitation(cited, parentReceipt, contract, store, nowMs, visiting) {
  const validRef = isPlainObject(cited) && isValidSha(cited.objectSha) &&
    Boolean(contract?.citableProofs?.includes(cited.proofId));
  const loaded = validRef && !visiting.has(cited.objectSha) ?
    store.loadByObjectSha(cited.objectSha) :
    null;
  const context = {cited, parentReceipt, validRef, loaded, visiting};
  const failed = CITATION_PRECHECKS.find((rule) => rule.failed(context));
  if (failed) return {ok: false, reason: failed.reason};
  const nextVisiting = new Set(visiting);
  nextVisiting.add(cited.objectSha);
  const resolved = resolveValidatedReceipt(loaded, store, nowMs, nextVisiting);
  return resolved.ok ? {
    ok: true,
    citation: {
      proofId: cited.proofId,
      objectSha: cited.objectSha,
      subjectSha: loaded.receipt.subjectSha,
      receipt: loaded.receipt,
    },
    outcome: resolved.normalized.outcome,
  } : {ok: false, reason: resolved.reason ?? CITATION_PROBLEM.UNAVAILABLE};
}

function resolveReceiptCitations(receipt, store, nowMs, visiting) {
  const reused = receipt.execution?.summary?.reusedProofs;
  if (reused === undefined || reused === null) {
    return {ok: true, citations: [], anyCitedQualified: false};
  }
  if (!Array.isArray(reused)) {
    return {ok: false, reason: CITATION_PROBLEM.INVALID_REUSED};
  }
  const contract = CONTRACTS[receipt.proofId];
  const citations = [];
  let anyCitedQualified = false;
  for (const cited of reused) {
    const checked = validateSingleCitation(cited, receipt, contract, store, nowMs, visiting);
    if (!checked.ok) return checked;
    citations.push(checked.citation);
    if (checked.outcome === NIGHTLY_PROOF_OUTCOME_QUALIFIED) anyCitedQualified = true;
  }
  return {ok: true, citations, anyCitedQualified};
}

function resolveValidatedReceipt(candidate, store, nowMs, visiting) {
  const receipt = candidate?.receipt;
  const info = baseReceiptInfo(receipt, nowMs);
  if (!info) return {ok: false, ignored: true};
  const citationResult = resolveReceiptCitations(receipt, store, nowMs, visiting);
  if (!citationResult.ok) {
    return {
      ok: false,
      ignored: false,
      reason: citationResult.reason,
      proofId: receipt.proofId,
      sha: receipt.subjectSha,
    };
  }
  const verdict = summarizeEffectiveReceiptVerdict(receipt, citationResult.citations);
  if (!ALLOWED_PROOF_OUTCOMES.has(verdict.effectiveVerdict)) return {ok: false, ignored: true};
  const isQualified = verdict.effectiveVerdict === NIGHTLY_PROOF_OUTCOME_QUALIFIED ||
    citationResult.anyCitedQualified;
  return {
    ok: true,
    normalized: {
      proofId: receipt.proofId,
      sha: receipt.subjectSha,
      refName: typeof candidate?.refName === 'string' ? candidate.refName : '',
      outcome: isQualified ? NIGHTLY_PROOF_OUTCOME_QUALIFIED : NIGHTLY_PROOF_OUTCOME_CLEAN,
      completedAt: new Date(info.completedMs).toISOString(),
      completedMs: info.completedMs,
      inheritedPassedOnRetry: verdict.inheritedPassedOnRetry,
    },
  };
}

function resolveCitationStatus(incompleteCount, verifiedCount) {
  if (incompleteCount > 0) return NIGHTLY_CITATION_STATUS.INCOMPLETE;
  return verifiedCount > 0 ? NIGHTLY_CITATION_STATUS.VERIFIED : NIGHTLY_CITATION_STATUS.UNKNOWN;
}

function evaluateCandidateStore(entries, store, nowMs) {
  const receipts = [];
  const incompleteCitations = [];
  for (const entry of entries) {
    const visiting = new Set(entry?.objectSha ? [entry.objectSha] : []);
    const resolved = resolveValidatedReceipt(entry, store, nowMs, visiting);
    if (resolved.ok) {
      receipts.push(resolved.normalized);
    } else if (!resolved.ignored) {
      incompleteCitations.push({
        proofId: resolved.proofId,
        sha: resolved.sha,
        reason: resolved.reason,
      });
    }
  }
  const citationStatus = resolveCitationStatus(incompleteCitations.length, receipts.length);
  return {receipts, incompleteCitations, citationStatus};
}

function readGitTagEntries(repoRoot, git) {
  const listed = git(GIT_LIST_PROOFS, {cwd: repoRoot});
  if (listed.status !== 0 || typeof listed.stdout !== 'string') {
    return {entries: null, proofRefCount: UNKNOWN_REF_COUNT};
  }
  const seenOids = new Set();
  const entries = [];
  let proofRefCount = 0;
  for (const line of listed.stdout.split(NEWLINE)) {
    if (!line.trim()) continue;
    const parts = line.split(TAB);
    const refName = parts.length === 2 ? parts[0] : '';
    const objectSha = parts.length === 2 ? parts[1] : null;
    if (!isValidSha(objectSha)) continue;
    proofRefCount += 1;
    if (seenOids.has(objectSha)) continue;
    seenOids.add(objectSha);
    const loaded = loadGitTagObject(objectSha, repoRoot, git);
    if (loaded) entries.push({...loaded, refName});
  }
  return {entries, proofRefCount};
}

const PROOF_FRESHNESS_DEFAULTS = Object.freeze({
  now: () => new Date(),
  proofReceipts: null,
  repoRoot: null,
  readGitProofs: false,
  git: defaultGit,
});

function buildProofInventory(evaluated, proofSource, proofRefCount) {
  return {...evaluated, proofSource, proofRefCount};
}

function emptyProofInventory(proofSource, proofRefCount) {
  return {
    receipts: [],
    incompleteCitations: [],
    citationStatus: NIGHTLY_CITATION_STATUS.UNKNOWN,
    proofSource,
    proofRefCount,
  };
}

function loadValidatedReceipts(opts, nowMs) {
  if (Array.isArray(opts.proofReceipts)) {
    const entries = opts.proofReceipts.map(extractReceiptCandidate).filter(Boolean);
    const store = createReceiptStore({entries, repoRoot: opts.repoRoot, git: opts.git});
    return buildProofInventory(
      evaluateCandidateStore(entries, store, nowMs),
      NIGHTLY_PROOF_SOURCE.EXPLICIT_RECEIPTS,
      opts.proofReceipts.length,
    );
  }
  if (opts.readGitProofs && typeof opts.repoRoot === 'string' && opts.repoRoot.length > 0) {
    const {entries, proofRefCount} = readGitTagEntries(opts.repoRoot, opts.git);
    if (entries === null) {
      return emptyProofInventory(NIGHTLY_PROOF_SOURCE.LOCAL_GIT_REFS, UNKNOWN_REF_COUNT);
    }
    const store = createReceiptStore({entries, repoRoot: opts.repoRoot, git: opts.git});
    return buildProofInventory(
      evaluateCandidateStore(entries, store, nowMs),
      NIGHTLY_PROOF_SOURCE.LOCAL_GIT_REFS,
      proofRefCount,
    );
  }
  return emptyProofInventory(NIGHTLY_PROOF_SOURCE.NONE, 0);
}

function compareLexical(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isNewerReceipt(candidate, current) {
  if (!current) return true;
  if (candidate.completedMs !== current.completedMs) {
    return candidate.completedMs > current.completedMs;
  }
  const shaOrder = compareLexical(candidate.sha, current.sha);
  if (shaOrder !== 0) return shaOrder > 0;
  const proofIdOrder = compareLexical(candidate.proofId, current.proofId);
  if (proofIdOrder !== 0) return proofIdOrder > 0;
  return compareLexical(candidate.refName ?? '', current.refName ?? '') > 0;
}

function newestReceipt(receipts, filterFn) {
  let newest = null;
  for (const receipt of receipts) {
    if (!filterFn(receipt)) continue;
    if (isNewerReceipt(receipt, newest)) newest = receipt;
  }
  return newest;
}

function formatProofWindow(receipt, nowMs) {
  const ageHours = receipt ? roundHours(nowMs - receipt.completedMs) : null;
  return {
    ageHours,
    status: receipt ? NIGHTLY_FRESHNESS_STATE.KNOWN : NIGHTLY_FRESHNESS_STATE.UNKNOWN,
    sha: receipt ? receipt.sha : null,
    at: receipt ? receipt.completedAt : null,
    stale: ageHours === null || ageHours >= NIGHTLY_EARLY_WARNING_HOURS,
  };
}

/**
 * Compute verifiable clean and qualified proof ages relative to `now`.
 * Missing or unverifiable proof history always yields `null` / `'unknown'`.
 * @param {Object} [options]
 * @return {Object}
 */
function mergeDefined(defaults, options) {
  const merged = {...defaults};
  if (!options) return merged;
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

export function summarizeProofFreshness(options = {}) {
  const opts = mergeDefined(PROOF_FRESHNESS_DEFAULTS, options);
  const nowMs = toInstantDate(opts.now).getTime();
  const {
    receipts, incompleteCitations, citationStatus, proofSource, proofRefCount,
  } = loadValidatedReceipts(opts, nowMs);
  const clean = formatProofWindow(
    newestReceipt(receipts, (r) => r.outcome === NIGHTLY_PROOF_OUTCOME_CLEAN), nowMs,
  );
  const qualified = formatProofWindow(newestReceipt(receipts, () => true), nowMs);
  return {
    lastCleanProofAgeHours: clean.ageHours,
    lastCleanProofStatus: clean.status,
    lastCleanProofSha: clean.sha,
    lastCleanProofAt: clean.at,
    lastQualifiedProofAgeHours: qualified.ageHours,
    lastQualifiedProofStatus: qualified.status,
    lastQualifiedProofSha: qualified.sha,
    lastQualifiedProofAt: qualified.at,
    staleCleanProof: clean.stale,
    staleQualifiedProof: qualified.stale,
    citationStatus,
    incompleteCitations,
    proofSource,
    proofRefCount,
  };
}

function unknownOutstandingChanges(baseProofSha, headSha, reason) {
  return {
    state: NIGHTLY_FRESHNESS_STATE.UNKNOWN,
    reason,
    baseProofSha,
    headSha,
    commitCount: null,
    commits: [],
    pathCount: null,
    paths: [],
    behavioralPathCount: null,
    behavioralPaths: [],
    hasBehavioralChanges: null,
    earliestUnverifiedBehavioralChangeAt: null,
    unverifiedBehavioralChangeAgeHours: null,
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
  const lines = chunk.split(NEWLINE);
  const header = lines[0] ?? '';
  const firstTab = header.indexOf(TAB);
  const secondTab = firstTab >= 0 ? header.indexOf(TAB, firstTab + 1) : -1;
  if (firstTab < 0 || secondTab < 0) return null;
  const paths = [];
  for (let index = 1; index < lines.length; index += 1) {
    const file = lines[index].trim();
    if (file.length > 0) paths.push(file);
  }
  return {
    sha: header.slice(0, firstTab),
    committedAt: header.slice(firstTab + 1, secondTab),
    subject: header.slice(secondTab + 1),
    paths,
  };
}

function isGitTimeoutResult(result) {
  return result?.error?.code === GIT_TIMEOUT_ERROR_CODE ||
    result?.signal === GIT_TIMEOUT_SIGNAL;
}

function gitRangeFailure(result) {
  return {
    ok: false,
    reason: isGitTimeoutResult(result) ?
      NIGHTLY_OUTSTANDING_CHANGES_REASON.GIT_RANGE_TIMEOUT :
      NIGHTLY_OUTSTANDING_CHANGES_REASON.GIT_RANGE_UNAVAILABLE,
  };
}

function readGitOutstandingData({repoRoot, baseProofSha, headSha, git}) {
  const range = `${baseProofSha}${GIT_RANGE_DOTS}${headSha}`;
  const diffResult = git([...GIT_DIFF_NAME_ONLY, baseProofSha, headSha], {cwd: repoRoot});
  if (diffResult.status !== 0 || typeof diffResult.stdout !== 'string') {
    return gitRangeFailure(diffResult);
  }
  const paths = diffResult.stdout.split(NEWLINE).map((line) => line.trim()).filter(Boolean);
  const logResult = git([...GIT_LOG_ARGS, range], {cwd: repoRoot});
  if (logResult.status !== 0 || typeof logResult.stdout !== 'string') {
    return gitRangeFailure(logResult);
  }
  const commits = [];
  for (const chunk of logResult.stdout.split(GIT_RECORD_SEPARATOR)) {
    if (!chunk.trim()) continue;
    const record = parseGitCommitRecord(chunk);
    if (record) commits.push(record);
  }
  return {ok: true, commits, paths};
}

function assembleOutstandingChanges({baseProofSha, headSha, commits, paths, nowMs}) {
  const uniquePaths = [...new Set(paths)].sort();
  const behavioralPaths = uniquePaths.filter((file) => !isInertPath(file));
  const hasBehavioralChanges = behavioralPaths.length > 0;
  const normalizedAll = commits.map(normalizeCommitRecord);
  const earliestMs = hasBehavioralChanges ? earliestBehavioralCommitMs(normalizedAll, nowMs) :
    null;
  const preview = normalizedAll.slice(0, NIGHTLY_MAX_OUTSTANDING_COMMITS);
  return {
    state: NIGHTLY_FRESHNESS_STATE.KNOWN,
    reason: NO_CHANGE_REASON,
    baseProofSha,
    headSha,
    commitCount: normalizedAll.length,
    commits: preview.map(({sha, subject, committedAt}) => ({sha, subject, committedAt})),
    pathCount: uniquePaths.length,
    paths: uniquePaths.slice(0, NIGHTLY_MAX_OUTSTANDING_PATHS),
    behavioralPathCount: behavioralPaths.length,
    behavioralPaths: behavioralPaths.slice(0, NIGHTLY_MAX_OUTSTANDING_PATHS),
    hasBehavioralChanges,
    earliestUnverifiedBehavioralChangeAt: earliestMs !== null ?
      new Date(earliestMs).toISOString() : null,
    unverifiedBehavioralChangeAgeHours: earliestMs !== null ?
      roundHours(nowMs - earliestMs) : null,
  };
}

const OUTSTANDING_CHANGES_DEFAULTS = Object.freeze({
  repoRoot: null,
  baseProofSha: null,
  headSha: null,
  changedCommits: null,
  changedPaths: null,
  now: () => new Date(),
  git: defaultGit,
});

function explicitOutstandingData(changedCommits, changedPaths) {
  const commits = Array.isArray(changedCommits) ? changedCommits : [];
  const paths = Array.isArray(changedPaths) ? changedPaths :
    commits.flatMap((commit) => (Array.isArray(commit?.paths) ? commit.paths : []));
  return {commits, paths};
}

/**
 * Summarize commits and paths that have landed since the last verified proof.
 * @param {Object} [options]
 * @return {Object}
 */
export function summarizeOutstandingChanges(options = {}) {
  const opts = mergeDefined(OUTSTANDING_CHANGES_DEFAULTS, options);
  const nowMs = toInstantDate(opts.now).getTime();
  if (Array.isArray(opts.changedCommits) || Array.isArray(opts.changedPaths)) {
    const data = explicitOutstandingData(opts.changedCommits, opts.changedPaths);
    return assembleOutstandingChanges({
      baseProofSha: opts.baseProofSha, headSha: opts.headSha,
      commits: data.commits, paths: data.paths, nowMs,
    });
  }
  if (!isValidSha(opts.baseProofSha)) {
    return unknownOutstandingChanges(
      opts.baseProofSha, opts.headSha, NIGHTLY_OUTSTANDING_CHANGES_REASON.MISSING_BASE_PROOF,
    );
  }
  if (!isValidSha(opts.headSha)) {
    return unknownOutstandingChanges(
      opts.baseProofSha, opts.headSha, NIGHTLY_OUTSTANDING_CHANGES_REASON.MISSING_HEAD_SHA,
    );
  }
  if (opts.baseProofSha === opts.headSha) {
    return assembleOutstandingChanges({
      baseProofSha: opts.baseProofSha, headSha: opts.headSha, commits: [], paths: [], nowMs,
    });
  }
  if (typeof opts.repoRoot !== 'string' || opts.repoRoot.length === 0) {
    return unknownOutstandingChanges(
      opts.baseProofSha, opts.headSha, NIGHTLY_OUTSTANDING_CHANGES_REASON.MISSING_REPO_ROOT,
    );
  }
  const observed = readGitOutstandingData(opts);
  if (observed.ok) {
    return assembleOutstandingChanges({
      baseProofSha: opts.baseProofSha, headSha: opts.headSha,
      commits: observed.commits, paths: observed.paths, nowMs,
    });
  }
  return unknownOutstandingChanges(opts.baseProofSha, opts.headSha, observed.reason);
}

function summarizeCoupledPairObligations(repoRoot, behavioralPaths, corpusComplete) {
  if (!behavioralPaths.length || typeof repoRoot !== 'string' || !repoRoot.length) {
    return {coupledPairs: [], registryProblems: []};
  }
  const loaded = loadImpactContractRegistry(repoRoot);
  if (loaded.problems.length > 0) {
    return {coupledPairs: [], registryProblems: loaded.problems};
  }
  const evaluated = evaluateCoupledPairGuards(loaded.registry, behavioralPaths);
  const state = corpusComplete ? NIGHTLY_WITNESS_STATE.SATISFIED :
    NIGHTLY_WITNESS_STATE.OUTSTANDING;
  const coupledPairs = evaluated.touchedPairs.map((pair) => {
    const changed = new Set();
    for (const paths of Object.values(pair.matchedPaths)) {
      for (const file of paths) changed.add(file);
    }
    const owedSubsystems = new Set();
    for (const ownerSpec of pair.oppositeOwnerSpecs) {
      const resolved = subsystemForSourcePath(ownerSpec).subsystem;
      if (resolved) owedSubsystems.add(resolved);
    }
    return {
      id: pair.id,
      changedPaths: [...changed].sort(),
      owedSubsystems: [...owedSubsystems].sort(),
      witnessTests: [...pair.witnessTests].sort(),
      state,
    };
  });
  return {coupledPairs, registryProblems: []};
}

/**
 * Summarize convergence-probe and coupled-pair witness obligations owed to nightly.
 * @param {{repoRoot: string, outstandingChanges: Object,
 *   convergenceProbes: Object, corpusComplete: boolean}} input
 * @return {Object}
 */
export function summarizeDeferredWitnesses({
  repoRoot, outstandingChanges, convergenceProbes, corpusComplete,
}) {
  const {coupledPairs, registryProblems} = summarizeCoupledPairObligations(
    repoRoot, outstandingChanges.behavioralPaths, corpusComplete,
  );
  const outstandingProbes = convergenceProbes.probes.filter((probe) =>
    probe.disposition !== CONVERGENCE_PROBE_DISPOSITION.PASSED);
  const outstandingCoupledPairs = coupledPairs.filter((pair) =>
    pair.state !== NIGHTLY_WITNESS_STATE.SATISFIED);
  return {
    convergenceProbes: convergenceProbes.probes.map((probe) => ({
      path: probe.path, disposition: probe.disposition, reason: probe.reason,
    })),
    coupledPairs,
    registryProblems,
    outstandingProbeCount: outstandingProbes.length,
    outstandingCoupledPairCount: outstandingCoupledPairs.length,
    outstandingCount: outstandingProbes.length + outstandingCoupledPairs.length,
  };
}
