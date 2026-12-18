// Canonical attempt-identity, failure-classification, diagnostic-scrubbing,
// and retry-admission policy owner. Node built-ins only (bare-CI safe).
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIGEST_ALGORITHM = 'sha256';
const DIGEST_ENCODING = 'hex';
const UTF8 = 'utf8';
const SAFETY_SPINE_RELATIVE_PATH = 'test/shards/safety-spine.json';
const RETRY_DISPOSITIONS_RELATIVE_PATH = 'test/shards/retry-dispositions.json';
const RETRY_LEDGER_ENV = 'LAGRANGE_RETRY_LEDGER_FILE';
const RETRY_LEDGER_SCHEMA = 'lagrange-retry-budget-ledger/v1';
const MAX_EXCERPT_CHARS = 512;
const TRUNCATED_SUFFIX = '...[truncated]';
const REDACTED_MARKER = '[REDACTED]';
const DEFAULT_STAGE = 'test';
const DEFAULT_PURPOSE = 'verification';
const BACKSLASH = '\\';
const FORWARD_SLASH = '/';
const NEWLINE = '\n';
const TRANSIENT_SIGNALS = Object.freeze(['SIGKILL', 'SIGTERM', 'SIGHUP']);
const REQUIRED_DISPOSITION_FIELDS = Object.freeze([
  'id', 'file', 'scope', 'owner', 'reason', 'reviewedBy', 'expiresAt',
]);
const RETRY_REASON_TEXT = Object.freeze({
  INFRASTRUCTURE: 'infrastructure interruption without verdict',
  DELIVERY: 'delivery failure: repair evidence delivery without rerunning test',
});
const FIRST_ATTEMPT_NUMBER = 1;
const ATTEMPT_SUFFIX_PREFIX = '.attempt-';
const ALREADY_RETAINED_TAP = /\.attempt-\d+\.tap$/u;
const TAP_SUFFIX = '.tap';
const STDERR_SUFFIX = '.stderr';

const FAILURE_CLASS = Object.freeze({
  EXPECTED_NEGATIVE_CONTROL: 'expected_negative_control',
  INFRASTRUCTURE_INTERRUPTION: 'infrastructure_interruption',
  ASSERTION_FAILURE: 'assertion_failure',
  DELIVERY_FAILURE: 'delivery_failure',
  INCOMPLETE_CLEANUP: 'incomplete_cleanup',
  CONTRACT_VIOLATION: 'contract_violation',
  UNCLASSIFIED: 'unclassified',
});

const NON_RETRYABLE_DOMAIN = Object.freeze({
  SAFETY_SPINE: 'safety_spine',
  PROOF_INTEGRITY: 'proof_integrity',
  DURABILITY: 'durability',
  ORACLE: 'oracle',
  SAFETY: 'safety',
});

const PROOF_INTEGRITY_PATTERNS = Object.freeze([
  /^test\/release\/.+\.test\.js$/u,
  /^test\/scripts\/proof-.+\.test\.js$/u,
  /^test\/scripts\/incremental-release-proof\.test\.js$/u,
  /^test\/scripts\/execution-obligation-continuation\.test\.js$/u,
  /^test\/scripts\/lab-placement-execution-report-relay\.test\.js$/u,
  /^test\/scripts\/run-test-files\.test\.js$/u,
  /^test\/scripts\/push-gate-change-proof\.test\.js$/u,
  /^test\/scripts\/push-gate-execution-integrity\.test\.js$/u,
  /^test\/scripts\/step2-verdict-and-release-acceptance\.test\.js$/u,
  /^test\/scripts\/step3-stage1-planner-progress-deadlines\.test\.js$/u,
  /^test\/scripts\/step3-stage2-predecessor-recovery\.test\.js$/u,
  /^test\/scripts\/step6b-research-archive-and-publisher\.test\.js$/u,
  /^test\/scripts\/guard-test-scenario-runner\.test\.js$/u,
  /^test\/scripts\/delta-continuation-acceptance\.test\.js$/u,
  /^test\/scripts\/release-proof-identity\.test\.js$/u,
  /^test\/scripts\/release-publish-reconcile\.test\.js$/u,
  /^test\/scripts\/local-corpus\.test\.js$/u,
  /^test\/scripts\/publish-head\.test\.js$/u,
  /^test\/scripts\/pre-push-hook-control-flow\.test\.js$/u,
]);

const DURABILITY_PATTERNS = Object.freeze([
  /^test\/raft\//u,
  /^test\/invariants\//u,
  /^test\/convergence\//u,
  /(?:durability|wal|fsync|quorum|raft|consensus|fencing|linearizab)/iu,
]);

const ORACLE_PATTERNS = Object.freeze([
  /(?:oracle|reconcil|semantic-gate|correctness)/iu,
]);

const SAFETY_PATTERNS = Object.freeze([
  /(?:safety|invariant|lost-joiner|participant-release|cutover-pause|conflict-footprint)/iu,
]);

const ASSERTION_REASON_PATTERNS = Object.freeze([
  /TAP assertions failed/iu,
  /AssertionError/u,
  /ERR_ASSERTION/u,
  /^\s*not ok\b/mu,
]);

const CONTRACT_VIOLATION_PATTERNS = Object.freeze([
  /zero assertions/iu,
  /no assertions executed/iu,
  /TAP parser rejected the stream/iu,
  /unanalysed/iu,
  /preparation/iu,
  /skipped/iu,
  /todo/iu,
]);

const INCOMPLETE_CLEANUP_PATTERNS = Object.freeze([
  /incomplete cleanup/iu,
  /unclosed/iu,
  /leaked/iu,
  /shutdown failed/iu,
  /cleanup failed/iu,
]);

const DELIVERY_FAILURE_PATTERNS = Object.freeze([
  /delivery failure/iu,
  /upload failed/iu,
  /artifact upload/iu,
  /relay failed/iu,
]);

const RUNNER_INFRASTRUCTURE_REASON_PATTERNS = Object.freeze([
  /test process received SIG(?:KILL|TERM|HUP)/u,
  /ended by SIG(?:KILL|TERM|HUP)/u,
  /host disconnected/iu,
  /lost contact/iu,
  /thermal abort/iu,
  /machine lost/iu,
  /ssh transport/iu,
]);

const SECRET_SCRUB_PATTERNS = Object.freeze([
  /(?:gh[pousr]_[A-Za-z0-9_]{20,})/gu,
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]{16,})/giu,
  /(?:-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----)/gu,
  /(?:(?:api[_-]?key|token|secret|password)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{12,}['"]?)/giu,
]);

const safetySpineCache = new Map();

function normalizePosixPath(file) {
  return String(file || '').replaceAll(BACKSLASH, FORWARD_SLASH);
}

function loadSafetySpineSet(root) {
  const resolvedRoot = root ? path.resolve(root) : process.cwd();
  if (safetySpineCache.has(resolvedRoot)) return safetySpineCache.get(resolvedRoot);
  const spinePath = path.join(resolvedRoot, SAFETY_SPINE_RELATIVE_PATH);
  let files = new Set();
  if (fs.existsSync(spinePath)) {
    const parsed = JSON.parse(fs.readFileSync(spinePath, UTF8));
    if (Array.isArray(parsed?.tests)) {
      files = new Set(parsed.tests.map(normalizePosixPath));
    }
  }
  safetySpineCache.set(resolvedRoot, files);
  return files;
}

function matchesAnyPattern(text, patterns) {
  for (let index = 0; index < patterns.length; index += 1) {
    if (patterns[index].test(text)) return true;
  }
  return false;
}

/**
 * Identify whether a test file belongs to a non-retryable safety/durability/
 * oracle/proof-integrity domain whose failures stay blocking pending diagnosis.
 * @param {string} file
 * @param {{root?: string}} [options]
 * @return {string|null}
 */
export function blockingDomainOfFile(file, {root} = {}) {
  const normalized = normalizePosixPath(file);
  if (loadSafetySpineSet(root).has(normalized)) return NON_RETRYABLE_DOMAIN.SAFETY_SPINE;
  if (matchesAnyPattern(normalized, PROOF_INTEGRITY_PATTERNS)) {
    return NON_RETRYABLE_DOMAIN.PROOF_INTEGRITY;
  }
  if (matchesAnyPattern(normalized, DURABILITY_PATTERNS)) return NON_RETRYABLE_DOMAIN.DURABILITY;
  if (matchesAnyPattern(normalized, ORACLE_PATTERNS)) return NON_RETRYABLE_DOMAIN.ORACLE;
  if (matchesAnyPattern(normalized, SAFETY_PATTERNS)) return NON_RETRYABLE_DOMAIN.SAFETY;
  return null;
}

/**
 * Scrub credentials, tokens, and private keys and cap length on diagnostic text.
 * @param {string|null|undefined} text
 * @param {number} [maxChars]
 * @return {string|null}
 */
export function scrubDiagnosticExcerpt(text, maxChars = MAX_EXCERPT_CHARS) {
  if (typeof text !== 'string') return null;
  let cleaned = text;
  for (let index = 0; index < SECRET_SCRUB_PATTERNS.length; index += 1) {
    cleaned = cleaned.replace(SECRET_SCRUB_PATTERNS[index], REDACTED_MARKER);
  }
  cleaned = cleaned.trim();
  if (cleaned.length === 0) return null;
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - TRUNCATED_SUFFIX.length))}${TRUNCATED_SUFFIX}`;
}

function combinedAttemptText(attempt) {
  const parts = [];
  if (Array.isArray(attempt?.reasons)) {
    for (let index = 0; index < attempt.reasons.length; index += 1) {
      parts.push(String(attempt.reasons[index] ?? ''));
    }
  }
  if (typeof attempt?.firstFailureLine === 'string') parts.push(attempt.firstFailureLine);
  if (typeof attempt?.failureExcerpt === 'string') parts.push(attempt.failureExcerpt);
  if (typeof attempt?.stderr === 'string') parts.push(attempt.stderr);
  return parts.join(NEWLINE);
}

function classifyBlockingTextPatterns(text) {
  if (matchesAnyPattern(text, DELIVERY_FAILURE_PATTERNS)) return FAILURE_CLASS.DELIVERY_FAILURE;
  if (matchesAnyPattern(text, INCOMPLETE_CLEANUP_PATTERNS)) {
    return FAILURE_CLASS.INCOMPLETE_CLEANUP;
  }
  if (matchesAnyPattern(text, ASSERTION_REASON_PATTERNS)) return FAILURE_CLASS.ASSERTION_FAILURE;
  return null;
}

function reasonsOnlyText(attempt) {
  if (!Array.isArray(attempt?.reasons)) return '';
  return attempt.reasons.map((entry) => String(entry ?? '')).join(NEWLINE);
}

function isInfrastructureTransient(attempt) {
  if (attempt.timeout != null) return false;
  const cleanNonZeroExit = Number.isInteger(attempt.status) && attempt.status !== 0 &&
    !attempt.signal;
  if (cleanNonZeroExit) return false;
  if (TRANSIENT_SIGNALS.includes(attempt.signal)) return true;
  return matchesAnyPattern(reasonsOnlyText(attempt), RUNNER_INFRASTRUCTURE_REASON_PATTERNS);
}

/**
 * Classify a failed attempt record strictly from observed evidence (fail closed
 * to UNCLASSIFIED). Never trusts a claimed `infrastructure_interruption` without
 * corroborating process-level interruption evidence and zero blocking patterns.
 * @param {Object} attempt
 * @return {string}
 */
export function classifyAttemptFailure(attempt) {
  if (!attempt || typeof attempt !== 'object') return FAILURE_CLASS.UNCLASSIFIED;
  if (attempt.ok === true) {
    return attempt.expectedNegativeControl === true ?
      FAILURE_CLASS.EXPECTED_NEGATIVE_CONTROL : null;
  }
  const text = combinedAttemptText(attempt);
  const blockingClass = classifyBlockingTextPatterns(text);
  if (blockingClass !== null) return blockingClass;
  if (isInfrastructureTransient(attempt)) return FAILURE_CLASS.INFRASTRUCTURE_INTERRUPTION;
  if (matchesAnyPattern(text, CONTRACT_VIOLATION_PATTERNS)) {
    return FAILURE_CLASS.CONTRACT_VIOLATION;
  }
  const claimed = attempt.failureClass;
  if (typeof claimed === 'string' &&
      claimed !== FAILURE_CLASS.INFRASTRUCTURE_INTERRUPTION &&
      Object.values(FAILURE_CLASS).includes(claimed)) {
    return claimed;
  }
  return FAILURE_CLASS.UNCLASSIFIED;
}

function isValidDispositionEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  for (let index = 0; index < REQUIRED_DISPOSITION_FIELDS.length; index += 1) {
    const value = entry[REQUIRED_DISPOSITION_FIELDS[index]];
    if (typeof value !== 'string' || value.trim().length === 0) return false;
  }
  return !Number.isNaN(Date.parse(entry.expiresAt));
}

const NO_DISPOSITIONS = Object.freeze([]);

/**
 * Load reviewed non-safety fixture dispositions from disk (or explicit list).
 * @param {{root?: string, dispositions?: Array<Object>|null}} [options]
 * @return {Array<Object>}
 */
export function loadRetryDispositions({root, dispositions = null} = {}) {
  if (Array.isArray(dispositions)) return dispositions.filter(isValidDispositionEntry);
  const resolvedRoot = root ? path.resolve(root) : process.cwd();
  const filePath = path.join(resolvedRoot, RETRY_DISPOSITIONS_RELATIVE_PATH);
  if (!fs.existsSync(filePath)) return NO_DISPOSITIONS;
  const parsed = JSON.parse(fs.readFileSync(filePath, UTF8));
  return Array.isArray(parsed?.dispositions) ?
    parsed.dispositions.filter(isValidDispositionEntry) : NO_DISPOSITIONS;
}

function matchingDisposition(file, failureClass, {root, dispositions = null, nowMs = Date.now(),
  scope = null} = {}) {
  const normalized = normalizePosixPath(file);
  const entries = loadRetryDispositions({root, dispositions});
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (normalizePosixPath(entry.file) !== normalized) continue;
    if (Date.parse(entry.expiresAt) <= nowMs) continue;
    if (scope !== null && entry.scope !== scope) continue;
    const expectedClass = typeof entry.failureClass === 'string' && entry.failureClass.length > 0 ?
      entry.failureClass : entry.scope;
    if (expectedClass !== failureClass) continue;
    return entry;
  }
  return null;
}

/**
 * Decide whether a failed test attempt is eligible for bounded automatic retry
 * and `passed-qualified` admission. Fails closed on safety/durability/oracle/
 * proof-integrity domains and on assertion/unclassified/cleanup/delivery failures.
 * @param {string} file
 * @param {Object} attempt
 * @param {{root?: string, dispositions?: Array<Object>|null, nowMs?: number,
 *   scope?: string|null}} [options]
 * @return {{eligible: boolean, failureClass: string, blockingDomain: string|null,
 *   reason: string, dispositionId: string|null}}
 */
export function evaluateRetryEligibility(file, attempt, options = {}) {
  const failureClass = classifyAttemptFailure(attempt);
  const blockingDomain = blockingDomainOfFile(file, options);
  let decision;
  if (failureClass === FAILURE_CLASS.INFRASTRUCTURE_INTERRUPTION) {
    decision = {
      eligible: true,
      reason: RETRY_REASON_TEXT.INFRASTRUCTURE,
      dispositionId: null,
    };
  } else if (failureClass === FAILURE_CLASS.DELIVERY_FAILURE) {
    decision = {
      eligible: false,
      reason: RETRY_REASON_TEXT.DELIVERY,
      dispositionId: null,
    };
  } else if (blockingDomain !== null) {
    decision = {
      eligible: false,
      reason: `non-retryable domain: ${blockingDomain}`,
      dispositionId: null,
    };
  } else {
    const disposition = matchingDisposition(file, failureClass, options);
    decision = disposition !== null ?
      {
        eligible: true,
        reason: `reviewed non-safety disposition: ${disposition.id}`,
        dispositionId: disposition.id,
      } :
      {
        eligible: false,
        reason: `blocking failure class without reviewed disposition: ${failureClass}`,
        dispositionId: null,
      };
  }
  return {
    eligible: decision.eligible,
    failureClass,
    blockingDomain,
    reason: decision.reason,
    dispositionId: decision.dispositionId,
  };
}

function positiveRepetition(repetition) {
  return Number.isSafeInteger(repetition) && repetition > 0 ? repetition : 1;
}

function nonEmptyStringOr(value, fallback) {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

/**
 * Build a stable invocation identity record binding candidate, stage, test,
 * parameters, seed, repetition, and purpose.
 * @param {Object} fields
 * @return {Object}
 */
export function buildInvocationIdentity({
  candidateSha = null,
  stage = DEFAULT_STAGE,
  file,
  parameters = [],
  seed = null,
  repetition = 1,
  purpose = DEFAULT_PURPOSE,
} = {}) {
  const normalized = {
    candidateSha: candidateSha ?? null,
    stage: nonEmptyStringOr(String(stage || ''), DEFAULT_STAGE),
    file: normalizePosixPath(file),
    parameters: Array.isArray(parameters) ? parameters.map(String) : [],
    seed: seed ?? null,
    repetition: positiveRepetition(repetition),
    purpose: nonEmptyStringOr(String(purpose || ''), DEFAULT_PURPOSE),
  };
  const invocationId = createHash(DIGEST_ALGORITHM)
    .update(JSON.stringify(normalized))
    .digest(DIGEST_ENCODING);
  return Object.freeze({invocationId, ...normalized});
}

function buildEvidenceLocation(result) {
  const outputFile = typeof result?.outputFile === 'string' ? result.outputFile : null;
  const stderrFile = typeof result?.stderrFile === 'string' ? result.stderrFile : null;
  if (outputFile === null && stderrFile === null) return null;
  return {outputFile, stderrFile};
}

function attemptEnvironmentFields(result, context) {
  return {
    timestamp: nonEmptyStringOr(result?.timestamp, context.timestamp ?? null),
    host: nonEmptyStringOr(result?.host, context.host ?? os.hostname()),
    toolchain: nonEmptyStringOr(result?.toolchain, context.toolchain ?? process.version),
    status: result?.status ?? null,
    signal: result?.signal ?? null,
    timeout: result?.timeout ?? null,
    elapsedMs: Number.isFinite(result?.elapsedMs) ? result.elapsedMs : null,
  };
}

function scrubReasons(reasons) {
  return reasons.map((entry) => scrubDiagnosticExcerpt(String(entry ?? '')) ?? '');
}

function failureDiagnosticFields(result, reasons) {
  const rawFirst = nonEmptyStringOr(result?.firstFailureLine, reasons[0] ?? null);
  const firstFailureLine = rawFirst === null ? null : scrubDiagnosticExcerpt(rawFirst);
  const rawExcerpt = result?.failureExcerpt ?? result?.stderr ?? result?.output ?? null;
  const failureExcerpt = scrubDiagnosticExcerpt(rawExcerpt);
  const failureClass = classifyAttemptFailure({...result, reasons, firstFailureLine});
  return {
    firstFailureLine,
    failureClass,
    ...(failureExcerpt === null ? {} : {failureExcerpt}),
  };
}

/**
 * Normalize one attempt record while preserving first-divergence diagnostic
 * fields (timestamp, host, toolchain, exit/signal/timeout, firstFailureLine,
 * failureClass, retryReason, evidenceLocation, scrubbed failureExcerpt).
 * @param {Object} result
 * @param {number} attempt
 * @param {{host?: string, toolchain?: string, timestamp?: string,
 *   retryReason?: string|null}} [context]
 * @return {Object}
 */
export function normalizeAttemptRecord(result, attempt, context = {}) {
  const ok = result?.ok === true;
  const rawReasons = Array.isArray(result?.reasons) ? [...result.reasons] : [];
  const reasons = scrubReasons(rawReasons);
  const evidenceLocation = result?.evidenceLocation ?? buildEvidenceLocation(result);
  const base = {
    attempt,
    ok,
    assertions: Number(result?.assertions) || 0,
    reasons,
    ...attemptEnvironmentFields(result, context),
    ...(context.retryReason ? {retryReason: context.retryReason} : {}),
    ...(evidenceLocation === null ? {} : {evidenceLocation}),
  };
  return ok ? base : {...base, ...failureDiagnosticFields(result, reasons)};
}

/**
 * Move first-attempt TAP/stderr files aside without overwriting an earlier
 * `.attempt-1.*` capture, and repoint `result.outputFile`/`stderrFile` to the
 * preserved attempt files. Idempotent once already pointing to `.attempt-N.tap`.
 * @param {Object} result
 */
export function retainFirstAttemptArtifacts(result) {
  if (!result?.outputFile || ALREADY_RETAINED_TAP.test(result.outputFile) ||
      !fs.existsSync(result.outputFile)) return;
  const stem = result.outputFile.slice(0, -TAP_SUFFIX.length);
  let seq = FIRST_ATTEMPT_NUMBER;
  let retained = `${stem}${ATTEMPT_SUFFIX_PREFIX}${seq}${TAP_SUFFIX}`;
  while (fs.existsSync(retained)) {
    seq += 1;
    retained = `${stem}${ATTEMPT_SUFFIX_PREFIX}${seq}${TAP_SUFFIX}`;
  }
  fs.renameSync(result.outputFile, retained);
  result.outputFile = retained;
  if (result.stderrFile && fs.existsSync(result.stderrFile)) {
    const retainedStderr = `${retained}${STDERR_SUFFIX}`;
    fs.renameSync(result.stderrFile, retainedStderr);
    result.stderrFile = retainedStderr;
  }
}

/**
 * Partition failed runner results into retry-eligible and blocking-refused
 * lists through the canonical eligibility policy.
 * @param {Array<Object>} failedResults
 * @param {{root?: string, dispositions?: Array<Object>|null}} [options]
 * @return {{eligible: Array<{failed: Object, retryReason: string}>,
 *   blocked: Array<{failed: Object, reason: string, failureClass: string}>}}
 */
const RETRY_BUDGET_TEXT = Object.freeze({
  FILE_SPENT: 'retry budget already spent for file',
  GLOBAL_EXHAUSTED: 'retry budget exhausted across invocations',
});

function classifyCandidateOutcome(failed, options, state) {
  const check = evaluateRetryEligibility(failed.file, failed, options);
  if (!check.eligible) {
    state.refused.push({failed, reason: check.reason, failureClass: check.failureClass});
    return;
  }
  if (state.alreadyRetried?.has(failed.file)) {
    state.refused.push({
      failed, reason: RETRY_BUDGET_TEXT.FILE_SPENT, failureClass: check.failureClass,
    });
    return;
  }
  if (state.eligible.length >= state.maxBudget) {
    state.refused.push({
      failed, reason: RETRY_BUDGET_TEXT.GLOBAL_EXHAUSTED, failureClass: check.failureClass,
    });
    return;
  }
  state.eligible.push({failed, retryReason: check.reason});
}

export function partitionRetryCandidates(failedResults, options = {}) {
  const state = {
    eligible: [],
    refused: [],
    alreadyRetried: options.alreadyRetried instanceof Set ? options.alreadyRetried : null,
    maxBudget: Number.isInteger(options.maxBudget) ? options.maxBudget : Number.POSITIVE_INFINITY,
  };
  failedResults.forEach((failed) => classifyCandidateOutcome(failed, options, state));
  return {eligible: state.eligible, blocked: state.refused};
}

/**
 * Flatten and sequentially re-index merged attempt lists (1, 2, ...) without
 * mutating or discarding any fields from earlier attempts.
 * @param {Array<Object>} attempts
 * @return {Array<Object>}
 */
export function reindexAttempts(attempts) {
  return attempts.map((entry, index) => ({...entry, attempt: index + 1}));
}

function firstIneligibleFailure(file, failedItems, options) {
  const denied = failedItems
    .map((item) => evaluateRetryEligibility(file, item, options))
    .find((check) => !check.eligible);
  return denied ?? null;
}

/**
 * Validate retried pass admission for one file result: checks cross-run retry
 * budget (at most `maxFailedAttempts` failed attempts) and canonical retry
 * eligibility for every failed attempt (safety/durability/oracle/proof-integrity
 * domains and assertion/unclassified failures without reviewed disposition stay
 * blocking even after a second green run).
 * @param {Object} result
 * @param {{maxFailedAttempts?: number, root?: string, dispositions?: Array<Object>|null,
 *   retryNotAdmissibleCode: string, retryBudgetExceededCode: string}} options
 * @return {Array<{code: string, detail: string}>}
 */
export function retriedPassAdmissionProblems(result, {
  maxFailedAttempts = 1,
  root,
  dispositions = null,
  retryNotAdmissibleCode,
  retryBudgetExceededCode,
}) {
  const problems = [];
  const entries = Array.isArray(result?.attempts) ? result.attempts : [];
  const failedItems = entries.filter((entry) => entry?.ok !== true);
  if (failedItems.length > maxFailedAttempts) {
    problems.push({
      code: retryBudgetExceededCode,
      detail: `${result.file} (${failedItems.length} failed attempts > ${maxFailedAttempts})`,
    });
  }
  const denied = firstIneligibleFailure(result.file, failedItems, {root, dispositions});
  if (denied !== null) {
    problems.push({code: retryNotAdmissibleCode, detail: `${result.file} (${denied.reason})`});
  }
  return problems;
}

function indexLatestByFile(runs, runFilter = null) {
  const latestByFile = new Map();
  (runs ?? []).forEach((run) => {
    if (runFilter && !runFilter(run)) return;
    const items = run?.complete === true ? (run.results ?? []) : (run?.settled ?? []);
    items.forEach((item) => {
      if (item?.file) latestByFile.set(item.file, item);
    });
  });
  return latestByFile;
}

function isFileBlocking(file, latestByFile, options) {
  const entry = latestByFile.get(file);
  const failedEntry = Array.isArray(entry?.attempts) ?
    entry.attempts.find((item) => item?.ok !== true) : entry;
  return !evaluateRetryEligibility(file, failedEntry ?? {ok: false, reasons: []}, options).eligible;
}

/**
 * Return files from `failedFiles` whose latest failed attempt in `runs` is
 * non-retryable (must be investigated rather than auto-continued).
 * @param {Array<Object>} runs
 * @param {string[]} failedFiles
 * @param {{root?: string, dispositions?: Array<Object>|null, runFilter?: Function}} [options]
 * @return {string[]}
 */
export function nonRetryableFailedFiles(runs, failedFiles, options = {}) {
  const latestByFile = indexLatestByFile(runs, options.runFilter ?? null);
  return failedFiles.filter((file) => isFileBlocking(file, latestByFile, options));
}

/**
 * Determine whether an immutable historical attempt record predates detailed
 * first-attempt capture (missing failureClass/timestamp/host/firstFailureLine).
 * @param {Object} attempt
 * @return {boolean}
 */
export function isHistoricalAttemptIncomplete(attempt) {
  if (!attempt || typeof attempt !== 'object' || attempt.ok === true) return false;
  return typeof attempt.failureClass !== 'string' ||
    typeof attempt.timestamp !== 'string' ||
    typeof attempt.host !== 'string' ||
    typeof attempt.firstFailureLine !== 'string';
}

function parseLedgerFile(ledgerPath, sha) {
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, UTF8));
    if (parsed?.schema !== RETRY_LEDGER_SCHEMA) return [];
    if (sha && parsed.sha && parsed.sha !== sha) return [];
    return Array.isArray(parsed.files) ? parsed.files : [];
  } catch {
    return [];
  }
}

/**
 * Read the SHA-scoped diagnostic retry ledger persisted across retries,
 * continuations, and subsequent invocations. Returns an empty set when absent.
 * @param {string|null|undefined} ledgerPath
 * @param {string|null|undefined} sha
 * @return {Set<string>}
 */
export function readRetryLedger(ledgerPath, sha = null) {
  if (typeof ledgerPath !== 'string' || ledgerPath.length === 0) return new Set();
  return new Set(parseLedgerFile(ledgerPath, sha)
    .filter((entry) => typeof entry === 'string' && entry.length > 0));
}

/**
 * Atomically append newly retried files to the SHA-scoped diagnostic retry
 * ledger so retries, continuations, and subsequent invocations share one cap.
 * @param {string|null|undefined} ledgerPath
 * @param {string|null|undefined} sha
 * @param {string[]} files
 */
export function recordRetryLedger(ledgerPath, sha, files) {
  if (typeof ledgerPath !== 'string' || ledgerPath.length === 0 ||
      !Array.isArray(files) || files.length === 0) {
    return;
  }
  const used = readRetryLedger(ledgerPath, sha);
  for (let index = 0; index < files.length; index += 1) {
    if (typeof files[index] === 'string' && files[index].length > 0) used.add(files[index]);
  }
  fs.mkdirSync(path.dirname(ledgerPath), {recursive: true});
  const tmp = `${ledgerPath}.tmp-${process.pid}`;
  const payload = {
    schema: RETRY_LEDGER_SCHEMA,
    sha: sha ?? null,
    updatedAt: new Date().toISOString(),
    files: [...used].sort(),
  };
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, UTF8);
  fs.renameSync(tmp, ledgerPath);
}

export {
  FAILURE_CLASS,
  NON_RETRYABLE_DOMAIN,
  RETRY_DISPOSITIONS_RELATIVE_PATH,
  RETRY_LEDGER_ENV,
};
