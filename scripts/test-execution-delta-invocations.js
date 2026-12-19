// Cross-commit semantic invocation identity helpers shared by delta planning,
// delta continuation validation, and delta invocation plan derivation.
// Leaf module importing only `test-execution-invocation-plan.js` (acyclic).

import {
  buildInvocationIdentity,
  extractRunInvocationContext,
  formatInvocationLabel,
  invocationIdentityOfResult,
  normalizePlannedInvocation,
} from './test-execution-invocation-plan.js';

const DEFAULT_STAGE = 'test';
const DEFAULT_PURPOSE = 'verification';
const DEFAULT_REPETITION = 1;
const MIN_MULTI_INVOCATION_COUNT = 2;
const BACKSLASH = '\\';
const FORWARD_SLASH = '/';

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePosixPath(file) {
  return String(file || '').replaceAll(BACKSLASH, FORWARD_SLASH);
}

/** Default single-pass commit-independent semantic identity for a file. */
export function defaultSemanticInvocation(file) {
  return buildInvocationIdentity({
    candidateSha: null, file, stage: DEFAULT_STAGE, purpose: DEFAULT_PURPOSE,
    seed: null, repetition: DEFAULT_REPETITION, parameters: [],
  });
}

/** Commit-independent semantic identity (excludes candidateSha). */
export function semanticInvocationIdentity(identity) {
  return buildInvocationIdentity({
    candidateSha: null, file: identity.file, stage: identity.stage,
    purpose: identity.purpose, seed: identity.seed, repetition: identity.repetition,
    parameters: identity.parameters,
  });
}

/** Whether an identity is the default single-pass invocation for a file. */
export function isDefaultSingleInvocation(identity) {
  return identity.stage === DEFAULT_STAGE && identity.purpose === DEFAULT_PURPOSE &&
    identity.seed === null && identity.repetition === DEFAULT_REPETITION &&
    identity.parameters.length === 0;
}

/** Commit-agnostic JSON descriptor for deltaContinuation reused/executed invocations. */
export function serializeSemanticInvocation(identity) {
  const semantic = semanticInvocationIdentity(identity);
  return {
    file: semantic.file, stage: semantic.stage, purpose: semantic.purpose,
    seed: semantic.seed, repetition: semantic.repetition, parameters: [...semantic.parameters],
  };
}

function areValidDescriptorOptionalFields(raw) {
  if (raw.stage !== undefined && (typeof raw.stage !== 'string' || raw.stage.trim() === '')) {
    return false;
  }
  if (raw.purpose !== undefined && (typeof raw.purpose !== 'string' || raw.purpose.trim() === '')) {
    return false;
  }
  if (raw.seed !== undefined && raw.seed !== null &&
      (typeof raw.seed !== 'string' || raw.seed.trim() === '')) {
    return false;
  }
  if (raw.repetition !== undefined &&
      (!Number.isSafeInteger(raw.repetition) || raw.repetition < DEFAULT_REPETITION)) {
    return false;
  }
  if (raw.parameters !== undefined &&
      (!Array.isArray(raw.parameters) ||
        raw.parameters.some((entry) => typeof entry !== 'string'))) {
    return false;
  }
  return true;
}

/**
 * Parse and validate a serialized invocation descriptor, returning its
 * canonical commit-independent semantic identity or `null` when malformed.
 * @param {*} raw
 * @param {{expectedFile?: string|null}} [options]
 * @return {Object|null}
 */
export function parseSemanticInvocationDescriptor(raw, {expectedFile = null} = {}) {
  if (!isPlainObject(raw) || typeof raw.file !== 'string' || raw.file.trim() === '') return null;
  const file = normalizePosixPath(raw.file);
  if (expectedFile !== null && file !== normalizePosixPath(expectedFile)) return null;
  if (!areValidDescriptorOptionalFields(raw)) return null;
  const semantic = buildInvocationIdentity({
    candidateSha: null,
    file,
    stage: raw.stage,
    purpose: raw.purpose,
    seed: raw.seed,
    repetition: raw.repetition,
    parameters: raw.parameters ?? [],
  });
  if (raw.invocationId !== undefined) {
    const expectedId = buildInvocationIdentity({
      candidateSha: raw.candidateSha ?? null,
      file,
      stage: raw.stage,
      purpose: raw.purpose,
      seed: raw.seed,
      repetition: raw.repetition,
      parameters: raw.parameters ?? [],
    }).invocationId;
    if (raw.invocationId !== expectedId) return null;
  }
  return semantic;
}

/**
 * Parse and validate optional `deltaContinuation.executedInvocations`, verifying
 * uniqueness and exact file-set equality with `executedFiles`.
 * @param {*} raw
 * @param {Set<string>} executedFiles
 * @return {{valid: boolean, executedKeys: Map<string, Object>|null}}
 */
export function parseDeltaExecutedInvocations(raw, executedFiles) {
  if (raw === undefined) return {valid: true, executedKeys: null};
  if (!Array.isArray(raw) || raw.length === 0) return {valid: false, executedKeys: null};
  const executedKeys = new Map();
  const files = new Set();
  for (const item of raw) {
    const identity = parseSemanticInvocationDescriptor(item);
    if (identity === null || executedKeys.has(identity.invocationId)) {
      return {valid: false, executedKeys: null};
    }
    executedKeys.set(identity.invocationId, identity);
    files.add(identity.file);
  }
  const sameFiles = files.size === executedFiles.size &&
    [...files].every((file) => executedFiles.has(file));
  return sameFiles ? {valid: true, executedKeys} : {valid: false, executedKeys: null};
}

/**
 * Resolve the commit-independent semantic identity of one `reusedFiles` entry.
 * Returns `null` when an explicit `invocation` descriptor is malformed.
 * @param {Object} entry
 * @return {{identity: Object, hasExplicitInvocation: boolean}|null}
 */
export function reusedEntrySemanticIdentity(entry) {
  if (!isPlainObject(entry) || typeof entry.file !== 'string' || entry.file === '') return null;
  if (entry.invocation !== undefined) {
    const identity = parseSemanticInvocationDescriptor(
      entry.invocation, {expectedFile: entry.file},
    );
    return identity === null ? null : {identity, hasExplicitInvocation: true};
  }
  const normalized = normalizePlannedInvocation(entry.file, {sha: null});
  return normalized === null ? null : {
    identity: semanticInvocationIdentity(normalized),
    hasExplicitInvocation: false,
  };
}

/** Unique commit-independent semantic identities planned by one recorded run. */
export function plannedSemanticInvocationsOfRun(run) {
  const context = extractRunInvocationContext(run);
  const seen = new Map();
  for (const entry of listOf(run?.planned)) {
    const normalized = normalizePlannedInvocation(entry, {sha: null, context});
    if (!normalized) continue;
    const semantic = semanticInvocationIdentity(normalized);
    if (!seen.has(semantic.invocationId)) seen.set(semantic.invocationId, semantic);
  }
  return [...seen.values()];
}

/** Commit-independent semantic identity for one settled result inside `run`. */
export function resultSemanticIdentity(result, run) {
  return semanticInvocationIdentity(invocationIdentityOfResult(result, run, null));
}

function isPassingSettledResult(result) {
  return result?.ok === true && Number(result?.assertions) > 0;
}

/** Unsettled or failed semantic invocations of `run` (failed, interrupted, or omitted). */
export function redSemanticInvocationsOfRun(run, settledResultsOf) {
  const settledByKey = new Map();
  for (const result of settledResultsOf(run)) {
    const identity = resultSemanticIdentity(result, run);
    settledByKey.set(identity.invocationId, {result, identity});
  }
  const red = new Map();
  for (const [key, {result, identity}] of settledByKey) {
    if (!isPassingSettledResult(result)) red.set(key, identity);
  }
  for (const identity of plannedSemanticInvocationsOfRun(run)) {
    if (!settledByKey.has(identity.invocationId)) red.set(identity.invocationId, identity);
  }
  return red;
}

/** Latest settled or cut-short outcome per semantic invocation across `runs`. */
export function latestSemanticResultsWithIndex(runs, predicate, settledResultsOf, cutShortMarker) {
  const latest = new Map();
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index];
    if (!predicate(run)) continue;
    const planned = plannedSemanticInvocationsOfRun(run);
    if (run?.complete !== true) {
      for (const identity of planned) {
        latest.set(identity.invocationId, {result: cutShortMarker, index, identity});
      }
    }
    const settledKeys = new Set();
    for (const result of settledResultsOf(run)) {
      const identity = resultSemanticIdentity(result, run);
      settledKeys.add(identity.invocationId);
      latest.set(identity.invocationId, {result, index, identity});
    }
    if (run?.complete === true) {
      for (const identity of planned) {
        if (!settledKeys.has(identity.invocationId)) {
          latest.set(identity.invocationId, {result: cutShortMarker, index, identity});
        }
      }
    }
  }
  return latest;
}

function recordObservedIdentity(byFile, identity) {
  if (!identity || !identity.file) return;
  const map = byFile.get(identity.file) ?? new Map();
  if (!map.has(identity.invocationId)) map.set(identity.invocationId, identity);
  byFile.set(identity.file, map);
}

/** Distinct semantic invocation identities observed per file across matching runs. */
export function observedSemanticKeysByFile(
  runs, predicate, settledResultsOf, {excludeFiles = null} = {},
) {
  const byFile = new Map();
  for (const run of listOf(runs)) {
    if (!predicate(run)) continue;
    for (const identity of plannedSemanticInvocationsOfRun(run)) {
      if (!excludeFiles?.has(identity.file)) recordObservedIdentity(byFile, identity);
    }
    for (const result of settledResultsOf(run)) {
      const identity = resultSemanticIdentity(result, run);
      if (!excludeFiles?.has(identity.file)) recordObservedIdentity(byFile, identity);
    }
  }
  return byFile;
}

/**
 * Merge two file-indexed observed semantic invocation maps into one map.
 * @param {Map<string, Map<string, Object>>} primary
 * @param {Map<string, Map<string, Object>>} secondary
 * @return {Map<string, Map<string, Object>>}
 */
export function mergeObservedSemanticMaps(primary, secondary) {
  const merged = new Map();
  for (const source of [primary, secondary]) {
    for (const [file, map] of source) {
      const target = merged.get(file) ?? new Map();
      for (const [key, identity] of map) target.set(key, identity);
      merged.set(file, target);
    }
  }
  return merged;
}

function addObligation(obligationsByKey, keysByFile, identity) {
  if (!identity || !identity.file) return;
  if (!obligationsByKey.has(identity.invocationId)) {
    obligationsByKey.set(identity.invocationId, identity);
  }
  const set = keysByFile.get(identity.file) ?? new Set();
  set.add(identity.invocationId);
  keysByFile.set(identity.file, set);
}

function collectPlannedFileCounts(entries) {
  const counts = new Map();
  for (const entry of listOf(entries)) {
    const file = typeof entry === 'string' ?
      normalizePosixPath(entry) :
      (isPlainObject(entry) && typeof entry.file === 'string' ?
        normalizePosixPath(entry.file) : null);
    if (file) counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return counts;
}

/**
 * Derive all required commit-independent semantic obligations for a delta plan
 * from `planned`, `plannedInvocations`, and observed prior/delta runs.
 * @param {Object} input
 * @return {{obligationsByKey: Map<string, Object>, keysByFile: Map<string, Set<string>>,
 *   plannedCountsByFile: Map<string, number>, plannedFiles: Set<string>}}
 */
export function collectPlannedSemanticObligations({
  planned, plannedInvocations = [], observedByFile = new Map(),
}) {
  const obligationsByKey = new Map();
  const keysByFile = new Map();
  const explicitList = listOf(plannedInvocations);
  const baseEntries = explicitList.length > 0 ? explicitList : listOf(planned);
  const plannedCountsByFile = collectPlannedFileCounts(baseEntries);
  const plannedFiles = new Set(plannedCountsByFile.keys());

  for (const entry of [...listOf(planned), ...explicitList]) {
    if (typeof entry === 'string') continue;
    const identity = parseSemanticInvocationDescriptor(entry);
    if (identity) {
      plannedFiles.add(identity.file);
      addObligation(obligationsByKey, keysByFile, identity);
    }
  }
  for (const file of plannedFiles) {
    const observed = observedByFile.get(file);
    if (observed && observed.size > 0) {
      for (const identity of observed.values()) {
        addObligation(obligationsByKey, keysByFile, identity);
      }
    } else if (!keysByFile.has(file)) {
      const fallback = normalizePlannedInvocation(file, {sha: null});
      if (fallback) {
        addObligation(obligationsByKey, keysByFile, semanticInvocationIdentity(fallback));
      }
    }
  }
  return {obligationsByKey, keysByFile, plannedCountsByFile, plannedFiles};
}

function reusedEntryCoverageProblems({parsed, keysByFile, plannedCountsByFile, refusal, detail}) {
  const problems = [];
  for (const [key, entry] of parsed.reusedMap) {
    const label = formatInvocationLabel(entry.identity);
    const overlaps = parsed.executedKeys !== null ?
      parsed.executedKeys.has(key) : parsed.executedFiles.has(entry.file);
    if (overlaps) problems.push(refusal(detail.DELTA_OVERLAP + label));
    if (parsed.invalidatedFiles.has(entry.file)) {
      problems.push(refusal(detail.DELTA_INVALIDATED_REUSED + entry.file));
    }
    const multiPlanned = (plannedCountsByFile.get(entry.file) ?? 0) >= MIN_MULTI_INVOCATION_COUNT;
    const multiObserved = (keysByFile.get(entry.file)?.size ?? 0) >= MIN_MULTI_INVOCATION_COUNT;
    if (!entry.hasExplicitInvocation && (multiPlanned || multiObserved)) {
      problems.push(refusal(detail.DELTA_AMBIGUOUS_REUSE + entry.file));
    }
  }
  return problems;
}

function isObligationCovered(key, identity, parsed, reusedFilesSet) {
  if (parsed.reusedMap.has(key)) return true;
  if (parsed.executedKeys !== null) return parsed.executedKeys.has(key);
  return parsed.executedFiles.has(identity.file) && !reusedFilesSet.has(identity.file);
}

function countEntriesForFile(entries, file) {
  let count = 0;
  for (const entry of entries) {
    if (entry.file === file) count += 1;
  }
  return count;
}

function multiSlotCountProblems({parsed, plannedCountsByFile, refusal, detail}) {
  const problems = [];
  for (const [file, plannedCount] of plannedCountsByFile) {
    if (plannedCount < MIN_MULTI_INVOCATION_COUNT) continue;
    const reusedCount = countEntriesForFile(parsed.reusedMap.values(), file);
    const totalCount = parsed.executedKeys !== null ?
      reusedCount + countEntriesForFile(parsed.executedKeys.values(), file) :
      (reusedCount > 0 ? reusedCount : plannedCount);
    if (totalCount < plannedCount) problems.push(refusal(detail.DELTA_PLAN_MISMATCH + file));
  }
  return problems;
}

/** Validate delta declaration coverage at file and semantic-invocation granularity. */
export function deltaCoverageSemanticProblems({
  parsed, planned, plannedInvocations, observedByFile, refusal, detail,
}) {
  const {obligationsByKey, keysByFile, plannedCountsByFile, plannedFiles} =
    collectPlannedSemanticObligations({planned, plannedInvocations, observedByFile});
  const problems = [
    ...reusedEntryCoverageProblems({parsed, keysByFile, plannedCountsByFile, refusal, detail}),
    ...multiSlotCountProblems({parsed, plannedCountsByFile, refusal, detail}),
  ];
  const reusedFilesSet = new Set([...parsed.reusedMap.values()].map((entry) => entry.file));
  const coveredFiles = new Set([...reusedFilesSet, ...parsed.executedFiles]);
  for (const file of plannedFiles) {
    if (!coveredFiles.has(file)) problems.push(refusal(detail.DELTA_PLAN_MISMATCH + file));
  }
  for (const file of coveredFiles) {
    if (!plannedFiles.has(file)) problems.push(refusal(detail.DELTA_PLAN_MISMATCH + file));
  }
  const checkInvocations = parsed.executedKeys !== null ||
    listOf(plannedInvocations).length > 0 ||
    [...parsed.reusedMap.values()].some((entry) => entry.hasExplicitInvocation) ||
    [...keysByFile.values()].some((set) => set.size >= MIN_MULTI_INVOCATION_COUNT);
  if (checkInvocations) {
    for (const [key, identity] of obligationsByKey) {
      if (!isObligationCovered(key, identity, parsed, reusedFilesSet)) {
        problems.push(refusal(detail.DELTA_PLAN_MISMATCH + formatInvocationLabel(identity)));
      }
    }
  }
  return problems;
}

function unplannedDeltaRunProblems(deltaRuns, isPlanned, refusal, detail) {
  const problems = [];
  for (const run of listOf(deltaRuns)) {
    for (const identity of plannedSemanticInvocationsOfRun(run)) {
      if (!isPlanned(identity)) {
        problems.push(refusal(detail.RUN_OUTSIDE + formatInvocationLabel(identity)));
      }
    }
  }
  return problems;
}

function explicitExecutedRunProblems({deltaRuns, executedKeys, latestByKey, refusal, detail}) {
  const problems = unplannedDeltaRunProblems(
    deltaRuns, (identity) => executedKeys.has(identity.invocationId), refusal, detail,
  );
  for (const [key, identity] of executedKeys) {
    if (!isPassingSettledResult(latestByKey.get(key)?.result)) {
      problems.push(refusal(detail.NOT_CLEARED + formatInvocationLabel(identity)));
    }
  }
  return problems;
}

/** Validate delta runs against declared executed invocations or files. */
export function deltaRunSemanticProblems({
  deltaRuns, parsed, inSubject, settledResultsOf, cutShortMarker, refusal, detail,
}) {
  const latestByKey = latestSemanticResultsWithIndex(
    deltaRuns, inSubject, settledResultsOf, cutShortMarker,
  );
  if (parsed.executedKeys !== null) {
    return explicitExecutedRunProblems({
      deltaRuns, executedKeys: parsed.executedKeys, latestByKey, refusal, detail,
    });
  }
  const clearedFiles = new Set();
  for (const entry of latestByKey.values()) {
    if (isPassingSettledResult(entry.result)) clearedFiles.add(entry.identity.file);
  }
  const problems = unplannedDeltaRunProblems(
    deltaRuns, (identity) => parsed.executedFiles.has(identity.file), refusal, detail,
  );
  for (const file of parsed.executedFiles) {
    if (!clearedFiles.has(file)) problems.push(refusal(detail.NOT_CLEARED + file));
  }
  return problems;
}

function deltaRunSideOf(run, continuation, inSubject, laterSide, earlierSide) {
  if (continuation.runIds.has(run?.runId) && inSubject(run)) return laterSide;
  return continuation.allowedPriorRuns.has(run?.runId) ? earlierSide : null;
}

function addPriorPlanEntry(byRun, run, identity) {
  if (!run || !identity?.file) return;
  const entries = byRun.get(run) || new Map();
  if (!entries.has(identity.invocationId)) {
    entries.set(identity.invocationId, serializeSemanticInvocation(identity));
  }
  byRun.set(run, entries);
}

/**
 * Derive the run slice used to compute a delta report's independent invocation
 * plan: all delta runs, all reused prior invocations, and all unsettled/failed
 * prior invocations (including interrupted or missing-result planned entries).
 * @param {Array<Object>} runs
 * @param {Object} continuation
 * @param {Function} settledResultsOf
 * @param {Array<string|Object>} [planned]
 * @return {Array<Object>}
 */
export function deltaPlanRuns(runs, continuation, settledResultsOf, planned = []) {
  const planRuns = listOf(runs).filter((run) => continuation.runIds.has(run?.runId));
  const priorEntriesByRun = new Map();
  const plannedFiles = new Set(collectPlannedFileCounts(planned).keys());
  for (const {run, identity} of continuation.reusedByKey.values()) {
    addPriorPlanEntry(priorEntriesByRun, run, identity);
  }
  for (const run of listOf(runs)) {
    if (!continuation.allowedPriorRuns.has(run?.runId)) continue;
    for (const [key, identity] of redSemanticInvocationsOfRun(run, settledResultsOf)) {
      if (continuation.reusedByKey.has(key)) continue;
      if (continuation.invalidatedFiles.has(identity.file)) continue;
      if (plannedFiles.size > 0 && !plannedFiles.has(identity.file)) continue;
      addPriorPlanEntry(priorEntriesByRun, run, identity);
    }
  }
  for (const [run, entries] of priorEntriesByRun) {
    planRuns.push({...run, planned: [...entries.values()]});
  }
  return planRuns;
}

function mergeDeltaExecuted(executed, continuation, merge, byInvocation) {
  for (const [id, {identity, earlier, later}] of executed) {
    const keepEarlier = !continuation.invalidatedFiles.has(identity.file);
    if (later.length === 0) {
      if (keepEarlier && earlier.length > 0 && earlier.at(-1)?.ok !== true) {
        byInvocation.set(id, {...merge(identity.file, earlier, []), invocation: identity});
      }
      continue;
    }
    const merged = merge(identity.file, earlier, later, keepEarlier);
    byInvocation.set(id, {...merged, invocation: identity});
  }
}

/** Collect per-invocation results for a delta continuation report by semantic key. */
export function collectDeltaInvocationResults({
  runs, sha, continuation, inSubject, settledResultsOf, laterSide, earlierSide, merge,
}) {
  const byInvocation = new Map();
  for (const {run, earlier, result} of continuation.reusedByKey.values()) {
    const identity = invocationIdentityOfResult(result, run, sha);
    const merged = earlier.length > 0 ?
      merge(identity.file, earlier, [result]) : merge(identity.file, [result]);
    byInvocation.set(identity.invocationId, {...merged, invocation: identity});
  }
  const executed = new Map();
  for (const run of listOf(runs)) {
    const side = deltaRunSideOf(run, continuation, inSubject, laterSide, earlierSide);
    if (side === null) continue;
    for (const result of settledResultsOf(run)) {
      const semKey = resultSemanticIdentity(result, run).invocationId;
      if (continuation.reusedByKey.has(semKey)) continue;
      const identity = invocationIdentityOfResult(result, run, sha);
      const held = executed.get(identity.invocationId) || {identity, earlier: [], later: []};
      held[side].push(result);
      executed.set(identity.invocationId, held);
    }
  }
  mergeDeltaExecuted(executed, continuation, merge, byInvocation);
  return byInvocation;
}

function failedAttemptCount(result) {
  const attempts = listOf(result?.attempts);
  return attempts.length > 0 ? attempts.filter((attempt) => attempt?.ok !== true).length :
    (result?.ok === true ? 0 : 1);
}

function recordInvocationCounts(state, {key, identity, commit, count, failed, isPriorDelta}) {
  state.identities.set(key, identity);
  state.totalAttempts.set(key, (state.totalAttempts.get(key) ?? 0) + count);
  state.inRunRetries.set(key, (state.inRunRetries.get(key) ?? 0) + (count - 1));
  const prevFailed = state.failedAttempts.get(key) ?? 0;
  if (isPriorDelta && prevFailed > 0) {
    state.crossCommitRetries.set(key, (state.crossCommitRetries.get(key) ?? 0) + 1);
  }
  state.failedAttempts.set(key, prevFailed + failed);
  const byCommit = state.attemptsByCommit.get(key) ?? new Map();
  byCommit.set(commit, (byCommit.get(commit) ?? 0) + count);
  state.attemptsByCommit.set(key, byCommit);
}

/**
 * Count prior attempts per commit-independent semantic invocation key.
 * @param {Array<Object>} runs
 * @param {Function} inSubject
 * @param {{priorDeltaRunIds?: Set<string>, settledResultsOf: Function}} options
 * @return {Object}
 */
export function priorSemanticAttemptCounts(
  runs, inSubject, {priorDeltaRunIds = new Set(), settledResultsOf},
) {
  const state = {
    identities: new Map(), totalAttempts: new Map(), inRunRetries: new Map(),
    failedAttempts: new Map(), crossCommitRetries: new Map(), attemptsByCommit: new Map(),
  };
  for (const run of listOf(runs).filter(inSubject)) {
    const commit = run?.checkout?.head ?? '';
    const isPriorDelta = priorDeltaRunIds.has(run?.runId);
    for (const result of settledResultsOf(run)) {
      const identity = resultSemanticIdentity(result, run);
      recordInvocationCounts(state, {
        key: identity.invocationId, identity, commit,
        count: Math.max(listOf(result?.attempts).length, 1),
        failed: failedAttemptCount(result), isPriorDelta,
      });
    }
  }
  return state;
}

function sameCommitReruns(attemptsByCommit, key) {
  let reruns = 0;
  for (const attempts of (attemptsByCommit?.get(key) ?? new Map()).values()) {
    reruns += Math.max(0, attempts - 1);
  }
  return reruns;
}

/**
 * Automatic re-runs already spent for one semantic invocation key before the
 * current candidate.
 * @param {Object} counts
 * @param {string} key
 * @return {number}
 */
export function priorSemanticAutomaticReruns(counts, key) {
  return Math.max(
    counts.inRunRetries.get(key) ?? 0, sameCommitReruns(counts.attemptsByCommit, key),
    Math.max(0, (counts.failedAttempts.get(key) ?? 0) - 1),
    counts.crossCommitRetries?.get(key) ?? 0,
  );
}

/**
 * Apply one prior run's settled and interrupted/omitted outcomes keyed strictly
 * by commit-independent semantic invocation identity.
 * @param {Object} run
 * @param {Object} state
 */
export function applySemanticRunOutcomes(run, {
  priorSha, priorTree, automatic, passed, failed, seenByFile, settledResultsOf, creditResult,
}) {
  const planned = plannedSemanticInvocationsOfRun(run);
  for (const identity of planned) recordObservedIdentity(seenByFile, identity);
  if (run?.complete !== true) {
    for (const identity of planned) {
      passed.delete(identity.invocationId);
      failed.set(identity.invocationId, identity);
    }
  }
  const settledKeys = new Set();
  for (const result of settledResultsOf(run)) {
    const identity = resultSemanticIdentity(result, run);
    const key = identity.invocationId;
    settledKeys.add(key);
    recordObservedIdentity(seenByFile, identity);
    const credited = creditResult(result, automatic.has(run.runId));
    if (isPassingSettledResult(credited)) {
      passed.set(key, {
        key, identity, file: identity.file, fromSha: priorSha, fromTree: priorTree,
        runId: run.runId,
      });
      failed.delete(key);
    } else {
      passed.delete(key);
      failed.set(key, identity);
    }
  }
  if (run?.complete === true) {
    for (const identity of planned) {
      if (!settledKeys.has(identity.invocationId)) {
        passed.delete(identity.invocationId);
        failed.set(identity.invocationId, identity);
      }
    }
  }
}

/** Seed prior `passed` and `seenByFile` maps from `priorDelta.reusedFiles`. */
export function seedReusedPriorOutcomes(reusedFiles, passed, seenByFile) {
  for (const entry of listOf(reusedFiles)) {
    const resolved = reusedEntrySemanticIdentity(entry);
    if (!resolved) continue;
    const {identity} = resolved;
    recordObservedIdentity(seenByFile, identity);
    passed.set(identity.invocationId, {
      key: identity.invocationId, identity, file: identity.file,
      fromSha: entry.fromSha, fromTree: entry.fromTree, runId: entry.runId,
    });
  }
}

function collectDeclaredDeltaObligations(priorReport, priorDelta, seenByFile, settledResultsOf) {
  const declared = [];
  if (!priorDelta) return declared;
  const execInvocations = listOf(priorDelta.executedInvocations);
  if (execInvocations.length > 0) {
    for (const entry of execInvocations) {
      const id = parseSemanticInvocationDescriptor(entry);
      if (id) declared.push(id);
    }
    return declared;
  }
  const execFiles = new Set(listOf(priorDelta.executedFiles));
  const invalidated = new Set(listOf(priorDelta.invalidatedFiles));
  const deltaIds = new Set(listOf(priorDelta.rounds).flatMap((round) => listOf(round?.runs)));
  for (const run of listOf(priorReport?.runs)) {
    if (deltaIds.has(run?.runId)) continue;
    for (const identity of redSemanticInvocationsOfRun(run, settledResultsOf).values()) {
      if (execFiles.has(identity.file) && !invalidated.has(identity.file)) declared.push(identity);
    }
  }
  for (const file of execFiles) {
    if (typeof file === 'string' && file !== '' && !seenByFile.has(file)) {
      declared.push(defaultSemanticInvocation(file));
    }
  }
  return declared;
}

/** Preserve unlaunched prior delta or structured planned obligations as unsettled. */
export function reconcileDeclaredPriorObligations({
  priorReport, priorDelta, passed, failed, seenByFile, settledResultsOf,
}) {
  const declared = collectDeclaredDeltaObligations(
    priorReport, priorDelta, seenByFile, settledResultsOf,
  );
  const structuredEntries = [
    ...listOf(priorReport?.planned), ...listOf(priorReport?.plannedInvocations),
  ];
  for (const entry of structuredEntries) {
    if (typeof entry === 'string') continue;
    const id = parseSemanticInvocationDescriptor(entry);
    if (id) declared.push(id);
  }
  for (const identity of declared) {
    recordObservedIdentity(seenByFile, identity);
    if (!passed.has(identity.invocationId)) failed.set(identity.invocationId, identity);
  }
}

/** Move any reused obligations whose file was invalidated into executedInvocations. */
export function excludeInvalidatedReused(reusedFiles, executedInvocations, invalidatedSet) {
  const kept = [];
  const execMap = new Map(executedInvocations.map((id) => [id.invocationId, id]));
  for (const entry of reusedFiles) {
    if (invalidatedSet.has(entry.file)) {
      const resolved = reusedEntrySemanticIdentity(entry);
      if (resolved) execMap.set(resolved.identity.invocationId, resolved.identity);
    } else {
      kept.push(entry);
    }
  }
  return {reusedFiles: kept, executedInvocations: sortedObligations(execMap)};
}

/** Sort semantic invocation obligations deterministically by file then key. */
export function sortedObligations(obligationsByKey) {
  return [...obligationsByKey.values()].sort((left, right) => {
    const fileCmp = left.file.localeCompare(right.file);
    return fileCmp !== 0 ? fileCmp : left.invocationId.localeCompare(right.invocationId);
  });
}

/** Whether an executed file was invalidated across its prior parent entries. */
export function isExecutedDeltaFileInvalidated({
  file, parentEntries, anyFailed, safetySpine, digestInvalidated, originResults,
}) {
  if (safetySpine.has(file) || digestInvalidated.has(file)) return true;
  const failedForFile = [...anyFailed.values()].filter((id) => id.file === file);
  if (failedForFile.length > 0) {
    return parentEntries
      .filter((entry) => failedForFile.some((id) => entry.prior.failed.has(id.invocationId)))
      .every((entry) => originResults.get(entry.priorSha).invalidated.has(file));
  }
  const passes = parentEntries.flatMap((entry) =>
    [...entry.prior.passed.values()].filter((pass) => pass.file === file));
  return passes.length > 0 ?
    passes.every((pass) => originResults.get(pass.fromSha).invalidated.has(file)) :
    parentEntries.some((entry) => originResults.get(entry.priorSha).invalidated.has(file));
}

/** Collect prior origin SHAs, failed invocation map, and observed invocations. */
export function collectParentDeltaOrigins(parentEntries, plannedFiles) {
  const origins = new Set();
  const anyFailed = new Map();
  let observedByFile = new Map();
  for (const entry of parentEntries) {
    origins.add(entry.priorSha);
    for (const [key, identity] of entry.prior.failed) anyFailed.set(key, identity);
    observedByFile = mergeObservedSemanticMaps(observedByFile, entry.prior.seenByFile);
    for (const pass of entry.prior.passed.values()) {
      if (plannedFiles.has(pass.file)) origins.add(pass.fromSha);
    }
  }
  return {origins, anyFailed, observedByFile};
}

