/**
 * Continuation set arithmetic for execution reports (same-SHA and
 * corrected-candidate delta continuation). Admission stays owned by
 * scripts/test-execution-report.js.
 */
import {causalOrderProblems, duplicateRunIdProblems, hasUniqueRunIds}
  from './test-execution-continuation-guards.js';

// Max outstanding files re-run automatically (runner standalone retry included).
const AUTOMATIC_RERUN_MAX_FILES = 5;
const RETRY_FAILED_ONCE_ENV = 'LAGRANGE_RETRY_FAILED_ONCE';
const RETRY_FAILED_ONCE_ENABLED = '1';
const AUTOMATIC_RERUNS_PER_FILE = 1;
// Only test-execution commands are settled by continuation; non-test obligations refuse.
const TEST_EXECUTION_OBLIGATION = 'test-execution';
const CONTINUATION_TRIGGER = Object.freeze({AUTOMATIC: 'automatic', EXPLICIT: 'explicit'});
const CLEARED_BY_CONTINUATION = 'continuation';
const CONTINUATION_COMMAND_LABEL = 'continuation';
const DELTA_CONTINUATION_COMMAND_LABEL = 'delta-continuation';
const CONTINUATION_REFUSED_CODE = 'execution-report-continuation-refused';
const DELTA_NOT_RECEIPTABLE_CODE = 'execution-report-delta-not-receiptable';
const CONTINUATION_OUTCOME = Object.freeze({
  CONTINUE: 'continue', INVESTIGATE: 'investigate', REFUSED: 'refused',
});
const CONTINUATION_REFUSAL = Object.freeze({
  TREE_CHANGED: 'tree-changed', UNTYPED_OUTCOME: 'untyped-outcome',
  OBLIGATION_OUTSTANDING: 'obligation-outstanding', EXPIRED: 'expired',
  ENVELOPE_CHANGED: 'envelope-changed', OWNERS_CHANGED: 'owners-changed',
  DELTA_IMPACT_UNKNOWN: 'delta-impact-unknown', DELTA_INFRA_CHANGED: 'delta-infra-changed',
  DELTA_RECEIPT_REQUIRED: 'delta-receipt-required', UNREADABLE: 'unreadable', COMPLETE: 'complete',
});
const CONTINUATION_SIDE = Object.freeze({EARLIER: 'earlier', LATER: 'later'});
const FULL_SHA = /^[0-9a-f]{40}$/u;
const HEX_DIGEST = /^[0-9a-f]{64}$/u;
const CONTINUATION_DETAIL = Object.freeze({
  MALFORMED: 'the declared continuation is malformed',
  GREEN_FILE: 'the continuation lists a file nothing left outstanding: ',
  RED_MISSING: 'the continuation omits a file left outstanding: ',
  RUN_OUTSIDE: 'a continuation run ran a file outside the continued set: ',
  NOT_CLEARED: 'the continuation did not pass a continued file: ',
  AUTOMATIC_BUDGET: 'a continued file has spent its automatic re-run budget: ',
  DELTA_NOT_RECEIPTABLE: 'a delta continuation report cannot mint an exact-SHA proof receipt',
  DELTA_MALFORMED: 'the declared delta continuation is malformed',
  DELTA_INVALIDATED_REUSED: 'delta continuation reused an invalidated file: ',
  DELTA_OVERLAP: 'delta continuation lists a file as both reused and executed: ',
  DELTA_PLAN_MISMATCH: 'delta continuation coverage does not match planned files: ',
  DELTA_REUSE_UNPROVEN: 'delta continuation cannot prove prior pass for reused file: ',
  DELTA_PRIOR_CHECKOUT: 'delta continuation carries a prior run outside declared clean commits: ',
  DELTA_EXEC_CHECKOUT: 'delta continuation run executed outside the subject checkout: ',
});
const NO_CONTINUATION = Object.freeze({
  problems: [], active: false, delta: false, runIds: new Set(), forgivenRuns: new Set(),
  forgivenCommands: new Set(), allowedPriorRuns: new Set(), reusedByFile: new Map(),
  invalidatedFiles: new Set(),
});

const refusal = (detail) => ({code: CONTINUATION_REFUSED_CODE, detail});
const isFileName = (value) => typeof value === 'string' && value.trim() !== '';
const isNames = (value) => Array.isArray(value) && value.every(isFileName);
const listOf = (value) => (Array.isArray(value) ? value : []);
const isValidResult = (result) => result !== null && typeof result === 'object' &&
  !Array.isArray(result) && isFileName(result.file);
const isValidResultList = (value) => value === undefined ||
  (Array.isArray(value) && value.every(isValidResult));
const isWellFormedRun = (run) => run !== null && typeof run === 'object' && !Array.isArray(run) &&
  isFileName(run.runId) && typeof run.complete === 'boolean' &&
  isNames(run.planned) && isValidResultList(run.results) && isValidResultList(run.settled);
const isPassingAttempt = (attempt) => attempt?.ok === true && Number(attempt.assertions) > 0;
const isPassingResult = (result) => isValidResult(result) && isPassingAttempt(result);
const hasFailedAttempt = (result) => listOf(result?.attempts)
  .some((attempt) => !isPassingAttempt(attempt));
// Per-file results a run settled (end section's, else file sections before truncation).
const settledResultsOf = (run) => (run?.complete === true ? listOf(run.results) :
  listOf(run?.settled));
const CUT_SHORT = Object.freeze({cutShort: true});

// What a result of an automatic round stands for: its first attempt. A later
// attempt in that round is a re-run past the budget and credits nothing.
function creditedResult(result, automatic) {
  const first = listOf(result?.attempts)[0];
  return automatic && listOf(result?.attempts).length > 1 ?
    {...result, ok: first?.ok === true, assertions: Number(first?.assertions) || 0} : result;
}

// Collapse duplicate entries within one run conservatively: preserve the first
// non-passing verdict and never let a duplicate pass erase a failure or retry.
function preferRunResult(prev, next) {
  if (prev === undefined) return next;
  if (!isPassingResult(prev)) return prev;
  if (!isPassingResult(next)) return next;
  return hasFailedAttempt(next) && !hasFailedAttempt(prev) ? next : prev;
}

function runFileResults(run, automatic = false) {
  const byFile = new Map();
  for (const raw of settledResultsOf(run)) {
    const result = creditedResult(raw, automatic);
    if (isFileName(result?.file)) {
      byFile.set(result.file, preferRunResult(byFile.get(result.file), result));
    }
  }
  return byFile;
}

function latestSettled(runs, inSubject, automatic, priorSeen = new Set()) {
  const latest = new Map();
  const seen = new Set(priorSeen);
  for (const run of runs.filter(inSubject)) {
    if (run?.complete !== true) listOf(run?.planned).forEach((file) => latest.set(file, CUT_SHORT));
    const isAuto = automatic.has(run?.runId);
    const inRun = runFileResults(run);
    for (const [file, result] of inRun) {
      latest.set(file, creditedResult(result, isAuto && seen.has(file)));
      seen.add(file);
    }
  }
  return latest;
}

const OUTSTANDING = Object.freeze({
  FAILED: 'failed', INTERRUPTED: 'interrupted', UNEXECUTED: 'unexecuted',
});

function outstandingKind(result) {
  if (result === undefined) return OUTSTANDING.UNEXECUTED;
  if (result === CUT_SHORT) return OUTSTANDING.INTERRUPTED;
  return isPassingResult(result) ? null : OUTSTANDING.FAILED;
}

// What the runs leave outstanding of the planned files: latest settled result decides.
function outstandingOf({planned, runs, inSubject, automatic = new Set(), priorSeen = new Set()}) {
  const latest = latestSettled(runs, inSubject, automatic, priorSeen);
  const outstanding = {failed: [], interrupted: [], unexecuted: []};
  for (const file of [...planned].sort()) {
    const kind = outstandingKind(latest.get(file));
    if (kind !== null) outstanding[kind].push(file);
  }
  return {
    ...outstanding,
    files: [...outstanding.failed, ...outstanding.interrupted, ...outstanding.unexecuted].sort(),
  };
}

function isRound(round) {
  if (round === null || typeof round !== 'object' || !isNames(round.runs) ||
      round.runs.length === 0) return false;
  if (round.trigger === CONTINUATION_TRIGGER.AUTOMATIC) return round.reason === undefined;
  return round.trigger === CONTINUATION_TRIGGER.EXPLICIT && typeof round.reason === 'string' &&
    round.reason.trim() !== '';
}

const isDeclaration = (declared) => declared !== null && typeof declared === 'object' &&
  isNames(declared.files) && Array.isArray(declared.rounds) && declared.rounds.every(isRound) &&
  HEX_DIGEST.test(declared.of);

function declaredContinuation(declared) {
  if (!isDeclaration(declared)) return null;
  const files = new Set(declared.files);
  const ids = declared.rounds.flatMap((round) => round.runs);
  const runIds = new Set(ids);
  return files.size === declared.files.length && runIds.size === ids.length &&
    files.size > 0 && runIds.size > 0 ? {files, runIds, rounds: declared.rounds} : null;
}

// Runs of automatic continuation rounds (none if declaration is malformed).
const automaticRunIds = (declared) => new Set(isDeclaration(declared) ? declared.rounds
  .filter((round) => round.trigger === CONTINUATION_TRIGGER.AUTOMATIC)
  .flatMap((round) => round.runs) : []);

// Automatic re-runs per file: every attempt after first in a run, plus each
// automatic round re-executing a file already settled in an earlier run.
function automaticReruns(runs, {inSubject, automatic, priorSeen = new Set()}) {
  const spent = new Map();
  const seen = new Set(priorSeen);
  for (const run of runs.filter(inSubject)) {
    const isAuto = automatic.has(run?.runId);
    const inRun = new Set();
    for (const result of settledResultsOf(run)) {
      const file = result?.file;
      if (!isFileName(file)) continue;
      const retryRound = isAuto && seen.has(file) ? 1 : 0;
      spent.set(file, (spent.get(file) ?? 0) +
        Math.max(listOf(result?.attempts).length, 1) - 1 + retryRound);
      inRun.add(file);
    }
    for (const file of inRun) seen.add(file);
  }
  return spent;
}

const setProblems = (outstanding, files) => [
  ...[...files].filter((file) => !outstanding.includes(file))
    .map((file) => refusal(CONTINUATION_DETAIL.GREEN_FILE + file)),
  ...outstanding.filter((file) => !files.has(file))
    .map((file) => refusal(CONTINUATION_DETAIL.RED_MISSING + file)),
];

function latestResults(runs, inSubject) {
  const latest = new Map();
  for (const run of runs.filter(inSubject)) {
    for (const [file, result] of runFileResults(run)) latest.set(file, result);
  }
  return latest;
}
function runProblems(later, files, inSubject) {
  const cleared = latestResults(later, inSubject);
  return [
    ...(later.every(isWellFormedRun) ? [] : [refusal(CONTINUATION_DETAIL.MALFORMED)]),
    ...later.flatMap((run) => listOf(run?.planned)).filter((file) => !files.has(file))
      .map((file) => refusal(CONTINUATION_DETAIL.RUN_OUTSIDE + file)),
    ...[...files].filter((file) => cleared.get(file)?.ok !== true)
      .map((file) => refusal(CONTINUATION_DETAIL.NOT_CLEARED + file)),
  ];
}
function settledCounts(runs, inSubject) {
  const counts = new Map();
  for (const run of runs.filter(inSubject)) {
    for (const file of runFileResults(run).keys()) counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return counts;
}
// Failed files that spent their automatic re-run budget or failed again in a round.
function spentBudget(report, failed, inSubject) {
  const runs = listOf(report.runs);
  const spent = automaticReruns(runs, {inSubject, automatic: automaticRunIds(report.continuation)});
  const rounds = new Set(isDeclaration(report.continuation) ?
    report.continuation.rounds.flatMap((round) => round.runs) : []);
  const counts = settledCounts(runs, inSubject);
  const again = new Set(runs.filter((run) => rounds.has(run?.runId) && inSubject(run))
    .flatMap((run) => [...runFileResults(run).keys()])
    .filter((file) => (counts.get(file) ?? 0) > 1));
  return failed.filter((file) => again.has(file) ||
    (spent.get(file) ?? 0) >= AUTOMATIC_RERUNS_PER_FILE);
}
const budgetProblems = (runs, declared, inSubject) => {
  const spent = automaticReruns(runs, {inSubject, automatic: automaticRunIds(declared)});
  return [...declared.files].filter((file) => (spent.get(file) ?? 0) > AUTOMATIC_RERUNS_PER_FILE)
    .map((file) => refusal(CONTINUATION_DETAIL.AUTOMATIC_BUDGET + file));
};
function redFilesOf(run) {
  if (!isWellFormedRun(run)) return null;
  const byFile = runFileResults(run);
  const red = new Set(run.planned.filter((file) => !isPassingResult(byFile.get(file))));
  for (const [file, result] of byFile) if (!isPassingResult(result)) red.add(file);
  return [...red].sort();
}
const runFailed = (run) => run?.complete !== true || run.exitStatus !== 0;
const explainedFailure = (run) => {
  const red = redFilesOf(run);
  return red !== null && (run.complete !== true || red.length > 0);
};
function recordCommandLaterPasses(ids, {byId, byIndex, bad, inSubject, passesByRun}) {
  const maxPassIdx = new Map();
  for (let cursor = ids.length - 1; cursor >= 0; cursor -= 1) {
    const id = ids[cursor];
    const run = byId.get(id);
    const runIdx = byIndex.get(id);
    if (!inSubject(run) || runIdx === undefined) continue;
    const held = passesByRun.get(id) ?? new Set();
    for (const [file, passIdx] of maxPassIdx) if (passIdx > runIdx) held.add(file);
    passesByRun.set(id, held);
    for (const [file, result] of runFileResults(run)) {
      if (isPassingResult(result) && !bad.has(file)) {
        maxPassIdx.set(file, Math.max(maxPassIdx.get(file) ?? -1, runIdx));
      }
    }
  }
}
function sameCommandLaterPasses(commands, runs, excludedIds, inSubject) {
  const byId = new Map();
  const byIndex = new Map();
  const bad = new Set();
  runs.forEach((run, index) => {
    byId.set(run?.runId, run);
    byIndex.set(run?.runId, index);
    if (inSubject(run) && !excludedIds.has(run?.runId)) {
      for (const [file, result] of runFileResults(run)) if (!isPassingResult(result)) bad.add(file);
    }
  });
  const passesByRun = new Map();
  for (const cmd of listOf(commands)) {
    if (cmd?.obligation !== TEST_EXECUTION_OBLIGATION || !isNames(cmd.runs)) continue;
    recordCommandLaterPasses(cmd.runs.filter((id) => !excludedIds.has(id)),
      {byId, byIndex, bad, inSubject, passesByRun});
  }
  return passesByRun;
}
function forgivenRunIds(runs, commands, rounds, files, inSubject) {
  const deciding = new Set(listOf(rounds.at(-1)?.runs));
  const declaredIds = new Set(rounds.flatMap((round) => listOf(round?.runs)));
  const laterPasses = sameCommandLaterPasses(commands, runs, declaredIds, inSubject);
  const forgiven = new Set();
  for (const run of runs.filter((entry) => inSubject(entry) && !deciding.has(entry?.runId))) {
    const red = redFilesOf(run);
    if (!runFailed(run) || red === null || (run.complete === true && red.length === 0)) continue;
    const byFile = runFileResults(run);
    const sameCmd = laterPasses.get(run.runId);
    if (red.every((file) => files.has(file) || (!byFile.has(file) && sameCmd?.has(file)))) {
      forgiven.add(run.runId);
    }
  }
  return forgiven;
}
function accountedRuns(command, byId, inSubject) {
  if (command?.obligation !== TEST_EXECUTION_OBLIGATION || !isNames(command.runs)) return null;
  const runs = command.runs.map((id) => byId.get(id));
  if (runs.some((run) => run === undefined || !inSubject(run))) return null;
  const failed = runs.filter(runFailed);
  return failed.length > 0 && failed.every(explainedFailure) ? failed : null;
}
// Failed commands' owed obligations; non-test obligations always refuse continuation.
function commandObligations(report, {inSubject}) {
  const byId = new Map(listOf(report.runs).map((run) => [run?.runId, run]));
  const owed = {untyped: [], obligations: []};
  for (const command of listOf(report.commands)) {
    if (command?.exitStatus === 0) continue;
    if (command?.obligation === TEST_EXECUTION_OBLIGATION) {
      if (accountedRuns(command, byId, inSubject) === null) owed.untyped.push(command.label);
    } else if (!isFileName(command?.obligation)) owed.untyped.push(command?.label);
    else owed.obligations.push(command.obligation);
  }
  return owed;
}
// Only a test-execution command whose every failed run the continuation forgave
// is settled. Non-test obligations are never settled by a continuation.
function settledCommandSet(commands, {runs, forgivenRuns, inSubject}) {
  const byId = new Map(listOf(runs).map((run) => [run?.runId, run]));
  const settled = new Set();
  for (const command of listOf(commands)) {
    if (command?.exitStatus === 0) continue;
    const accounted = accountedRuns(command, byId, inSubject);
    if (accounted !== null && accounted.every((run) => forgivenRuns.has(run.runId))) {
      settled.add(command);
    }
  }
  return settled;
}

// --- Corrected-candidate delta continuation admission -----------------------

const isReusedEntry = (entry) => entry !== null && typeof entry === 'object' &&
  isFileName(entry.file) && FULL_SHA.test(String(entry.fromSha)) &&
  FULL_SHA.test(String(entry.fromTree)) && isFileName(entry.runId) &&
  HEX_DIGEST.test(String(entry.dependencyDigest));
const isPriorCommit = (entry, sha) => entry !== null && typeof entry === 'object' &&
  FULL_SHA.test(String(entry.sha)) && entry.sha !== sha && FULL_SHA.test(String(entry.tree));
const isValidMergeParents = (mergeParents, sha) => mergeParents === undefined ||
  (Array.isArray(mergeParents) && mergeParents.length >= 2 &&
    mergeParents.every((entry) => FULL_SHA.test(String(entry)) && entry !== sha) &&
    new Set(mergeParents).size === mergeParents.length);

function isDeltaHeader(delta, sha) {
  return delta !== null && typeof delta === 'object' && FULL_SHA.test(String(delta.fromSha)) &&
    delta.fromSha !== sha && FULL_SHA.test(String(delta.fromTree)) &&
    HEX_DIGEST.test(String(delta.of)) && Array.isArray(delta.priorCommits) &&
    delta.priorCommits.length > 0 && delta.priorCommits.every((e) => isPriorCommit(e, sha)) &&
    isValidMergeParents(delta.mergeParents, sha);
}
const isDeltaLists = (delta) => Array.isArray(delta.changedPaths) &&
  delta.changedPaths.every((entry) => typeof entry === 'string') &&
  isNames(delta.invalidatedFiles) && Array.isArray(delta.reusedFiles) &&
  delta.reusedFiles.length > 0 && delta.reusedFiles.every(isReusedEntry) &&
  isNames(delta.executedFiles) && delta.executedFiles.length > 0 &&
  Array.isArray(delta.rounds) && delta.rounds.length > 0 && delta.rounds.every(isRound);
const isDeltaDeclaration = (delta, sha) => isDeltaHeader(delta, sha) && isDeltaLists(delta);
function addCommitMapping(commits, sha, tree) {
  if (!FULL_SHA.test(String(sha)) || !FULL_SHA.test(String(tree))) return true;
  if (commits.has(sha) && commits.get(sha) !== tree) return false;
  commits.set(sha, tree);
  return true;
}
const COMMIT_FIELD = Object.freeze({
  SHA: 'sha', TREE: 'tree', FROM_SHA: 'fromSha', FROM_TREE: 'fromTree',
});
const addCommitList = (commits, entries, shaKey, treeKey) => listOf(entries)
  .every((entry) => addCommitMapping(commits, entry?.[shaKey], entry?.[treeKey]));
function consistentDeltaCommits(delta) {
  const commits = new Map();
  const ok = addCommitMapping(commits, delta?.fromSha, delta?.fromTree) &&
    addCommitList(commits, delta?.priorCommits, COMMIT_FIELD.SHA, COMMIT_FIELD.TREE) &&
    addCommitList(commits, delta?.reusedFiles, COMMIT_FIELD.FROM_SHA, COMMIT_FIELD.FROM_TREE);
  return ok ? commits : null;
}

function parseDeltaDeclaration(delta, sha) {
  const commits = isDeltaDeclaration(delta, sha) ? consistentDeltaCommits(delta) : null;
  if (commits === null) return null;
  const mergeParents = new Set(listOf(delta.mergeParents));
  if ([...mergeParents].some((parentSha) => !commits.has(parentSha))) return null;
  const reusedMap = new Map(delta.reusedFiles.map((entry) => [entry.file, entry]));
  const executedFiles = new Set(delta.executedFiles);
  const ids = delta.rounds.flatMap((round) => round.runs);
  const runIds = new Set(ids);
  if (reusedMap.size !== delta.reusedFiles.length ||
      executedFiles.size !== delta.executedFiles.length ||
      runIds.size !== ids.length || runIds.size === 0) return null;
  return {
    fromSha: delta.fromSha, fromTree: delta.fromTree, commits, mergeParents, reusedMap,
    executedFiles, invalidatedFiles: new Set(delta.invalidatedFiles), rounds: delta.rounds, runIds,
  };
}

function deltaCoverageProblems(parsed, planned) {
  const problems = [];
  for (const file of parsed.reusedMap.keys()) {
    if (parsed.executedFiles.has(file)) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_OVERLAP + file));
    }
    if (parsed.invalidatedFiles.has(file)) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_INVALIDATED_REUSED + file));
    }
  }
  const plannedSet = new Set(listOf(planned));
  const covered = new Set([...parsed.reusedMap.keys(), ...parsed.executedFiles]);
  for (const file of plannedSet) {
    if (!covered.has(file)) problems.push(refusal(CONTINUATION_DETAIL.DELTA_PLAN_MISMATCH + file));
  }
  for (const file of covered) {
    if (!plannedSet.has(file)) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_PLAN_MISMATCH + file));
    }
  }
  return problems;
}

const isCleanPriorCheckout = (run, allowedCommits) => run?.checkout?.clean === true &&
  typeof run.checkout.head === 'string' && allowedCommits.has(run.checkout.head) &&
  allowedCommits.get(run.checkout.head) === run.checkout.tree;
const matchesPriorCheckout = (run, sha, tree) => run?.checkout?.head === sha &&
  run.checkout.tree === tree && run.checkout.clean === true;
const priorDeltaCommandRunIds = (commands, currentRunIds) => new Set(listOf(commands)
  .filter((cmd) => cmd?.label === DELTA_CONTINUATION_COMMAND_LABEL)
  .flatMap((cmd) => listOf(cmd.runs)).filter((id) => !currentRunIds.has(id)));
const priorResultsBefore = (priorRuns, entry, targetIndex, file) => priorRuns.slice(0, targetIndex)
  .filter((run) => matchesPriorCheckout(run, entry.fromSha, entry.fromTree))
  .map((run) => runFileResults(run).get(file)).filter(Boolean);

function indexPriorRuns(priorRuns, allowedCommits) {
  const problems = [];
  const priorById = new Map();
  const priorIndexById = new Map();
  priorRuns.forEach((run, index) => {
    priorById.set(run?.runId, run);
    priorIndexById.set(run?.runId, index);
    if (!isCleanPriorCheckout(run, allowedCommits)) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_PRIOR_CHECKOUT + String(run?.runId)));
    }
  });
  return {problems, priorById, priorIndexById};
}

function latestResultsWithIndex(runs, predicate) {
  const latest = new Map();
  runs.forEach((run, index) => {
    if (!predicate(run)) return;
    if (run?.complete !== true) {
      listOf(run?.planned).forEach((file) => latest.set(file, {result: CUT_SHORT, index}));
    }
    for (const [file, result] of runFileResults(run)) latest.set(file, {result, index});
  });
  return latest;
}

// Cross-commit failure clearance is forbidden on merge compositions and only valid on a
// linear delta-continuation run that strictly follows a non-fromSha ancestor's failure.
const canCrossCommitClear = ({parsed, reusedEntry, reusedIndex, failingSha, failingIndex,
  priorDeltaRunIds}) => parsed.mergeParents.size === 0 && priorDeltaRunIds.has(reusedEntry.runId) &&
  failingSha !== parsed.fromSha && failingIndex < reusedIndex;

function otherCommitsBlockReuse({parsed, file, entry, runIndex, latestByCommit, priorDeltaRunIds}) {
  for (const [commit, commitLatest] of latestByCommit) {
    const other = commit === entry.fromSha ? null : commitLatest.get(file);
    if (!other || isPassingResult(other.result)) continue;
    if (!canCrossCommitClear({
      parsed, reusedEntry: entry, reusedIndex: runIndex,
      failingSha: commit, failingIndex: other.index, priorDeltaRunIds,
    })) return true;
  }
  return false;
}

function verifyDeltaReusedFiles(parsed, priorRuns, allowedCommits, priorDeltaRunIds) {
  const {problems, priorById, priorIndexById} = indexPriorRuns(priorRuns, allowedCommits);
  const reusedByFile = new Map();
  const latestByCommit = new Map([...allowedCommits.keys()].map((commit) => [commit,
    latestResultsWithIndex(priorRuns,
      (run) => run?.checkout?.head === commit && run?.checkout?.clean === true)]));
  for (const [file, entry] of parsed.reusedMap) {
    const run = priorById.get(entry.runId);
    const runIndex = priorIndexById.get(entry.runId);
    const inRun = matchesPriorCheckout(run, entry.fromSha, entry.fromTree) ?
      runFileResults(run).get(file) : null;
    const latest = latestByCommit.get(entry.fromSha)?.get(file)?.result;
    if (!isPassingResult(inRun) || !isPassingResult(latest) || otherCommitsBlockReuse({
      parsed, file, entry, runIndex, latestByCommit, priorDeltaRunIds,
    })) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_REUSE_UNPROVEN + file));
      continue;
    }
    reusedByFile.set(file, {
      entry, earlier: priorResultsBefore(priorRuns, entry, runIndex, file), result: inRun, runIndex,
    });
  }
  return {problems, reusedByFile};
}

const deltaAutomaticRunIds = (rounds, {countFirstRound}) => new Set(
  (countFirstRound ? rounds : rounds.slice(1))
    .filter((round) => round.trigger === CONTINUATION_TRIGGER.AUTOMATIC)
    .flatMap((round) => round.runs));

const failedAttemptCount = (result) => {
  const attempts = listOf(result?.attempts);
  return attempts.length > 0 ? attempts.filter((attempt) => !isPassingAttempt(attempt)).length :
    (isPassingResult(result) ? 0 : 1);
};

function recordFileCounts(state, {file, commit, count, failed, isPriorDelta}) {
  state.totalAttempts.set(file, (state.totalAttempts.get(file) ?? 0) + count);
  state.inRunRetries.set(file, (state.inRunRetries.get(file) ?? 0) + (count - 1));
  const prevFailed = state.failedAttempts.get(file) ?? 0;
  if (isPriorDelta && prevFailed > 0) {
    state.crossCommitRetries.set(file, (state.crossCommitRetries.get(file) ?? 0) + 1);
  }
  state.failedAttempts.set(file, prevFailed + failed);
  const byCommit = state.attemptsByCommit.get(file) ?? new Map();
  byCommit.set(commit, (byCommit.get(commit) ?? 0) + count);
  state.attemptsByCommit.set(file, byCommit);
}

function priorAttemptCounts(runs, inSubject, {priorDeltaRunIds = new Set()} = {}) {
  const state = {
    totalAttempts: new Map(), inRunRetries: new Map(), failedAttempts: new Map(),
    crossCommitRetries: new Map(), attemptsByCommit: new Map(),
  };
  for (const run of runs.filter(inSubject)) {
    const commit = run?.checkout?.head ?? '';
    const isPriorDelta = priorDeltaRunIds.has(run?.runId);
    for (const result of settledResultsOf(run)) {
      recordFileCounts(state, {
        file: result?.file, commit, count: Math.max(listOf(result?.attempts).length, 1),
        failed: failedAttemptCount(result), isPriorDelta,
      });
    }
  }
  return state;
}

const sameCommitReruns = (attemptsByCommit, file) => [...(attemptsByCommit?.get(file) ??
  new Map()).values()].reduce((sum, attempts) => sum + Math.max(0, attempts - 1), 0);
// Automatic re-runs already spent before current candidate: in-run retries, same-commit
// retries (including [F]->[P]), repeated failures, and prior cross-commit delta retries.
const priorAutomaticReruns = (counts, file) => Math.max(
  counts.inRunRetries.get(file) ?? 0, sameCommitReruns(counts.attemptsByCommit, file),
  Math.max(0, (counts.failedAttempts.get(file) ?? 0) - 1),
  counts.crossCommitRetries?.get(file) ?? 0);

function deltaBudgetState(priorRuns, deltaRuns, {
  rounds, isAllowedPrior, inSubject, priorDeltaRunIds,
}) {
  const counts = priorAttemptCounts(priorRuns, isAllowedPrior, {priorDeltaRunIds});
  const automatic = deltaAutomaticRunIds(rounds, {countFirstRound: true});
  const priorSeen = new Set(counts.totalAttempts.keys());
  return {
    counts, unchanged: automaticReruns(deltaRuns, {inSubject, automatic, priorSeen}),
    changed: automaticReruns(deltaRuns, {inSubject, automatic}),
  };
}

function deltaBudgetProblems({priorRuns, deltaRuns, parsed, isAllowedPrior, inSubject,
  priorDeltaRunIds}) {
  const {counts, unchanged, changed} = deltaBudgetState(priorRuns, deltaRuns, {
    rounds: parsed.rounds, isAllowedPrior, inSubject, priorDeltaRunIds,
  });
  return [...parsed.executedFiles].filter((file) => {
    const deltaAuto = unchanged.get(file) ?? 0;
    const effective = parsed.invalidatedFiles.has(file) ? (changed.get(file) ?? 0) :
      (deltaAuto > 0 ? priorAutomaticReruns(counts, file) + deltaAuto :
        (counts.inRunRetries.get(file) ?? 0));
    return effective > AUTOMATIC_RERUNS_PER_FILE;
  }).map((file) => refusal(CONTINUATION_DETAIL.AUTOMATIC_BUDGET + file));
}

const allowedDeltaCommits = (delta) => consistentDeltaCommits(delta) ?? new Map();

function deltaSpentBudget(report, failed, inSubject) {
  const delta = report?.deltaContinuation;
  if (!delta || typeof delta !== 'object') return [];
  const invalidated = new Set(listOf(delta.invalidatedFiles));
  const rounds = listOf(delta.rounds);
  const deltaIds = new Set(rounds.flatMap((round) => listOf(round?.runs)));
  const runs = listOf(report.runs);
  const priorRuns = runs.filter((run) => !deltaIds.has(run?.runId));
  const deltaRuns = runs.filter((run) => deltaIds.has(run?.runId));
  const allowedCommits = allowedDeltaCommits(delta);
  const {counts, unchanged, changed} = deltaBudgetState(priorRuns, deltaRuns, {
    rounds, isAllowedPrior: (run) => isCleanPriorCheckout(run, allowedCommits), inSubject,
    priorDeltaRunIds: priorDeltaCommandRunIds(report.commands, deltaIds),
  });
  const followUpIds = new Set(rounds.slice(1).flatMap((round) => listOf(round?.runs)));
  const deltaCounts = settledCounts(deltaRuns, inSubject);
  const failedInFollowUp = new Set(deltaRuns
    .filter((run) => followUpIds.has(run?.runId) && inSubject(run))
    .flatMap((run) => [...runFileResults(run).keys()])
    .filter((file) => (deltaCounts.get(file) ?? 0) +
      (invalidated.has(file) ? 0 : (counts.totalAttempts.get(file) ?? 0)) > 1));
  return failed.filter((file) => failedInFollowUp.has(file) ||
    (invalidated.has(file) ? (changed.get(file) ?? 0) :
      priorAutomaticReruns(counts, file) + (unchanged.get(file) ?? 0)) >=
    AUTOMATIC_RERUNS_PER_FILE);
}

function isFileClearedForPriorRun(file, run, index, parsed, reusedByFile, priorDeltaRunIds) {
  if (parsed.executedFiles.has(file)) return true;
  const reused = reusedByFile.get(file);
  if (!reused) return false;
  return matchesPriorCheckout(run, reused.entry.fromSha, reused.entry.fromTree) ?
    reused.runIndex > index : canCrossCommitClear({
      parsed, reusedEntry: reused.entry, reusedIndex: reused.runIndex,
      failingSha: run?.checkout?.head, failingIndex: index, priorDeltaRunIds,
    });
}

const isClearedPriorRun = (run, index, parsed, reusedByFile, priorDeltaRunIds) =>
  runFailed(run) && explainedFailure(run) && redFilesOf(run).every((file) =>
    isFileClearedForPriorRun(file, run, index, parsed, reusedByFile, priorDeltaRunIds));

function deltaForgivenRunIds({
  priorRuns, deltaRuns, parsed, reusedByFile, inSubject, isAllowedPrior, priorDeltaRunIds,
}) {
  const deciding = new Set(listOf(parsed.rounds.at(-1)?.runs));
  const forgiven = new Set();
  priorRuns.forEach((run, index) => {
    if (isAllowedPrior(run) &&
        isClearedPriorRun(run, index, parsed, reusedByFile, priorDeltaRunIds)) {
      forgiven.add(run.runId);
    }
  });
  for (const run of deltaRuns) {
    if (inSubject(run) && !deciding.has(run?.runId) && runFailed(run) && explainedFailure(run) &&
        redFilesOf(run).every((file) => parsed.executedFiles.has(file))) forgiven.add(run.runId);
  }
  return forgiven;
}

const hasDeclaredRuns = (runs, runIds) => {
  const present = new Set(listOf(runs).map((run) => run?.runId));
  return [...runIds].every((id) => present.has(id));
};
const hasValidDeclaredRuns = (report, parsed) => parsed !== null && isNames(report.planned) &&
  Array.isArray(report.runs) && report.runs.every(isWellFormedRun) &&
  hasUniqueRunIds(report.runs) && hasDeclaredRuns(report.runs, parsed.runIds);

function deltaContinuationOf(report, {sha, inSubject, allowDelta}) {
  if (allowDelta !== true) {
    return {...NO_CONTINUATION, problems: [{code: DELTA_NOT_RECEIPTABLE_CODE,
      detail: CONTINUATION_DETAIL.DELTA_NOT_RECEIPTABLE}]};
  }
  const parsed = parseDeltaDeclaration(report.deltaContinuation, sha);
  if (!hasValidDeclaredRuns(report, parsed)) {
    return {...NO_CONTINUATION, problems: [refusal(CONTINUATION_DETAIL.DELTA_MALFORMED)]};
  }
  const isAllowedPrior = (run) => isCleanPriorCheckout(run, parsed.commits);
  const priorRuns = listOf(report.runs).filter((run) => !parsed.runIds.has(run?.runId));
  const deltaRuns = listOf(report.runs).filter((run) => parsed.runIds.has(run?.runId));
  const priorDeltaRunIds = priorDeltaCommandRunIds(report.commands, parsed.runIds);
  const verifiedReuse = verifyDeltaReusedFiles(parsed, priorRuns, parsed.commits, priorDeltaRunIds);
  const problems = [
    ...deltaCoverageProblems(parsed, report.planned), ...verifiedReuse.problems,
    ...deltaRuns.filter((run) => !inSubject(run))
      .map((run) => refusal(CONTINUATION_DETAIL.DELTA_EXEC_CHECKOUT + String(run?.runId))),
    ...runProblems(deltaRuns, parsed.executedFiles, inSubject),
    ...deltaBudgetProblems({
      priorRuns, deltaRuns, parsed, isAllowedPrior, inSubject, priorDeltaRunIds,
    }),
  ];
  if (problems.length > 0) return {...NO_CONTINUATION, problems, runIds: parsed.runIds};
  const forgivenRuns = deltaForgivenRunIds({
    priorRuns, deltaRuns, parsed, reusedByFile: verifiedReuse.reusedByFile,
    inSubject, isAllowedPrior, priorDeltaRunIds,
  });
  return {
    problems, active: true, delta: true, runIds: parsed.runIds, forgivenRuns,
    forgivenCommands: settledCommandSet(report.commands,
      {runs: report.runs, forgivenRuns, inSubject: (run) => inSubject(run) || isAllowedPrior(run)}),
    allowedPriorRuns: new Set(priorRuns.filter(isAllowedPrior).map((run) => run.runId)),
    reusedByFile: verifiedReuse.reusedByFile, invalidatedFiles: parsed.invalidatedFiles,
  };
}

// What the report's declared continuation (or delta continuation) admits.
function continuationOf(report, {inSubject, sha = null, allowDelta = false}) {
  if (report.continuation !== undefined && report.deltaContinuation !== undefined) {
    return {...NO_CONTINUATION, problems: [refusal(CONTINUATION_DETAIL.MALFORMED)]};
  }
  if (report.deltaContinuation !== undefined) {
    return deltaContinuationOf(report, {sha, inSubject, allowDelta});
  }
  if (report.continuation === undefined) {
    const dup = duplicateRunIdProblems(listOf(report.runs), refusal);
    return dup.length > 0 ? {...NO_CONTINUATION, problems: dup} : NO_CONTINUATION;
  }
  const declared = declaredContinuation(report.continuation);
  if (!hasValidDeclaredRuns(report, declared)) {
    return {...NO_CONTINUATION, problems: [refusal(CONTINUATION_DETAIL.MALFORMED)]};
  }
  const prior = report.runs.filter((run) => !declared.runIds.has(run?.runId));
  const later = report.runs.filter((run) => declared.runIds.has(run?.runId));
  const problems = [
    ...setProblems(outstandingOf({planned: report.planned, runs: prior, inSubject}).files,
      declared.files),
    ...runProblems(later, declared.files, inSubject),
    ...causalOrderProblems({runs: report.runs, declared, inSubject, settledResultsOf,
      isPassingResult, refusal}),
    ...budgetProblems(report.runs, report.continuation, inSubject),
  ];
  if (problems.length > 0) return {...NO_CONTINUATION, problems, runIds: declared.runIds};
  const forgivenRuns = forgivenRunIds(
    report.runs, report.commands, declared.rounds, declared.files, inSubject);
  return {...NO_CONTINUATION, problems, active: true, runIds: declared.runIds, forgivenRuns,
    forgivenCommands: settledCommandSet(
      report.commands, {runs: report.runs, forgivenRuns, inSubject})};
}
function upsertSettledResult(settled, next) {
  const list = Array.isArray(settled) ? settled : [];
  if (!next || typeof next.file !== 'string') return [...list, next];
  const index = list.findIndex((entry) => entry?.file === next.file);
  if (index < 0) return [...list, next];
  const prevAttempts = Array.isArray(list[index]?.attempts) ? list[index].attempts.length : 1;
  const nextAttempts = Array.isArray(next.attempts) ? next.attempts.length : 1;
  return nextAttempts < prevAttempts ?
    list : [...list.slice(0, index), next, ...list.slice(index + 1)];
}
const deltaRunSide = (run, continuation, inSubject) =>
  (continuation.runIds.has(run?.runId) && inSubject(run) ? CONTINUATION_SIDE.LATER :
    (continuation.allowedPriorRuns.has(run?.runId) ? CONTINUATION_SIDE.EARLIER : null));
function collectDeltaExecuted(runs, continuation, inSubject, byFile) {
  const executed = new Map();
  for (const run of runs) {
    const side = deltaRunSide(run, continuation, inSubject);
    if (side === null) continue;
    for (const [file, result] of runFileResults(run)) {
      if (byFile.has(file)) continue;
      const held = executed.get(file) || {earlier: [], later: []};
      held[side].push(result);
      executed.set(file, held);
    }
  }
  return executed;
}
function deltaMergedEntries(runs, continuation, inSubject, merge) {
  const byFile = new Map();
  for (const [file, {earlier, result}] of continuation.reusedByFile) {
    byFile.set(file, earlier.length > 0 ? merge(file, earlier, [result]) : merge(file, [result]));
  }
  const executed = collectDeltaExecuted(runs, continuation, inSubject, byFile);
  for (const [file, {earlier, later}] of executed) {
    byFile.set(file, merge(file, earlier, later, !continuation.invalidatedFiles.has(file)));
  }
  return byFile;
}
const hasValidContinuationShape = (report, sha) =>
  !(report.continuation !== undefined && report.deltaContinuation !== undefined) &&
  (report.continuation === undefined ||
    hasValidDeclaredRuns(report, declaredContinuation(report.continuation))) &&
  (report.deltaContinuation === undefined ||
    hasValidDeclaredRuns(report, parseDeltaDeclaration(report.deltaContinuation, sha)));
function deltaContinuationPlan(report, {sha, inSubject, allowDelta, outstanding}) {
  const refuse = (reason) => ({outcome: CONTINUATION_OUTCOME.REFUSED, reason});
  if (allowDelta !== true) return refuse(CONTINUATION_REFUSAL.DELTA_RECEIPT_REQUIRED);
  if (!hasValidDeclaredRuns(report, parseDeltaDeclaration(report.deltaContinuation, sha))) {
    return refuse(CONTINUATION_REFUSAL.UNREADABLE);
  }
  const allowedCommits = allowedDeltaCommits(report.deltaContinuation);
  const inAnyValid = (run) => inSubject(run) || isCleanPriorCheckout(run, allowedCommits);
  const owed = commandObligations(report, {inSubject: inAnyValid});
  if (owed.untyped.length > 0) return refuse(CONTINUATION_REFUSAL.UNTYPED_OUTCOME);
  if (owed.obligations.length > 0) return refuse(CONTINUATION_REFUSAL.OBLIGATION_OUTSTANDING);
  const files = outstanding(report, {sha});
  if (files.files.length === 0) return refuse(CONTINUATION_REFUSAL.COMPLETE);
  const spent = deltaSpentBudget(report, [...files.failed, ...files.interrupted], inSubject);
  return {
    outcome: files.failed.length > AUTOMATIC_RERUN_MAX_FILES || spent.length > 0 ?
      CONTINUATION_OUTCOME.INVESTIGATE : CONTINUATION_OUTCOME.CONTINUE,
    delta: true, ...files, spent,
  };
}

export {
  AUTOMATIC_RERUN_MAX_FILES, AUTOMATIC_RERUNS_PER_FILE, CLEARED_BY_CONTINUATION,
  CONTINUATION_COMMAND_LABEL, CONTINUATION_OUTCOME, CONTINUATION_REFUSAL, CONTINUATION_REFUSED_CODE,
  CONTINUATION_SIDE, CONTINUATION_TRIGGER, DELTA_CONTINUATION_COMMAND_LABEL,
  DELTA_NOT_RECEIPTABLE_CODE, NO_CONTINUATION, RETRY_FAILED_ONCE_ENABLED, RETRY_FAILED_ONCE_ENV,
  TEST_EXECUTION_OBLIGATION, allowedDeltaCommits, automaticReruns, automaticRunIds,
  commandObligations, continuationOf, deltaAutomaticRunIds, deltaContinuationPlan,
  deltaMergedEntries, deltaSpentBudget, hasValidContinuationShape, isCleanPriorCheckout,
  isPassingAttempt, isPassingResult, isWellFormedRun, outstandingOf, priorAttemptCounts,
  priorAutomaticReruns, runFileResults, spentBudget, upsertSettledResult,
};
