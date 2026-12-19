/**
 * Continuation set arithmetic for execution reports (same-SHA and
 * corrected-candidate delta continuation). Admission stays owned by
 * scripts/test-execution-report.js; this leaf imports nothing.
 */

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
import {
  automaticRerunsByInvocation, computeOutstandingObligations, formatInvocationLabel,
  invocationIdentityOfResult,
} from './test-execution-invocation-plan.js';
import {
  defaultSemanticInvocation, deltaCoverageSemanticProblems, deltaRunSemanticProblems,
  latestSemanticResultsWithIndex, mergeObservedSemanticMaps, observedSemanticKeysByFile,
  parseDeltaExecutedInvocations, priorSemanticAttemptCounts, priorSemanticAutomaticReruns,
  redSemanticInvocationsOfRun, resultSemanticIdentity, reusedEntrySemanticIdentity,
  semanticInvocationIdentity,
} from './test-execution-delta-invocations.js';
import {nonRetryableFailedFiles} from './test-retry-policy.js';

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
  DELTA_AMBIGUOUS_REUSE: 'delta continuation cannot reuse multi-invocation file: ',
  DELTA_PRIOR_CHECKOUT: 'delta continuation carries a prior run outside declared clean commits: ',
  DELTA_EXEC_CHECKOUT: 'delta continuation run executed outside the subject checkout: ',
});
const NO_CONTINUATION = Object.freeze({
  problems: [], active: false, delta: false, runIds: new Set(), forgivenRuns: new Set(),
  forgivenCommands: new Set(), allowedPriorRuns: new Set(), reusedByKey: new Map(),
  invalidatedFiles: new Set(),
});

function refusal(detail) {
  return {code: CONTINUATION_REFUSED_CODE, detail};
}

function isNames(value) {
  return Array.isArray(value) && value.every((name) => typeof name === 'string' && name !== '');
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

// Per-file results a run settled (end section's, else file sections before truncation).
function settledResultsOf(run) {
  return run?.complete === true ? listOf(run.results) : listOf(run?.settled);
}

const CUT_SHORT = Object.freeze({cutShort: true});

// What a result of an automatic round stands for: its first attempt. A later
// attempt in that round is a re-run past the budget and credits nothing.
function creditedResult(result, automatic) {
  const first = listOf(result?.attempts)[0];
  return automatic && listOf(result?.attempts).length > 1 ?
    {...result, ok: first?.ok === true, assertions: Number(first?.assertions) || 0} : result;
}

// What the runs leave outstanding of the planned obligations: latest settled
// semantic invocation decides (preserving re-batched settled work and distinct
// seeds/purposes).
function outstandingOf({
  planned, runs, inSubject, automatic = new Set(), sha = null, includeStartedRuns = true,
}) {
  return computeOutstandingObligations({
    planned, runs, inSubject, settledResultsOf, creditResult: creditedResult,
    automatic, sha, includeStartedRuns,
  });
}

function isRound(round) {
  if (round === null || typeof round !== 'object' || !isNames(round.runs) ||
      round.runs.length === 0) return false;
  if (round.trigger === CONTINUATION_TRIGGER.AUTOMATIC) return round.reason === undefined;
  return round.trigger === CONTINUATION_TRIGGER.EXPLICIT && typeof round.reason === 'string' &&
    round.reason.trim() !== '';
}

function isDeclaration(declared) {
  return declared !== null && typeof declared === 'object' && isNames(declared.files) &&
    Array.isArray(declared.rounds) && declared.rounds.every(isRound) &&
    HEX_DIGEST.test(declared.of);
}

function declaredContinuation(declared) {
  if (!isDeclaration(declared)) return null;
  const files = new Set(declared.files);
  const ids = declared.rounds.flatMap((round) => round.runs);
  const runIds = new Set(ids);
  return files.size === declared.files.length && runIds.size === ids.length &&
    files.size > 0 && runIds.size > 0 ? {files, runIds, rounds: declared.rounds} : null;
}

// Runs of automatic continuation rounds (none if declaration is malformed).
function automaticRunIds(declared) {
  return new Set(isDeclaration(declared) ? declared.rounds
    .filter((round) => round.trigger === CONTINUATION_TRIGGER.AUTOMATIC)
    .flatMap((round) => round.runs) : []);
}

// Automatic re-runs per file: every attempt after first plus every automatic
// round. An unsettled killed/timed-out automatic round (not a thermal stop)
// still spends its planned files' automatic budget so crashes cannot reset it.
function automaticReruns(runs, {inSubject, automatic}) {
  const spent = new Map();
  for (const run of runs.filter(inSubject)) {
    const round = automatic.has(run?.runId) ? 1 : 0;
    for (const result of settledResultsOf(run)) {
      spent.set(result?.file, (spent.get(result?.file) ?? 0) +
        Math.max(listOf(result?.attempts).length, 1) - 1 + round);
    }
  }
  return spent;
}

function setProblems(outstanding, files) {
  return [
    ...[...files].filter((file) => !outstanding.includes(file))
      .map((file) => refusal(CONTINUATION_DETAIL.GREEN_FILE + file)),
    ...outstanding.filter((file) => !files.has(file))
      .map((file) => refusal(CONTINUATION_DETAIL.RED_MISSING + file)),
  ];
}

function latestResults(runs, inSubject) {
  const latest = new Map();
  for (const run of runs.filter(inSubject)) {
    for (const result of settledResultsOf(run)) latest.set(result?.file, result);
  }
  return latest;
}

function runProblems(later, files, inSubject) {
  const cleared = latestResults(later, inSubject);
  return [
    ...later.flatMap((run) => listOf(run?.planned))
      .filter((file) => !files.has(file))
      .map((file) => refusal(CONTINUATION_DETAIL.RUN_OUTSIDE + file)),
    ...[...files].filter((file) => cleared.get(file)?.ok !== true)
      .map((file) => refusal(CONTINUATION_DETAIL.NOT_CLEARED + file)),
  ];
}

// Failed files/invocations that spent their automatic re-run budget or failed again in a round.
function spentBudget(report, failed, inSubject, {sha = null, failedInvocations = null} = {}) {
  const runs = listOf(report.runs);
  const automatic = automaticRunIds(report.continuation);
  const rounds = new Set(isDeclaration(report.continuation) ?
    report.continuation.rounds.flatMap((round) => round.runs) : []);
  if (Array.isArray(failedInvocations) && failedInvocations.length > 0) {
    const byId = automaticRerunsByInvocation({runs, inSubject, automatic, settledResultsOf, sha});
    const againIds = new Set(runs.filter((run) => rounds.has(run?.runId) && inSubject(run))
      .flatMap((run) => settledResultsOf(run)
        .map((result) => invocationIdentityOfResult(result, run, sha).invocationId)));
    return [...new Set(failedInvocations
      .filter((id) => againIds.has(id.invocationId) ||
        (byId.get(id.invocationId)?.count ?? 0) >= AUTOMATIC_RERUNS_PER_FILE)
      .map((id) => id.file))].sort();
  }
  const spent = automaticReruns(runs, {inSubject, automatic});
  const again = new Set(runs.filter((run) => rounds.has(run?.runId) && inSubject(run))
    .flatMap((run) => settledResultsOf(run).map((result) => result?.file)));
  return failed.filter((file) => again.has(file) ||
    (spent.get(file) ?? 0) >= AUTOMATIC_RERUNS_PER_FILE);
}

function budgetProblems(runs, declared, inSubject, sha = null) {
  const declaredFiles = new Set(declared.files);
  const spentById = automaticRerunsByInvocation({
    runs, inSubject, automatic: automaticRunIds(declared), settledResultsOf, sha,
  });
  const problems = [];
  for (const {identity, count} of spentById.values()) {
    if (declaredFiles.has(identity.file) && count > AUTOMATIC_RERUNS_PER_FILE) {
      problems.push(
        refusal(CONTINUATION_DETAIL.AUTOMATIC_BUDGET + formatInvocationLabel(identity)),
      );
    }
  }
  return problems;
}

function redFilesOf(run) {
  if (run?.complete === true) {
    return listOf(run.results).filter((result) => result?.ok !== true)
      .map((result) => result?.file);
  }
  const settledOk = new Set(listOf(run?.settled).filter((result) => result?.ok === true)
    .map((result) => result.file));
  return listOf(run?.planned).filter((file) => !settledOk.has(file));
}

const runFailed = (run) => run?.complete !== true || run.exitStatus !== 0;
const explainedFailure = (run) => run?.complete !== true ||
  redSemanticInvocationsOfRun(run, settledResultsOf).size > 0;

function forgivenRunIds(runs, rounds, files, inSubject) {
  const deciding = new Set(listOf(rounds.at(-1)?.runs));
  const forgiven = new Set();
  for (const run of runs.filter((entry) => inSubject(entry) && !deciding.has(entry?.runId))) {
    if (runFailed(run) && explainedFailure(run) &&
        redFilesOf(run).every((file) => files.has(file))) {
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
  const commands = listOf(report.commands);
  const byId = new Map(listOf(report.runs).map((run) => [run?.runId, run]));
  const owed = {untyped: [], obligations: []};
  for (const command of commands) {
    if (command?.exitStatus === 0) continue;
    if (command?.obligation === TEST_EXECUTION_OBLIGATION) {
      if (accountedRuns(command, byId, inSubject) === null) owed.untyped.push(command.label);
    } else if (typeof command?.obligation !== 'string' || command.obligation === '') {
      owed.untyped.push(command?.label);
    } else {
      owed.obligations.push(command.obligation);
    }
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

function isReusedEntry(entry) {
  return entry !== null && typeof entry === 'object' &&
    typeof entry.file === 'string' && entry.file !== '' &&
    FULL_SHA.test(String(entry.fromSha)) && FULL_SHA.test(String(entry.fromTree)) &&
    typeof entry.runId === 'string' && entry.runId !== '' &&
    HEX_DIGEST.test(String(entry.dependencyDigest)) &&
    reusedEntrySemanticIdentity(entry) !== null;
}

function isPriorCommit(entry, sha) {
  return entry !== null && typeof entry === 'object' &&
    FULL_SHA.test(String(entry.sha)) && entry.sha !== sha &&
    FULL_SHA.test(String(entry.tree));
}

function isValidMergeParents(mergeParents, sha) {
  if (mergeParents === undefined) return true;
  return Array.isArray(mergeParents) && mergeParents.length >= 2 &&
    mergeParents.every((entry) => FULL_SHA.test(String(entry)) && entry !== sha) &&
    new Set(mergeParents).size === mergeParents.length;
}

function isDeltaHeader(delta, sha) {
  if (delta === null || typeof delta !== 'object' || !FULL_SHA.test(String(delta.fromSha)) ||
      delta.fromSha === sha || !FULL_SHA.test(String(delta.fromTree)) ||
      !HEX_DIGEST.test(String(delta.of))) return false;
  return Array.isArray(delta.priorCommits) && delta.priorCommits.length > 0 &&
    delta.priorCommits.every((entry) => isPriorCommit(entry, sha)) &&
    isValidMergeParents(delta.mergeParents, sha);
}

function isDeltaLists(delta) {
  return Array.isArray(delta.changedPaths) &&
    delta.changedPaths.every((entry) => typeof entry === 'string') &&
    Array.isArray(delta.invalidatedFiles) &&
    delta.invalidatedFiles.every((entry) => typeof entry === 'string' && entry !== '') &&
    Array.isArray(delta.reusedFiles) && delta.reusedFiles.length > 0 &&
    delta.reusedFiles.every(isReusedEntry) && isNames(delta.executedFiles) &&
    delta.executedFiles.length > 0 && Array.isArray(delta.rounds) && delta.rounds.length > 0 &&
    delta.rounds.every(isRound);
}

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

function addCommitList(commits, entries, shaKey, treeKey) {
  return listOf(entries).every((entry) => addCommitMapping(commits, entry?.[shaKey],
    entry?.[treeKey]));
}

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
  const reusedMap = new Map();
  for (const entry of delta.reusedFiles) {
    const resolved = reusedEntrySemanticIdentity(entry);
    if (resolved === null || reusedMap.has(resolved.identity.invocationId)) return null;
    reusedMap.set(resolved.identity.invocationId, {...entry, ...resolved});
  }
  const executedFiles = new Set(delta.executedFiles);
  const parsedExec = parseDeltaExecutedInvocations(delta.executedInvocations, executedFiles);
  const ids = delta.rounds.flatMap((round) => round.runs);
  const runIds = new Set(ids);
  if (!parsedExec.valid || executedFiles.size !== delta.executedFiles.length ||
      runIds.size !== ids.length || runIds.size === 0) return null;
  return {
    fromSha: delta.fromSha, fromTree: delta.fromTree, commits, mergeParents, reusedMap,
    executedFiles, executedKeys: parsedExec.executedKeys,
    invalidatedFiles: new Set(delta.invalidatedFiles), rounds: delta.rounds, runIds,
  };
}

function isCleanPriorCheckout(run, allowedCommits) {
  const head = run?.checkout?.head;
  const tree = run?.checkout?.tree;
  return run?.checkout?.clean === true && typeof head === 'string' &&
    allowedCommits.has(head) && allowedCommits.get(head) === tree;
}

function matchesPriorCheckout(run, sha, tree) {
  const checkout = run?.checkout;
  return checkout?.head === sha && checkout?.tree === tree && checkout?.clean === true;
}

function priorResultsBefore(priorRuns, entry, targetIndex, key) {
  const earlier = [];
  for (let index = 0; index < targetIndex; index += 1) {
    const run = priorRuns[index];
    if (!matchesPriorCheckout(run, entry.fromSha, entry.fromTree)) continue;
    for (const result of settledResultsOf(run)) {
      if (resultSemanticIdentity(result, run).invocationId === key) earlier.push(result);
    }
  }
  return earlier;
}

function indexPriorRuns(priorRuns, allowedCommits) {
  const problems = [];
  const priorById = new Map();
  const priorIndexById = new Map();
  for (let index = 0; index < priorRuns.length; index += 1) {
    const run = priorRuns[index];
    priorById.set(run?.runId, run);
    priorIndexById.set(run?.runId, index);
    if (!isCleanPriorCheckout(run, allowedCommits)) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_PRIOR_CHECKOUT + String(run?.runId)));
    }
  }
  return {problems, priorById, priorIndexById};
}

const isPassingResult = (result) => result?.ok === true && Number(result.assertions) > 0;

function priorDeltaCommandRunIds(commands, currentRunIds) {
  return new Set(listOf(commands)
    .filter((cmd) => cmd?.label === DELTA_CONTINUATION_COMMAND_LABEL)
    .flatMap((cmd) => listOf(cmd.runs))
    .filter((id) => !currentRunIds.has(id)));
}

// Cross-commit failure clearance is forbidden on merge compositions and only valid on a
// linear delta-continuation run that strictly follows a non-fromSha ancestor's failure.
function canCrossCommitClear({parsed, reusedEntry, reusedIndex, failingSha, failingIndex,
  priorDeltaRunIds}) {
  if (parsed.mergeParents.size > 0 || !priorDeltaRunIds.has(reusedEntry.runId)) return false;
  return failingSha !== parsed.fromSha && failingIndex < reusedIndex;
}

function otherCommitsBlockReuse({parsed, key, entry, runIndex, latestByCommit, priorDeltaRunIds}) {
  for (const [commit, commitLatest] of latestByCommit) {
    const other = commit === entry.fromSha ? null : commitLatest.get(key);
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
  const reusedByKey = new Map();
  const latestByCommit = new Map([...allowedCommits.keys()].map((commit) => [commit,
    latestSemanticResultsWithIndex(priorRuns,
      (run) => run?.checkout?.head === commit && run?.checkout?.clean === true,
      settledResultsOf, CUT_SHORT)]));
  const observedByFile = observedSemanticKeysByFile(
    priorRuns, (run) => isCleanPriorCheckout(run, allowedCommits), settledResultsOf,
  );
  for (const [key, entry] of parsed.reusedMap) {
    const label = formatInvocationLabel(entry.identity);
    if (!entry.hasExplicitInvocation && (observedByFile.get(entry.file)?.size ?? 0) > 1) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_AMBIGUOUS_REUSE + entry.file));
      continue;
    }
    const run = priorById.get(entry.runId);
    const runIndex = priorIndexById.get(entry.runId);
    const matchesInRun = matchesPriorCheckout(run, entry.fromSha, entry.fromTree) ?
      settledResultsOf(run).filter((result) =>
        resultSemanticIdentity(result, run).invocationId === key) : [];
    if (matchesInRun.length > 1) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_AMBIGUOUS_REUSE + label));
      continue;
    }
    const inRun = matchesInRun[0] ?? null;
    const latest = latestByCommit.get(entry.fromSha)?.get(key)?.result;
    if (!isPassingResult(inRun) || !isPassingResult(latest) || otherCommitsBlockReuse({
      parsed, key, entry, runIndex, latestByCommit, priorDeltaRunIds,
    })) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_REUSE_UNPROVEN + label));
      continue;
    }
    reusedByKey.set(key, {
      key, identity: entry.identity, entry, run,
      earlier: priorResultsBefore(priorRuns, entry, runIndex, key), result: inRun, runIndex,
    });
  }
  return {problems, reusedByKey};
}

function deltaAutomaticRunIds(rounds, {countFirstRound}) {
  const slice = countFirstRound ? rounds : rounds.slice(1);
  return new Set(slice
    .filter((round) => round.trigger === CONTINUATION_TRIGGER.AUTOMATIC)
    .flatMap((round) => round.runs));
}

function priorAttemptCounts(runs, inSubject, {priorDeltaRunIds = new Set()} = {}) {
  return priorSemanticAttemptCounts(runs, inSubject, {priorDeltaRunIds, settledResultsOf});
}

function priorAutomaticReruns(counts, key) {
  return priorSemanticAutomaticReruns(counts, key);
}

function semCountsOf(byId) {
  const out = new Map();
  for (const {identity, count} of byId.values()) {
    const key = semanticInvocationIdentity(identity).invocationId;
    out.set(key, (out.get(key) ?? 0) + count);
  }
  return out;
}

function deltaBudgetProblems({priorRuns, deltaRuns, parsed, isAllowedPrior, inSubject,
  priorDeltaRunIds, sha = null}) {
  const problems = [];
  const counts = priorAttemptCounts(priorRuns, isAllowedPrior, {priorDeltaRunIds});
  const deltaSpentUnchanged = automaticRerunsByInvocation({
    runs: deltaRuns, inSubject, settledResultsOf, sha,
    automatic: deltaAutomaticRunIds(parsed.rounds, {countFirstRound: true}),
  });
  const deltaSpentChanged = automaticRerunsByInvocation({
    runs: deltaRuns, inSubject, settledResultsOf, sha,
    automatic: deltaAutomaticRunIds(parsed.rounds, {countFirstRound: false}),
  });
  const checkedKeys = new Set();
  for (const [id, {identity, count: deltaAuto}] of deltaSpentUnchanged) {
    const semKey = semanticInvocationIdentity(identity).invocationId;
    const {file} = identity;
    if (!parsed.executedFiles.has(file)) continue;
    checkedKeys.add(semKey);
    const effective = parsed.invalidatedFiles.has(file) ?
      (deltaSpentChanged.get(id)?.count ?? 0) :
      (deltaAuto > 0 ? priorAutomaticReruns(counts, semKey) + deltaAuto :
        (counts.inRunRetries.get(semKey) ?? 0));
    if (effective > AUTOMATIC_RERUNS_PER_FILE) {
      problems.push(
        refusal(CONTINUATION_DETAIL.AUTOMATIC_BUDGET + formatInvocationLabel(identity)),
      );
    }
  }
  for (const [semKey, priorInRun] of counts.inRunRetries) {
    const identity = counts.identities.get(semKey);
    const isExecuted = parsed.executedKeys !== null ?
      parsed.executedKeys.has(semKey) : parsed.executedFiles.has(identity?.file);
    if (isExecuted && !checkedKeys.has(semKey) && priorInRun > AUTOMATIC_RERUNS_PER_FILE) {
      problems.push(
        refusal(CONTINUATION_DETAIL.AUTOMATIC_BUDGET + formatInvocationLabel(identity)),
      );
    }
  }
  return problems;
}

const allowedDeltaCommits = (delta) => consistentDeltaCommits(delta) ?? new Map();

function deltaSpentBudget(report, failed, inSubject, {sha = null, failedInvocations = null} = {}) {
  const delta = report?.deltaContinuation;
  if (!delta || typeof delta !== 'object') return [];
  const invalidated = new Set(listOf(delta.invalidatedFiles));
  const rounds = listOf(delta.rounds);
  const deltaIds = new Set(rounds.flatMap((round) => listOf(round?.runs)));
  const runs = listOf(report.runs);
  const priorRuns = runs.filter((run) => !deltaIds.has(run?.runId));
  const deltaRuns = runs.filter((run) => deltaIds.has(run?.runId));
  const allowedCommits = allowedDeltaCommits(delta);
  const counts = priorAttemptCounts(priorRuns, (run) => isCleanPriorCheckout(run, allowedCommits),
    {priorDeltaRunIds: priorDeltaCommandRunIds(report.commands, deltaIds)});
  const deltaSpentUnchanged = automaticRerunsByInvocation({
    runs: deltaRuns, inSubject, settledResultsOf, sha,
    automatic: deltaAutomaticRunIds(rounds, {countFirstRound: true}),
  });
  const deltaSpentChanged = automaticRerunsByInvocation({
    runs: deltaRuns, inSubject, settledResultsOf, sha,
    automatic: deltaAutomaticRunIds(rounds, {countFirstRound: false}),
  });
  const followUpIds = new Set(rounds.slice(1).flatMap((round) => listOf(round?.runs)));
  const failedInFollowUp = new Set(deltaRuns
    .filter((run) => followUpIds.has(run?.runId) && inSubject(run))
    .flatMap((run) => settledResultsOf(run)
      .map((result) => resultSemanticIdentity(result, run).invocationId)));
  const unchangedBySem = semCountsOf(deltaSpentUnchanged);
  const changedBySem = semCountsOf(deltaSpentChanged);
  const targets = Array.isArray(failedInvocations) && failedInvocations.length > 0 ?
    failedInvocations.map(semanticInvocationIdentity) :
    failed.map(defaultSemanticInvocation);
  return [...new Set(targets
    .filter((id) => {
      const key = id.invocationId;
      const spent = invalidated.has(id.file) ?
        (changedBySem.get(key) ?? 0) :
        priorAutomaticReruns(counts, key) + (unchangedBySem.get(key) ?? 0);
      return failedInFollowUp.has(key) || spent >= AUTOMATIC_RERUNS_PER_FILE;
    })
    .map((id) => id.file))].sort();
}

function isInvocationClearedForPriorRun({
  key, identity, run, index, parsed, reusedByKey, settledDeltaKeys, priorDeltaRunIds,
}) {
  if (parsed.invalidatedFiles.has(identity.file) && parsed.executedFiles.has(identity.file)) {
    return true;
  }
  const executedMatch = parsed.executedKeys !== null ?
    parsed.executedKeys.has(key) : parsed.executedFiles.has(identity.file);
  if (settledDeltaKeys.has(key) && executedMatch) return true;
  const reused = reusedByKey.get(key);
  if (!reused) return false;
  if (matchesPriorCheckout(run, reused.entry.fromSha, reused.entry.fromTree)) {
    return reused.runIndex > index;
  }
  return canCrossCommitClear({
    parsed, reusedEntry: reused.entry, reusedIndex: reused.runIndex,
    failingSha: run?.checkout?.head, failingIndex: index, priorDeltaRunIds,
  });
}

function isClearedPriorRun({
  run, index, parsed, reusedByKey, settledDeltaKeys, priorDeltaRunIds,
}) {
  const red = redSemanticInvocationsOfRun(run, settledResultsOf);
  if (!runFailed(run) || (run?.complete === true && red.size === 0)) return false;
  return [...red.entries()].every(([key, identity]) => isInvocationClearedForPriorRun({
    key, identity, run, index, parsed, reusedByKey, settledDeltaKeys, priorDeltaRunIds,
  }));
}

function settledKeysIn(runs, predicate) {
  const keys = new Set();
  for (const run of runs) {
    if (!predicate(run)) continue;
    for (const result of settledResultsOf(run)) {
      keys.add(resultSemanticIdentity(result, run).invocationId);
    }
  }
  return keys;
}

function deltaForgivenRunIds({
  priorRuns, deltaRuns, parsed, reusedByKey, inSubject, isAllowedPrior, priorDeltaRunIds,
}) {
  const deciding = new Set(listOf(parsed.rounds.at(-1)?.runs));
  const settledDeltaKeys = settledKeysIn(deltaRuns, inSubject);
  const decidingDeltaKeys = settledKeysIn(
    deltaRuns, (run) => inSubject(run) && deciding.has(run?.runId),
  );
  const forgiven = new Set();
  for (let index = 0; index < priorRuns.length; index += 1) {
    const run = priorRuns[index];
    if (isAllowedPrior(run) && isClearedPriorRun({
      run, index, parsed, reusedByKey, settledDeltaKeys, priorDeltaRunIds,
    })) forgiven.add(run.runId);
  }
  for (const run of deltaRuns) {
    if (!inSubject(run) || deciding.has(run?.runId) || !runFailed(run)) continue;
    const red = redSemanticInvocationsOfRun(run, settledResultsOf);
    if (run?.complete === true && red.size === 0) continue;
    if ([...red.keys()].every((key) => decidingDeltaKeys.has(key) &&
        (parsed.executedKeys === null || parsed.executedKeys.has(key)))) {
      forgiven.add(run.runId);
    }
  }
  return forgiven;
}

function deltaContinuationOf(report, {sha, inSubject, allowDelta}) {
  if (allowDelta !== true) {
    return {...NO_CONTINUATION, problems: [{code: DELTA_NOT_RECEIPTABLE_CODE,
      detail: CONTINUATION_DETAIL.DELTA_NOT_RECEIPTABLE}]};
  }
  const parsed = parseDeltaDeclaration(report.deltaContinuation, sha);
  if (parsed === null) {
    return {...NO_CONTINUATION, problems: [refusal(CONTINUATION_DETAIL.DELTA_MALFORMED)]};
  }
  const isAllowedPrior = (run) => isCleanPriorCheckout(run, parsed.commits);
  const priorRuns = listOf(report.runs).filter((run) => !parsed.runIds.has(run?.runId));
  const deltaRuns = listOf(report.runs).filter((run) => parsed.runIds.has(run?.runId));
  const priorDeltaRunIds = priorDeltaCommandRunIds(report.commands, parsed.runIds);
  const verifiedReuse = verifyDeltaReusedFiles(parsed, priorRuns, parsed.commits, priorDeltaRunIds);
  const observedByFile = mergeObservedSemanticMaps(
    observedSemanticKeysByFile(
      priorRuns, isAllowedPrior, settledResultsOf, {excludeFiles: parsed.invalidatedFiles},
    ),
    observedSemanticKeysByFile(deltaRuns, inSubject, settledResultsOf),
  );
  const problems = [
    ...deltaCoverageSemanticProblems({
      parsed, planned: report.planned, plannedInvocations: report.plannedInvocations,
      observedByFile, refusal, detail: CONTINUATION_DETAIL,
    }),
    ...verifiedReuse.problems,
    ...deltaRuns.filter((run) => !inSubject(run))
      .map((run) => refusal(CONTINUATION_DETAIL.DELTA_EXEC_CHECKOUT + String(run?.runId))),
    ...deltaRunSemanticProblems({
      deltaRuns, parsed, inSubject, settledResultsOf, cutShortMarker: CUT_SHORT,
      refusal, detail: CONTINUATION_DETAIL,
    }),
    ...deltaBudgetProblems({
      priorRuns, deltaRuns, parsed, isAllowedPrior, inSubject, priorDeltaRunIds, sha,
    }),
  ];
  if (problems.length > 0) return {...NO_CONTINUATION, problems, runIds: parsed.runIds};
  const forgivenRuns = deltaForgivenRunIds({
    priorRuns, deltaRuns, parsed, reusedByKey: verifiedReuse.reusedByKey,
    inSubject, isAllowedPrior, priorDeltaRunIds,
  });
  return {
    problems, active: true, delta: true, runIds: parsed.runIds, forgivenRuns,
    forgivenCommands: settledCommandSet(report.commands,
      {runs: report.runs, forgivenRuns, inSubject: (run) => inSubject(run) || isAllowedPrior(run)}),
    allowedPriorRuns: new Set(priorRuns.filter(isAllowedPrior).map((run) => run.runId)),
    reusedByKey: verifiedReuse.reusedByKey, invalidatedFiles: parsed.invalidatedFiles,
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
  if (report.continuation === undefined) return NO_CONTINUATION;
  const declared = declaredContinuation(report.continuation);
  if (declared === null) {
    return {...NO_CONTINUATION, problems: [refusal(CONTINUATION_DETAIL.MALFORMED)]};
  }
  const prior = report.runs.filter((run) => !declared.runIds.has(run?.runId));
  const later = report.runs.filter((run) => declared.runIds.has(run?.runId));
  const problems = [
    ...setProblems(outstandingOf({planned: report.planned, runs: prior, inSubject, sha}).files,
      declared.files),
    ...runProblems(later, declared.files, inSubject),
    ...budgetProblems(report.runs, report.continuation, inSubject, sha),
  ];
  if (problems.length > 0) return {...NO_CONTINUATION, problems, runIds: declared.runIds};
  const forgivenRuns = forgivenRunIds(report.runs, declared.rounds, declared.files, inSubject);
  return {
    ...NO_CONTINUATION, problems, active: true, runIds: declared.runIds, forgivenRuns,
    forgivenCommands: settledCommandSet(report.commands,
      {runs: report.runs, forgivenRuns, inSubject}),
  };
}

// Upsert a settled per-file section in place by file name so an in-run retry's
// 2-attempt file section replaces its 1-attempt section without duplicating
// results or ever allowing a smaller attempt count to erase prior attempts.
function upsertSettledResult(settled, next) {
  const list = Array.isArray(settled) ? settled : [];
  if (!next || typeof next.file !== 'string') return [...list, next];
  const nextId = next.invocation?.invocationId ?? null;
  const index = list.findIndex((entry) => {
    const entryId = entry?.invocation?.invocationId ?? null;
    if (nextId !== null && entryId !== null) return entryId === nextId;
    return entry?.file === next.file;
  });
  if (index < 0) return [...list, next];
  const prevAttempts = Array.isArray(list[index]?.attempts) ? list[index].attempts.length : 1;
  const nextAttempts = Array.isArray(next.attempts) ? next.attempts.length : 1;
  if (nextAttempts < prevAttempts) return list;
  return [...list.slice(0, index), next, ...list.slice(index + 1)];
}

function deltaContinuationPlan(report, {sha, inSubject, allowDelta, root, outstanding}) {
  const refuse = (reason) => ({outcome: CONTINUATION_OUTCOME.REFUSED, reason});
  if (allowDelta !== true) return refuse(CONTINUATION_REFUSAL.DELTA_RECEIPT_REQUIRED);
  const allowedCommits = allowedDeltaCommits(report.deltaContinuation);
  const inAnyValid = (run) => inSubject(run) || isCleanPriorCheckout(run, allowedCommits);
  const owed = commandObligations(report, {inSubject: inAnyValid});
  if (owed.untyped.length > 0) return refuse(CONTINUATION_REFUSAL.UNTYPED_OUTCOME);
  if (owed.obligations.length > 0) return refuse(CONTINUATION_REFUSAL.OBLIGATION_OUTSTANDING);
  const files = outstanding(report, {sha});
  if (files.files.length === 0) return refuse(CONTINUATION_REFUSAL.COMPLETE);
  const spent = deltaSpentBudget(report, files.failed, inSubject,
    {sha, failedInvocations: files.failedInvocations});
  const blocked = nonRetryableFailedFiles(report.runs, files.failed, {root, runFilter: inAnyValid});
  return {
    outcome: files.failed.length > AUTOMATIC_RERUN_MAX_FILES || spent.length > 0 ||
        blocked.length > 0 ?
      CONTINUATION_OUTCOME.INVESTIGATE : CONTINUATION_OUTCOME.CONTINUE,
    delta: true, ...files, spent, blocked,
  };
}

export {
  AUTOMATIC_RERUN_MAX_FILES, AUTOMATIC_RERUNS_PER_FILE, CLEARED_BY_CONTINUATION,
  CONTINUATION_COMMAND_LABEL, CONTINUATION_OUTCOME, CONTINUATION_REFUSAL, CONTINUATION_REFUSED_CODE,
  CONTINUATION_SIDE, CONTINUATION_TRIGGER, DELTA_CONTINUATION_COMMAND_LABEL,
  DELTA_NOT_RECEIPTABLE_CODE, NO_CONTINUATION, RETRY_FAILED_ONCE_ENABLED, RETRY_FAILED_ONCE_ENV,
  TEST_EXECUTION_OBLIGATION, allowedDeltaCommits, automaticReruns, automaticRunIds,
  commandObligations, continuationOf, deltaAutomaticRunIds, deltaContinuationPlan,
  deltaSpentBudget, isCleanPriorCheckout, outstandingOf, priorAttemptCounts,
  priorAutomaticReruns, settledResultsOf, spentBudget, upsertSettledResult,
};
