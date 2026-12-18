// Atomic persistence and strict binding validation for predecessor proof progress.
// Stage 1 persists settled predecessor progress atomically and validates every
// bound input; Stage 2 activates validated consumption from a supporting base.

import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {
  buildPredecessorProgressBinding,
  computePredecessorPlanDigest,
  digestValue,
  fileDigestOrNull,
  firstBindingMismatch,
  sha256,
} from './predecessor-progress-binding.js';
import {
  LIVE_CHECK_MOVIELENS,
  LIVE_PHASE_STATUS,
  OBLIGATION_PASSED,
  PREDECESSOR_PROGRESS_CAPABILITY,
  PREDECESSOR_PROGRESS_DIRECTORY,
  PREDECESSOR_PROGRESS_FILES,
  PREDECESSOR_PROGRESS_REFUSAL,
  PREDECESSOR_PROGRESS_SCHEMA,
  PREDECESSOR_PROGRESS_TTL_MS,
} from './predecessor-progress-constants.js';
import {readExecutionRuns} from './test-execution-report.js';
import {evaluateRetryEligibility} from './test-retry-policy.js';

export {
  LIVE_PHASE_STATUS,
  PREDECESSOR_PROGRESS_CAPABILITY,
  PREDECESSOR_PROGRESS_DIRECTORY,
  PREDECESSOR_PROGRESS_FILES,
  PREDECESSOR_PROGRESS_REFUSAL,
  PREDECESSOR_PROGRESS_SCHEMA,
  PREDECESSOR_PROGRESS_TTL_MS,
  buildPredecessorProgressBinding,
  computePredecessorPlanDigest,
};

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySort = Function.call.bind(Array.prototype.sort);
const jsonParse = JSON.parse.bind(JSON);
const jsonStringify = JSON.stringify.bind(JSON);
const mathMax = Math.max;
const objectKeys = Object.keys;
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);

const UTF8 = 'utf8';
const NEWLINE = '\n';
const EMPTY = '';
const EXIT_SUCCESS = 0;
const KEY_DIGEST_LENGTH = 16;
const KEY_SEPARATOR = '-';
const RETENTION_KEEP = 20;
const TMP_SUFFIX = '.tmp';
const COMMON_DIR_ARGS = Object.freeze(['rev-parse', '--git-common-dir']);
const DEFAULT_ROUTE = 'predecessor';
const WRITE_MODE = 'w';
const DOT_PREFIX = '.';
const WORKER_STATUS_CLOSED = 'closed';
const NO_STATE_REFUSAL = null;
const UNPARSED_STATE = null;
const ZERO_ASSERTION_FAILURE_CLASS = 'zero-assertion-pass';
const ZERO_ASSERTION_REASON = 'zero assertions executed on passing exit';

function gitCommonDir(checkoutRoot, git) {
  const result = git([...COMMON_DIR_ARGS], {
    cwd: checkoutRoot, encoding: UTF8, env: gitProcessEnvironment(),
  });
  return result?.status === EXIT_SUCCESS ?
    path.resolve(checkoutRoot, stringTrim(String(result.stdout ?? EMPTY))) : null;
}

export function predecessorProgressDirectory({
  checkoutRoot, candidateSha, bindingDigest, git = spawnGit,
}) {
  const common = gitCommonDir(checkoutRoot, git);
  if (common === null) return null;
  const key = stringSlice(String(bindingDigest), 0, KEY_DIGEST_LENGTH);
  return path.join(common, PREDECESSOR_PROGRESS_DIRECTORY,
    `${candidateSha}${KEY_SEPARATOR}${key}`);
}

function writeFileAtomic(targetPath, content) {
  const directory = path.dirname(targetPath);
  fs.mkdirSync(directory, {recursive: true});
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}${TMP_SUFFIX}`;
  let renamed = false;
  let fdOpen = false;
  const fd = fs.openSync(tmpPath, WRITE_MODE);
  fdOpen = true;
  try {
    fs.writeFileSync(fd, content, UTF8);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fdOpen = false;
    fs.renameSync(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (fdOpen) fs.closeSync(fd);
    if (!renamed && fs.existsSync(tmpPath)) fs.rmSync(tmpPath, {force: true});
  }
}

function pruneProgressParent(parent) {
  if (!fs.existsSync(parent)) return;
  const entries = arrayFilter(
    fs.readdirSync(parent), (entry) => !stringStartsWith(entry, DOT_PREFIX),
  );
  if (entries.length <= RETENTION_KEEP) return;
  const dated = [];
  for (let index = 0; index < entries.length; index += 1) {
    const full = path.join(parent, entries[index]);
    if (!fs.existsSync(full)) continue;
    dated.push({full, mtimeMs: fs.statSync(full).mtimeMs});
  }
  arraySort(dated, (a, b) => b.mtimeMs - a.mtimeMs);
  for (let index = RETENTION_KEEP; index < dated.length; index += 1) {
    fs.rmSync(dated[index].full, {recursive: true, force: true});
  }
}

function readSectionsRaw(sectionsFile) {
  if (typeof sectionsFile !== 'string' || !fs.existsSync(sectionsFile)) {
    return {ok: true, content: EMPTY, runs: []};
  }
  const content = fs.readFileSync(sectionsFile, UTF8);
  const lines = arrayFilter(stringSplit(content, NEWLINE), (line) => stringTrim(line).length > 0);
  for (let index = 0; index < lines.length; index += 1) {
    try {
      jsonParse(lines[index]);
    } catch {
      return {ok: false, content, runs: []};
    }
  }
  return {ok: true, content, runs: readExecutionRuns(sectionsFile)};
}

function sectionCheckoutMatches(run, binding) {
  if (!run?.checkout) return false;
  if (run.checkout.head !== binding.candidateSha) return false;
  if (run.checkout.tree !== binding.candidateTree) return false;
  return run.checkout.clean === true;
}

function hasPositiveAssertions(record, attempts) {
  if (Number(record?.assertions) > 0) return true;
  for (let index = 0; index < attempts.length; index += 1) {
    if (attempts[index]?.ok === true && Number(attempts[index]?.assertions) > 0) return true;
  }
  return false;
}

function recordNonRetryableFailure(state, file, attempts, failureClass, reasons) {
  state.completedSet.delete(file);
  state.nonRetryableSet.add(file);
  state.failedMap.set(file, {
    file,
    attempts,
    failureClass,
    nonRetryable: true,
    retryBudgetExhausted: (state.failedAttemptCount[file] ?? 0) >= 1,
    reasons,
  });
}

function accumulateFileVerdict(record, plannedSet, state, root) {
  const file = record?.file;
  if (!plannedSet.has(file)) return;
  const attempts = Array.isArray(record.attempts) ? record.attempts : [];
  const failedAttempts = arrayFilter(attempts, (attempt) => attempt?.ok === false);
  const totalFails = (state.failedAttemptCount[file] ?? 0) + failedAttempts.length;
  state.failedAttemptCount[file] = totalFails;
  state.extraAttemptsByFile[file] = (state.extraAttemptsByFile[file] ?? 0) +
    mathMax(0, attempts.length - 1);

  if (state.nonRetryableSet.has(file)) return;
  const blockingAttempt = arrayFind(
    failedAttempts, (attempt) => !evaluateRetryEligibility(file, attempt, {root}).eligible,
  );
  if (blockingAttempt) {
    const eligibility = evaluateRetryEligibility(file, blockingAttempt, {root});
    const reasons = Array.isArray(blockingAttempt.reasons) ? [...blockingAttempt.reasons] : [];
    recordNonRetryableFailure(state, file, attempts, eligibility.failureClass, reasons);
    return;
  }
  if (record.ok === true && !hasPositiveAssertions(record, attempts)) {
    recordNonRetryableFailure(
      state, file, attempts, ZERO_ASSERTION_FAILURE_CLASS, [ZERO_ASSERTION_REASON],
    );
    return;
  }
  if (record.ok === true) {
    state.completedSet.add(file);
    state.failedMap.delete(file);
  } else {
    state.completedSet.delete(file);
    const latestFail = failedAttempts[failedAttempts.length - 1] ?? attempts[0] ?? {};
    const eligibility = evaluateRetryEligibility(file, latestFail, {root});
    const nonRetryable = !eligibility.eligible;
    if (nonRetryable) state.nonRetryableSet.add(file);
    state.failedMap.set(file, {
      file,
      attempts,
      failureClass: eligibility.failureClass,
      nonRetryable,
      retryBudgetExhausted: totalFails > 1 || (state.extraAttemptsByFile[file] ?? 0) >= 1,
      reasons: Array.isArray(latestFail.reasons) ? [...latestFail.reasons] : [],
    });
  }
}

function summarizeRunProgress(runs, planned, binding, {root = process.cwd()} = {}) {
  const plannedSet = new Set(planned);
  const state = {
    completedSet: new Set(),
    nonRetryableSet: new Set(),
    failedMap: new Map(),
    failedAttemptCount: {},
    extraAttemptsByFile: {},
  };
  let checkoutMismatch = null;
  arrayMap(runs, (run, runIndex) => {
    if (checkoutMismatch !== null) return;
    if (!sectionCheckoutMatches(run, binding)) {
      checkoutMismatch = `run ${run?.runId ?? runIndex} checkout does not match candidate`;
      return;
    }
    const results = Array.isArray(run.results) && run.results.length > 0 ?
      run.results : (Array.isArray(run.settled) ? run.settled : []);
    arrayMap(results, (record) => accumulateFileVerdict(record, plannedSet, state, root));
  });

  const completedFiles = arraySort([...state.completedSet]);
  const failedFiles = arrayMap(
    arraySort([...state.failedMap.keys()]), (file) => state.failedMap.get(file),
  );
  const settledSet = new Set([...state.completedSet, ...state.failedMap.keys()]);
  const unsettledFiles = arraySort(arrayFilter(planned, (file) => !settledSet.has(file)));
  const retryCounts = {...state.extraAttemptsByFile};
  arrayMap(completedFiles, (file) => {
    const priorFails = state.failedAttemptCount[file] ?? 0;
    if (priorFails > 0) {
      retryCounts[file] = mathMax(retryCounts[file] ?? 0, priorFails);
    }
  });
  return {
    checkoutMismatch,
    completedFiles,
    failedFiles,
    unsettledFiles,
    retryCounts,
  };
}

function normalizeLivePhase(livePhase) {
  if (!livePhase || typeof livePhase !== 'object') {
    return {
      required: false,
      status: LIVE_PHASE_STATUS.NOT_REQUIRED,
      updatedAt: null,
      artifactDigests: {},
    };
  }
  return {
    required: livePhase.required === true,
    status: livePhase.status ?? (livePhase.required ?
      LIVE_PHASE_STATUS.PENDING : LIVE_PHASE_STATUS.NOT_REQUIRED),
    updatedAt: livePhase.updatedAt ?? null,
    artifactDigests: {...(livePhase.artifactDigests ?? {})},
  };
}

export function persistPredecessorProgress({
  checkoutRoot,
  sectionsFile,
  binding,
  bindingDigest,
  planned,
  retained = [],
  route = DEFAULT_ROUTE,
  livePhase = null,
  nonTestObligations = {},
  activeWorkers = [],
  incomplete = false,
  terminationReason = null,
  nextAction = null,
  now = Date.now(),
  git = spawnGit,
  directory = null,
}) {
  const targetDir = directory ?? predecessorProgressDirectory({
    checkoutRoot,
    candidateSha: binding.candidateSha,
    bindingDigest,
    git,
  });
  if (!targetDir) {
    return {ok: false, directory: null, error: PREDECESSOR_PROGRESS_REFUSAL.UNREADABLE_CHECKOUT};
  }
  const read = readSectionsRaw(sectionsFile);
  if (!read.ok) {
    return {ok: false, directory: targetDir, error: PREDECESSOR_PROGRESS_REFUSAL.CORRUPT_SECTIONS};
  }
  const sortedPlanned = arraySort([...new Set(planned)]);
  const progress = summarizeRunProgress(read.runs, sortedPlanned, binding, {root: checkoutRoot});
  if (progress.checkoutMismatch) {
    return {ok: false, directory: targetDir, error: progress.checkoutMismatch};
  }
  fs.mkdirSync(targetDir, {recursive: true});
  writeFileAtomic(path.join(targetDir, PREDECESSOR_PROGRESS_FILES.SECTIONS), read.content);
  const sectionsSha256 = sha256(read.content);
  const ttlMs = Number.isInteger(binding?.policy?.ttlMs) ?
    binding.policy.ttlMs : PREDECESSOR_PROGRESS_TTL_MS;
  const state = {
    schema: PREDECESSOR_PROGRESS_SCHEMA,
    capability: PREDECESSOR_PROGRESS_CAPABILITY,
    route,
    binding,
    bindingDigest,
    retainedAt: now,
    expiresAt: now + ttlMs,
    planned: sortedPlanned,
    retained: arraySort([...new Set(retained)]),
    completedFiles: progress.completedFiles,
    failedFiles: progress.failedFiles,
    unsettledFiles: progress.unsettledFiles,
    retryCounts: progress.retryCounts,
    activeWorkers: arrayMap(activeWorkers, (worker) => ({...worker})),
    nonTestObligations: {...nonTestObligations},
    livePhase: normalizeLivePhase(livePhase),
    outputDigests: {sectionsSha256},
    incomplete: Boolean(incomplete || progress.unsettledFiles.length > 0),
    terminationReason: terminationReason ?? null,
    nextAction: nextAction ?? null,
  };
  writeFileAtomic(path.join(targetDir, PREDECESSOR_PROGRESS_FILES.STATE),
    `${jsonStringify(state, null, 2)}${NEWLINE}`);
  if (!directory) pruneProgressParent(path.dirname(targetDir));
  return {ok: true, directory: targetDir, state};
}

function readJsonStateFile(statePath) {
  if (!fs.existsSync(statePath)) {
    return {ok: false, reason: PREDECESSOR_PROGRESS_REFUSAL.MISSING_STATE};
  }
  try {
    return {ok: true, state: jsonParse(fs.readFileSync(statePath, UTF8))};
  } catch {
    return {ok: false, reason: PREDECESSOR_PROGRESS_REFUSAL.CORRUPT_STATE};
  }
}

export function updatePredecessorLivePhase({
  directory, bindingDigest, livePhase, now = Date.now(),
}) {
  const statePath = path.join(directory, PREDECESSOR_PROGRESS_FILES.STATE);
  const loaded = readJsonStateFile(statePath);
  if (!loaded.ok) {
    return {ok: false, reason: loaded.reason};
  } else if (loaded.state.bindingDigest !== bindingDigest) {
    return {ok: false, reason: PREDECESSOR_PROGRESS_REFUSAL.PLAN_DIGEST_MISMATCH};
  } else {
    const updated = {
      ...loaded.state,
      livePhase: normalizeLivePhase({...livePhase, updatedAt: now}),
    };
    writeFileAtomic(statePath, `${jsonStringify(updated, null, 2)}${NEWLINE}`);
    return {ok: true};
  }
}

function outputDigestsMatch(state) {
  const artifactDigests = state?.livePhase?.artifactDigests ?? {};
  const artifactPaths = objectKeys(artifactDigests);
  for (let index = 0; index < artifactPaths.length; index += 1) {
    const artifactPath = artifactPaths[index];
    if (fileDigestOrNull(artifactPath) !== artifactDigests[artifactPath]) return false;
  }
  return true;
}

function validateOutputDigests(directory, state) {
  const sectionsPath = path.join(directory, PREDECESSOR_PROGRESS_FILES.SECTIONS);
  const raw = fs.existsSync(sectionsPath) ? readSectionsRaw(sectionsPath) : {ok: false};
  let refusal = NO_STATE_REFUSAL;
  if (!raw.ok) {
    refusal = PREDECESSOR_PROGRESS_REFUSAL.CORRUPT_SECTIONS;
  } else if (sha256(raw.content) !== state?.outputDigests?.sectionsSha256 ||
      !outputDigestsMatch(state)) {
    refusal = PREDECESSOR_PROGRESS_REFUSAL.OUTPUT_DIGEST_MISMATCH;
  }
  return refusal === NO_STATE_REFUSAL ?
    {ok: true, runs: raw.runs, sectionsPath} :
    {ok: false, reason: refusal};
}

function hasUnresolvedWorkers(state) {
  const workers = Array.isArray(state?.activeWorkers) ? state.activeWorkers : [];
  for (let index = 0; index < workers.length; index += 1) {
    if (workers[index]?.status !== WORKER_STATUS_CLOSED) return true;
  }
  return false;
}

function hasOutstandingNonTestObligation(state) {
  const obligations = state?.nonTestObligations;
  if (!obligations || typeof obligations !== 'object' || Array.isArray(obligations)) return false;
  const keys = objectKeys(obligations);
  for (let index = 0; index < keys.length; index += 1) {
    if (obligations[keys[index]] !== OBLIGATION_PASSED) return true;
  }
  return false;
}

function statePlanMatchesDigest(state, expectedBinding) {
  if (!Array.isArray(state.planned) || !Array.isArray(state.retained)) return false;
  const liveChecks = state.livePhase?.required === true ? [LIVE_CHECK_MOVIELENS] : [];
  const computed = computePredecessorPlanDigest({
    planned: state.planned,
    retained: state.retained,
    liveChecks,
    route: typeof state.route === 'string' ? state.route : DEFAULT_ROUTE,
  });
  return computed === expectedBinding.planDigest;
}

function isStateExpired(state, expectedBinding, now) {
  const ttlMs = expectedBinding?.policy?.ttlMs;
  if (!Number.isFinite(state.retainedAt) || !Number.isFinite(state.expiresAt) ||
      !Number.isFinite(ttlMs) || ttlMs <= 0) {
    return true;
  }
  const maxAllowedExpiry = state.retainedAt + ttlMs;
  return state.expiresAt > maxAllowedExpiry || now > state.expiresAt || now > maxAllowedExpiry;
}

function stateValidationRefusal(state, expectedBinding, digest, now) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return PREDECESSOR_PROGRESS_REFUSAL.CORRUPT_STATE;
  } else if (state.schema !== PREDECESSOR_PROGRESS_SCHEMA) {
    return PREDECESSOR_PROGRESS_REFUSAL.SCHEMA_MISMATCH;
  } else if (isStateExpired(state, expectedBinding, now)) {
    return PREDECESSOR_PROGRESS_REFUSAL.EXPIRED;
  } else {
    const bindingMismatch = firstBindingMismatch(state.binding, expectedBinding);
    if (bindingMismatch) return bindingMismatch;
    if (state.bindingDigest !== digest || !statePlanMatchesDigest(state, expectedBinding)) {
      return PREDECESSOR_PROGRESS_REFUSAL.PLAN_DIGEST_MISMATCH;
    }
    if (hasUnresolvedWorkers(state)) return PREDECESSOR_PROGRESS_REFUSAL.UNRESOLVED_WORKER;
    if (hasOutstandingNonTestObligation(state)) {
      return PREDECESSOR_PROGRESS_REFUSAL.NON_TEST_OBLIGATION_OUTSTANDING;
    }
    return NO_STATE_REFUSAL;
  }
}

function validatedProgressResult(directory, state, outputs, expectedBinding, checkoutRoot) {
  const recomputed = summarizeRunProgress(
    outputs.runs, state.planned ?? [], expectedBinding, {root: checkoutRoot},
  );
  if (recomputed.checkoutMismatch) {
    return {
      ok: false,
      reason: PREDECESSOR_PROGRESS_REFUSAL.CORRUPT_SECTIONS,
      detail: recomputed.checkoutMismatch,
    };
  }
  const nonRetryableFiles = arrayFilter(
    recomputed.failedFiles, (entry) => entry.nonRetryable || entry.retryBudgetExhausted,
  );
  const retryableFailed = arrayFilter(
    recomputed.failedFiles, (entry) => !entry.nonRetryable && !entry.retryBudgetExhausted,
  );
  const remainingFiles = arraySort([
    ...recomputed.unsettledFiles,
    ...arrayMap(retryableFailed, (entry) => entry.file),
  ]);
  return {
    ok: true,
    directory,
    state,
    sectionsPath: outputs.sectionsPath,
    priorRuns: outputs.runs,
    completedFiles: recomputed.completedFiles,
    failedFiles: recomputed.failedFiles,
    nonRetryableFiles,
    unsettledFiles: recomputed.unsettledFiles,
    remainingFiles,
    retryCounts: recomputed.retryCounts,
    nonTestObligations: {...(state.nonTestObligations ?? {})},
    livePhase: normalizeLivePhase(state.livePhase),
  };
}

export function validatePredecessorProgress({
  directory,
  expectedBinding,
  expectedBindingDigest = UNPARSED_STATE,
  checkoutRoot = process.cwd(),
  now = Date.now(),
}) {
  const statePath = path.join(directory, PREDECESSOR_PROGRESS_FILES.STATE);
  const loaded = readJsonStateFile(statePath);
  const digest = expectedBindingDigest ?? digestValue(expectedBinding);
  const stateRefusal = loaded.ok ?
    stateValidationRefusal(loaded.state, expectedBinding, digest, now) : loaded.reason;
  if (stateRefusal !== NO_STATE_REFUSAL) {
    return {ok: false, reason: stateRefusal};
  }
  const outputs = validateOutputDigests(directory, loaded.state);
  return outputs.ok ?
    validatedProgressResult(directory, loaded.state, outputs, expectedBinding, checkoutRoot) :
    outputs;
}

export function loadPredecessorProgress({
  checkoutRoot, expectedBinding, expectedBindingDigest = UNPARSED_STATE,
  now = Date.now(), git = spawnGit, directory = null,
}) {
  const digest = expectedBindingDigest ?? digestValue(expectedBinding);
  const targetDir = directory ?? predecessorProgressDirectory({
    checkoutRoot,
    candidateSha: expectedBinding.candidateSha,
    bindingDigest: digest,
    git,
  });
  if (!targetDir) {
    return {ok: false, reason: PREDECESSOR_PROGRESS_REFUSAL.UNREADABLE_CHECKOUT};
  }
  return validatePredecessorProgress({
    directory: targetDir,
    expectedBinding,
    expectedBindingDigest: digest,
    checkoutRoot,
    now,
  });
}

export function invalidatePredecessorProgress({checkoutRoot, candidateSha, git = spawnGit}) {
  const common = gitCommonDir(checkoutRoot, git);
  if (common === null || !candidateSha) return [];
  const parent = path.join(common, PREDECESSOR_PROGRESS_DIRECTORY);
  if (!fs.existsSync(parent)) return [];
  const prefix = `${candidateSha}${KEY_SEPARATOR}`;
  const removed = [];
  for (const entry of fs.readdirSync(parent)) {
    if (!stringStartsWith(entry, prefix)) continue;
    const full = path.join(parent, entry);
    fs.rmSync(full, {recursive: true, force: true});
    removed.push(full);
  }
  return removed;
}
