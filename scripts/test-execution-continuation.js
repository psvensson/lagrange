/**
 * The continuation of an execution report (execution-obligation-continuation):
 * the obligations a report leaves outstanding (failed, interrupted,
 * unexecuted) are re-run alone, on the same candidate and environment, and the
 * report names those runs. A non-receipt-minting proof unit may also carry a
 * corrected-candidate delta continuation (`deltaContinuation`) that preserves
 * exact per-file commit/tree/dependency provenance for unaffected passing files
 * while executing every affected or outstanding file fresh on the new candidate.
 *
 * Admission is the execution-report authority's (scripts/test-execution-report.js);
 * this leaf holds the closed vocabulary and the set arithmetic, takes the
 * authority's own computations as arguments and imports nothing, so the
 * authority stays one owner with one merge.
 */

// The most outstanding files re-run AUTOMATICALLY, the runner's own standalone
// retry included. A count of failures is a diagnostic signal, not a proof of
// dependency: beyond it nothing re-runs by itself, and no other file's result
// is invalidated or discarded.
const AUTOMATIC_RERUN_MAX_FILES = 5;
// Release-certificate policy (2026-08-23): a lane enabling retry runs each
// failed file once more standalone (scripts/run-test-files.js). It spends the
// file's automatic re-run budget below.
const RETRY_FAILED_ONCE_ENV = 'LAGRANGE_RETRY_FAILED_ONCE';
const RETRY_FAILED_ONCE_ENABLED = '1';
// How many automatic re-runs one file has IN TOTAL, read from the attempts the
// evidence records, never from an environment.
const AUTOMATIC_RERUNS_PER_FILE = 1;
// What a command executed. A test execution's failure is settled ONLY by the
// per-file verdicts of its runs. Any non-test obligation (checkout preparation,
// injection links, checkout integrity, static check) is NEVER settled by a
// continuation: its failure refuses continuation and runs the unit whole.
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

function refusal(detail) {
  return {code: CONTINUATION_REFUSED_CODE, detail};
}

function isNames(value) {
  return Array.isArray(value) && value.every((name) => typeof name === 'string' && name !== '');
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * The per-file results a run settled: its end section's when it ended, else
 * the file sections it appended before it was cut short.
 * @param {Object} run
 * @return {Object[]}
 */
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

function latestSettled(runs, inSubject, automatic) {
  const latest = new Map();
  for (const run of runs.filter(inSubject)) {
    if (run?.complete !== true) listOf(run?.planned).forEach((file) => latest.set(file, CUT_SHORT));
    for (const result of settledResultsOf(run)) {
      latest.set(result?.file, creditedResult(result, automatic.has(run?.runId)));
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
  return result.ok !== true || !(Number(result.assertions) > 0) ? OUTSTANDING.FAILED : null;
}

/**
 * What the runs leave outstanding of the planned files: the latest settled
 * result of each file decides.
 * @param {{planned: string[], runs: Object[], inSubject: Function, automatic?: Set<string>}} input
 * @return {{failed: string[], interrupted: string[], unexecuted: string[], files: string[]}}
 */
function outstandingOf({planned, runs, inSubject, automatic = new Set()}) {
  const latest = latestSettled(runs, inSubject, automatic);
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
      round.runs.length === 0) {
    return false;
  }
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

/**
 * The runs of a report's automatic continuation rounds; none when it declares
 * no well-formed continuation.
 * @param {*} declared
 * @return {Set<string>}
 */
function automaticRunIds(declared) {
  return new Set(isDeclaration(declared) ? declared.rounds
    .filter((round) => round.trigger === CONTINUATION_TRIGGER.AUTOMATIC)
    .flatMap((round) => round.runs) : []);
}

/**
 * How many automatic re-runs each file has had, from the attempts the runs in
 * the subject recorded: every attempt after a run's first (the runner's in-run
 * retry) and every attempt of an automatic round.
 * @param {Object[]} runs
 * @param {{inSubject: Function, automatic: Set<string>}} subject
 * @return {Map<string, number>}
 */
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

/**
 * The failed files no automatic round may re-run: those that spent their
 * automatic re-run budget, and those that failed again in any continuation
 * round.
 * @param {Object} report
 * @param {string[]} failed
 * @param {Function} inSubject
 * @return {string[]}
 */
function spentBudget(report, failed, inSubject) {
  const runs = listOf(report.runs);
  const spent = automaticReruns(runs, {inSubject, automatic: automaticRunIds(report.continuation)});
  const rounds = new Set(isDeclaration(report.continuation) ?
    report.continuation.rounds.flatMap((round) => round.runs) : []);
  const again = new Set(runs.filter((run) => rounds.has(run?.runId) && inSubject(run))
    .flatMap((run) => settledResultsOf(run).map((result) => result?.file)));
  return failed.filter((file) => again.has(file) ||
    (spent.get(file) ?? 0) >= AUTOMATIC_RERUNS_PER_FILE);
}

function budgetProblems(runs, declared, inSubject) {
  const spent = automaticReruns(runs, {inSubject, automatic: automaticRunIds(declared)});
  return [...declared.files].filter((file) => (spent.get(file) ?? 0) > AUTOMATIC_RERUNS_PER_FILE)
    .map((file) => refusal(CONTINUATION_DETAIL.AUTOMATIC_BUDGET + file));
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

function runFailed(run) {
  return run?.complete !== true || run.exitStatus !== 0;
}

function explainedFailure(run) {
  return run?.complete !== true || redFilesOf(run).length > 0;
}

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

/**
 * What the failed commands of a report still owe. A test execution whose runs
 * account for its status owes its files (outstandingOf); one they cannot
 * account for, and a command naming no obligation, are untyped. Any non-test
 * obligation (checkout integrity, injection links, checkout preparation, static
 * checks) is NEVER settled by a continuation and always refuses continuation.
 * @param {Object} report
 * @param {{inSubject: Function}} subject
 * @return {{untyped: string[], obligations: string[]}}
 */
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
    HEX_DIGEST.test(String(entry.dependencyDigest));
}

function isPriorCommit(entry, sha) {
  return entry !== null && typeof entry === 'object' &&
    FULL_SHA.test(String(entry.sha)) && entry.sha !== sha &&
    FULL_SHA.test(String(entry.tree));
}

function isDeltaDeclaration(delta, sha) {
  if (delta === null || typeof delta !== 'object') return false;
  if (!FULL_SHA.test(String(delta.fromSha)) || delta.fromSha === sha) return false;
  if (!FULL_SHA.test(String(delta.fromTree)) || !HEX_DIGEST.test(String(delta.of))) return false;
  if (!Array.isArray(delta.priorCommits) || delta.priorCommits.length === 0 ||
      !delta.priorCommits.every((entry) => isPriorCommit(entry, sha))) {
    return false;
  }
  if (!Array.isArray(delta.changedPaths) ||
      !delta.changedPaths.every((entry) => typeof entry === 'string')) {
    return false;
  }
  if (!Array.isArray(delta.invalidatedFiles) ||
      !delta.invalidatedFiles.every((entry) => typeof entry === 'string' && entry !== '')) {
    return false;
  }
  if (!Array.isArray(delta.reusedFiles) || delta.reusedFiles.length === 0 ||
      !delta.reusedFiles.every(isReusedEntry)) {
    return false;
  }
  if (!isNames(delta.executedFiles) || delta.executedFiles.length === 0) return false;
  return Array.isArray(delta.rounds) && delta.rounds.length > 0 && delta.rounds.every(isRound);
}

function addCommitMapping(commits, sha, tree) {
  if (!FULL_SHA.test(String(sha)) || !FULL_SHA.test(String(tree))) return true;
  if (commits.has(sha) && commits.get(sha) !== tree) return false;
  commits.set(sha, tree);
  return true;
}

function consistentDeltaCommits(delta) {
  const commits = new Map();
  if (!addCommitMapping(commits, delta?.fromSha, delta?.fromTree)) return null;
  for (const entry of listOf(delta?.priorCommits)) {
    if (!addCommitMapping(commits, entry?.sha, entry?.tree)) return null;
  }
  for (const entry of listOf(delta?.reusedFiles)) {
    if (!addCommitMapping(commits, entry?.fromSha, entry?.fromTree)) return null;
  }
  return commits;
}

function parseDeltaDeclaration(delta, sha) {
  if (!isDeltaDeclaration(delta, sha)) return null;
  const commits = consistentDeltaCommits(delta);
  if (commits === null) return null;
  const reusedMap = new Map();
  for (const entry of delta.reusedFiles) {
    if (reusedMap.has(entry.file)) return null;
    reusedMap.set(entry.file, entry);
  }
  const executedFiles = new Set(delta.executedFiles);
  if (executedFiles.size !== delta.executedFiles.length) return null;
  const ids = delta.rounds.flatMap((round) => round.runs);
  const runIds = new Set(ids);
  if (runIds.size !== ids.length || runIds.size === 0) return null;
  return {
    fromSha: delta.fromSha,
    fromTree: delta.fromTree,
    commits,
    reusedMap,
    executedFiles,
    invalidatedFiles: new Set(delta.invalidatedFiles),
    rounds: delta.rounds,
    runIds,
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
    if (!covered.has(file)) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_PLAN_MISMATCH + file));
    }
  }
  for (const file of covered) {
    if (!plannedSet.has(file)) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_PLAN_MISMATCH + file));
    }
  }
  return problems;
}

function isCleanPriorCheckout(run, allowedCommits) {
  const head = run?.checkout?.head;
  const tree = run?.checkout?.tree;
  return run?.checkout?.clean === true && typeof head === 'string' &&
    allowedCommits.has(head) && allowedCommits.get(head) === tree;
}

function priorResultsBefore(priorRuns, entry, targetIndex, file) {
  const earlier = [];
  for (let index = 0; index < targetIndex; index += 1) {
    const run = priorRuns[index];
    if (run?.checkout?.head !== entry.fromSha || run?.checkout?.tree !== entry.fromTree ||
        run?.checkout?.clean !== true) {
      continue;
    }
    for (const result of settledResultsOf(run)) {
      if (result?.file === file) earlier.push(result);
    }
  }
  return earlier;
}

function verifyDeltaReusedFiles(parsed, priorRuns, allowedCommits) {
  const problems = [];
  const reusedByFile = new Map();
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
  const latestByCommit = new Map();
  for (const commit of allowedCommits.keys()) {
    latestByCommit.set(commit, latestResults(priorRuns, (run) =>
      run?.checkout?.head === commit && run?.checkout?.clean === true));
  }
  for (const [file, entry] of parsed.reusedMap) {
    const run = priorById.get(entry.runId);
    const runIndex = priorIndexById.get(entry.runId);
    const inRun = run && run.checkout?.head === entry.fromSha &&
      run.checkout?.tree === entry.fromTree && run.checkout?.clean === true ?
      settledResultsOf(run).find((result) => result?.file === file) : null;
    const latest = latestByCommit.get(entry.fromSha)?.get(file);
    const valid = inRun?.ok === true && Number(inRun.assertions) > 0 &&
      latest?.ok === true && Number(latest.assertions) > 0;
    if (!valid) {
      problems.push(refusal(CONTINUATION_DETAIL.DELTA_REUSE_UNPROVEN + file));
    } else {
      const earlier = priorResultsBefore(priorRuns, entry, runIndex, file);
      reusedByFile.set(file, {entry, earlier, result: inRun, runIndex});
    }
  }
  return {problems, reusedByFile};
}

function deltaAutomaticRunIds(rounds, {countFirstRound}) {
  const slice = countFirstRound ? rounds : rounds.slice(1);
  return new Set(slice
    .filter((round) => round.trigger === CONTINUATION_TRIGGER.AUTOMATIC)
    .flatMap((round) => round.runs));
}

function priorAttemptCounts(runs, inSubject) {
  const totalAttempts = new Map();
  const inRunRetries = new Map();
  for (const run of runs.filter(inSubject)) {
    for (const result of settledResultsOf(run)) {
      const count = Math.max(listOf(result?.attempts).length, 1);
      totalAttempts.set(result?.file, (totalAttempts.get(result?.file) ?? 0) + count);
      inRunRetries.set(result?.file, (inRunRetries.get(result?.file) ?? 0) + (count - 1));
    }
  }
  return {totalAttempts, inRunRetries};
}

function deltaBudgetProblems({priorRuns, deltaRuns, parsed, isAllowedPrior, inSubject}) {
  const problems = [];
  const {totalAttempts, inRunRetries} = priorAttemptCounts(priorRuns, isAllowedPrior);
  const allDeltaAuto = deltaAutomaticRunIds(parsed.rounds, {countFirstRound: true});
  const followUpAuto = deltaAutomaticRunIds(parsed.rounds, {countFirstRound: false});
  const deltaSpentUnchanged = automaticReruns(deltaRuns, {inSubject, automatic: allDeltaAuto});
  const deltaSpentChanged = automaticReruns(deltaRuns, {inSubject, automatic: followUpAuto});
  for (const file of parsed.executedFiles) {
    if (parsed.invalidatedFiles.has(file)) {
      if ((deltaSpentChanged.get(file) ?? 0) > AUTOMATIC_RERUNS_PER_FILE) {
        problems.push(refusal(CONTINUATION_DETAIL.AUTOMATIC_BUDGET + file));
      }
      continue;
    }
    const priorAuto = Math.max(0, (totalAttempts.get(file) ?? 0) - 1);
    const priorInRun = inRunRetries.get(file) ?? 0;
    const deltaAuto = deltaSpentUnchanged.get(file) ?? 0;
    const effective = deltaAuto > 0 ? priorAuto + deltaAuto : priorInRun;
    if (effective > AUTOMATIC_RERUNS_PER_FILE) {
      problems.push(refusal(CONTINUATION_DETAIL.AUTOMATIC_BUDGET + file));
    }
  }
  return problems;
}

/**
 * The failed files of a retained delta report that cannot run automatically on
 * a subsequent invocation of the same candidate.
 * @param {Object} report
 * @param {string[]} failed
 * @param {Function} inSubject
 * @return {string[]}
 */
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
  const isAllowedPrior = (run) => isCleanPriorCheckout(run, allowedCommits);
  const {totalAttempts} = priorAttemptCounts(priorRuns, isAllowedPrior);
  const allDeltaAuto = deltaAutomaticRunIds(rounds, {countFirstRound: true});
  const followUpAuto = deltaAutomaticRunIds(rounds, {countFirstRound: false});
  const deltaSpentUnchanged = automaticReruns(deltaRuns, {inSubject, automatic: allDeltaAuto});
  const deltaSpentChanged = automaticReruns(deltaRuns, {inSubject, automatic: followUpAuto});
  const followUpIds = new Set(rounds.slice(1).flatMap((round) => listOf(round?.runs)));
  const failedInFollowUp = new Set(deltaRuns
    .filter((run) => followUpIds.has(run?.runId) && inSubject(run))
    .flatMap((run) => settledResultsOf(run).map((result) => result?.file)));
  return failed.filter((file) => {
    if (failedInFollowUp.has(file)) return true;
    if (invalidated.has(file)) {
      return (deltaSpentChanged.get(file) ?? 0) >= AUTOMATIC_RERUNS_PER_FILE;
    }
    const priorAuto = Math.max(0, (totalAttempts.get(file) ?? 0) - 1);
    return priorAuto + (deltaSpentUnchanged.get(file) ?? 0) >= AUTOMATIC_RERUNS_PER_FILE;
  });
}

function allowedDeltaCommits(delta) {
  return consistentDeltaCommits(delta) ?? new Map();
}

function deltaForgivenRunIds({
  priorRuns, deltaRuns, parsed, reusedByFile, inSubject, isAllowedPrior,
}) {
  const deciding = new Set(listOf(parsed.rounds.at(-1)?.runs));
  const forgiven = new Set();
  for (let index = 0; index < priorRuns.length; index += 1) {
    const run = priorRuns[index];
    if (!isAllowedPrior(run) || !runFailed(run) || !explainedFailure(run)) continue;
    const cleared = redFilesOf(run).every((file) => parsed.executedFiles.has(file) ||
      (reusedByFile.has(file) && reusedByFile.get(file).runIndex > index));
    if (cleared) forgiven.add(run.runId);
  }
  for (const run of deltaRuns) {
    if (!inSubject(run) || deciding.has(run?.runId)) continue;
    if (runFailed(run) && explainedFailure(run) &&
        redFilesOf(run).every((file) => parsed.executedFiles.has(file))) {
      forgiven.add(run.runId);
    }
  }
  return forgiven;
}

function deltaContinuationOf(report, {sha, inSubject, allowDelta}) {
  if (allowDelta !== true) {
    return {
      ...NO_CONTINUATION,
      problems: [{
        code: DELTA_NOT_RECEIPTABLE_CODE,
        detail: CONTINUATION_DETAIL.DELTA_NOT_RECEIPTABLE,
      }],
    };
  }
  const parsed = parseDeltaDeclaration(report.deltaContinuation, sha);
  if (parsed === null) {
    return {...NO_CONTINUATION, problems: [refusal(CONTINUATION_DETAIL.DELTA_MALFORMED)]};
  }
  const allowedCommits = parsed.commits;
  const isAllowedPrior = (run) => isCleanPriorCheckout(run, allowedCommits);
  const priorRuns = listOf(report.runs).filter((run) => !parsed.runIds.has(run?.runId));
  const deltaRuns = listOf(report.runs).filter((run) => parsed.runIds.has(run?.runId));
  const verifiedReuse = verifyDeltaReusedFiles(parsed, priorRuns, allowedCommits);
  const deltaCheckoutProblems = deltaRuns.filter((run) => !inSubject(run))
    .map((run) => refusal(CONTINUATION_DETAIL.DELTA_EXEC_CHECKOUT + String(run?.runId)));
  const problems = [
    ...deltaCoverageProblems(parsed, report.planned),
    ...verifiedReuse.problems,
    ...deltaCheckoutProblems,
    ...runProblems(deltaRuns, parsed.executedFiles, inSubject),
    ...deltaBudgetProblems({priorRuns, deltaRuns, parsed, isAllowedPrior, inSubject}),
  ];
  if (problems.length > 0) {
    return {...NO_CONTINUATION, problems, runIds: parsed.runIds};
  }
  const inAnyValidCheckout = (run) => inSubject(run) || isAllowedPrior(run);
  const forgivenRuns = deltaForgivenRunIds({
    priorRuns, deltaRuns, parsed, reusedByFile: verifiedReuse.reusedByFile,
    inSubject, isAllowedPrior,
  });
  const allowedPriorRuns = new Set(priorRuns.filter(isAllowedPrior).map((run) => run.runId));
  return {
    problems,
    active: true,
    delta: true,
    runIds: parsed.runIds,
    forgivenRuns,
    forgivenCommands: settledCommandSet(report.commands,
      {runs: report.runs, forgivenRuns, inSubject: inAnyValidCheckout}),
    allowedPriorRuns,
    reusedByFile: verifiedReuse.reusedByFile,
    invalidatedFiles: parsed.invalidatedFiles,
  };
}

/**
 * What the report's declared continuation (or delta continuation, when
 * `allowDelta` is true) admits.
 * @param {Object} report
 * @param {{inSubject: Function, sha?: string, allowDelta?: boolean}} authority
 * @return {{problems: Object[], active: boolean, delta: boolean, runIds: Set<string>,
 *   forgivenRuns: Set<string>, forgivenCommands: Set<Object>, allowedPriorRuns: Set<string>,
 *   reusedByFile: Map<string, Object>, invalidatedFiles: Set<string>}}
 */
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
    ...setProblems(outstandingOf({planned: report.planned, runs: prior, inSubject}).files,
      declared.files),
    ...runProblems(later, declared.files, inSubject),
    ...budgetProblems(report.runs, report.continuation, inSubject),
  ];
  if (problems.length > 0) return {...NO_CONTINUATION, problems, runIds: declared.runIds};
  const forgivenRuns = forgivenRunIds(report.runs, declared.rounds, declared.files, inSubject);
  return {
    ...NO_CONTINUATION,
    problems,
    active: true,
    runIds: declared.runIds,
    forgivenRuns,
    forgivenCommands: settledCommandSet(report.commands, {runs: report.runs, forgivenRuns,
      inSubject}),
  };
}

// Upsert a settled per-file section in place by file name so an in-run retry's
// 2-attempt file section replaces its 1-attempt section without duplicating
// results or ever allowing a smaller attempt count to erase prior attempts.
function upsertSettledResult(settled, next) {
  const list = Array.isArray(settled) ? settled : [];
  if (!next || typeof next.file !== 'string') return [...list, next];
  const index = list.findIndex((entry) => entry?.file === next.file);
  if (index < 0) return [...list, next];
  const prevAttempts = Array.isArray(list[index]?.attempts) ? list[index].attempts.length : 1;
  const nextAttempts = Array.isArray(next.attempts) ? next.attempts.length : 1;
  if (nextAttempts < prevAttempts) return list;
  return [...list.slice(0, index), next, ...list.slice(index + 1)];
}

function deltaMergedEntries(runs, continuation, inSubject, merge) {
  const byFile = new Map();
  for (const [file, {earlier, result}] of continuation.reusedByFile) {
    byFile.set(file, earlier.length > 0 ? merge(file, earlier, [result]) : merge(file, [result]));
  }
  const executed = new Map();
  for (const run of runs) {
    const isDeltaRun = continuation.runIds.has(run?.runId) && inSubject(run);
    const isPriorRun = continuation.allowedPriorRuns.has(run?.runId);
    if (!isDeltaRun && !isPriorRun) continue;
    const side = isDeltaRun ? CONTINUATION_SIDE.LATER : CONTINUATION_SIDE.EARLIER;
    for (const result of settledResultsOf(run)) {
      if (byFile.has(result?.file)) continue;
      const held = executed.get(result?.file) || {earlier: [], later: []};
      held[side].push(result);
      executed.set(result?.file, held);
    }
  }
  for (const [file, {earlier, later}] of executed) {
    byFile.set(file, merge(file, earlier, later, !continuation.invalidatedFiles.has(file)));
  }
  return byFile;
}

function deltaContinuationPlan(report, {sha, inSubject, allowDelta, outstanding}) {
  const refuse = (reason) => ({outcome: CONTINUATION_OUTCOME.REFUSED, reason});
  if (allowDelta !== true) return refuse(CONTINUATION_REFUSAL.DELTA_RECEIPT_REQUIRED);
  const allowedCommits = allowedDeltaCommits(report.deltaContinuation);
  const inAnyValid = (run) => inSubject(run) || isCleanPriorCheckout(run, allowedCommits);
  const owed = commandObligations(report, {inSubject: inAnyValid});
  if (owed.untyped.length > 0) return refuse(CONTINUATION_REFUSAL.UNTYPED_OUTCOME);
  if (owed.obligations.length > 0) return refuse(CONTINUATION_REFUSAL.OBLIGATION_OUTSTANDING);
  const files = outstanding(report, {sha});
  if (files.files.length === 0) return refuse(CONTINUATION_REFUSAL.COMPLETE);
  const spent = deltaSpentBudget(report, files.failed, inSubject);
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
  deltaMergedEntries, deltaSpentBudget, isCleanPriorCheckout, outstandingOf, priorAttemptCounts,
  settledResultsOf, spentBudget, upsertSettledResult,
};
