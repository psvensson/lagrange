// Stage 2 validated predecessor progress recovery helpers: round tracking,
// strict progress admission, signal-safe checkpoint capture, and combined
// continuation report construction for scripts/checks/proof-machinery.js.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  DEADLINE_EXIT_CODE,
  LIVE_PHASE_STATUS,
  PREDECESSOR_PROGRESS_CONSUME_ENABLED,
  PREDECESSOR_PROGRESS_REFUSAL,
  PREDECESSOR_RETRY_LEDGER_FILE,
  PREDECESSOR_ROUND_SECTION_KIND,
  RECOVERY_ACTION,
} from '../predecessor-progress-constants.js';
import {RETRY_LEDGER_ENV} from '../test-retry-policy.js';

export {RECOVERY_ACTION};

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFlatMap = Function.call.bind(Array.prototype.flatMap);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySlice = Function.call.bind(Array.prototype.slice);
const arraySome = Function.call.bind(Array.prototype.some);
const jsonParse = JSON.parse.bind(JSON);
const jsonStringify = JSON.stringify.bind(JSON);
const mathMin = Math.min;
const objectHasOwn = Object.hasOwn;
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringSplit = Function.call.bind(String.prototype.split);
const stringTrim = Function.call.bind(String.prototype.trim);

const UTF8 = 'utf8';
const NEWLINE = '\n';
const EMPTY_TEXT = '';
const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const ADMISSION_STOP_EXIT = 75;
const AUTOMATIC_RERUNS_PER_FILE = 1;
const LIST_SEPARATOR = ', ';
const DIGEST_ALGO = 'sha256';
const DIGEST_ENC = 'hex';
const LIVE_CHECK_NAME = 'movielens-3node';
const PREDECESSOR_ROUTE = 'predecessor';
const REPORT_LABEL = 'predecessor';
const CONTINUATION_LABEL = 'continuation';
const AUTOMATIC_TRIGGER = 'automatic';
const DEFAULT_TEST_OBLIGATION = 'test-execution';
const DEFAULT_RETRY_ENV = 'LAGRANGE_RETRY_FAILED_ONCE';
const DEFAULT_LEDGER_PARENT = 'test-output/reports';
const DEFAULT_MAX_RETRY_FILES = 5;
const NO_PERSISTED_STATE = null;
const NO_INTERRUPTED_SIGNAL = null;
const NO_CLEANUP_HANDLE = null;
const NO_ACTIVE_CAPTURE = null;
const INTERRUPT_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);
const SIGNAL_NUMBERS = Object.freeze({SIGHUP: 1, SIGINT: 2, SIGTERM: 15});
const SIGNAL_EXIT_BASE = 128;
const INTER_LANE_STOP_EXITS = new Set([
  EXIT_SUCCESS,
  ADMISSION_STOP_EXIT,
  DEADLINE_EXIT_CODE,
  SIGNAL_EXIT_BASE + SIGNAL_NUMBERS.SIGHUP,
  SIGNAL_EXIT_BASE + SIGNAL_NUMBERS.SIGINT,
  SIGNAL_EXIT_BASE + SIGNAL_NUMBERS.SIGTERM,
]);
const REPORT_PRODUCER = Object.freeze({kind: 'push-gate-predecessor', idPrefix: 'pid-'});
const BLOCK_REASON_FAILURE = 'blocking-failure';
const BLOCK_REASON_BUDGET = 'retry-budget-exceeded';
const REFUSE_NOT_ADMISSIBLE = 'prior-runs-not-admissible';
const REFUSE_PRIOR_RETRY_FRESH = 'prior-interruption-retry-requires-fresh-run';
const REFUSE_UNEXPLAINED_EXIT = 'prior-round-unexplained-exit';
const SIGNAL_ERROR_NAME = 'PredecessorSignalInterrupt';

export class PredecessorSignalInterrupt extends Error {
  constructor(signal) {
    super(`predecessor execution interrupted by ${signal}`);
    this.name = SIGNAL_ERROR_NAME;
    this.signal = signal;
  }
}

export function abortIfSignaled(result) {
  if (typeof result?.signal === 'string' && objectHasOwn(SIGNAL_NUMBERS, result.signal)) {
    throw new PredecessorSignalInterrupt(result.signal);
  }
  return result;
}

export function sha256Text(text) {
  return createHash(DIGEST_ALGO).update(text).digest(DIGEST_ENC);
}

export function readTextOrEmpty(filePath) {
  return typeof filePath === 'string' && fs.existsSync(filePath) ?
    fs.readFileSync(filePath, UTF8) : EMPTY_TEXT;
}

export function readRoundMarkers(text) {
  const markers = [];
  const lines = arrayFilter(stringSplit(text, NEWLINE), (line) => stringTrim(line).length > 0);
  for (let index = 0; index < lines.length; index += 1) {
    try {
      const parsed = jsonParse(lines[index]);
      if (parsed?.kind === PREDECESSOR_ROUND_SECTION_KIND && Array.isArray(parsed.runIds)) {
        markers.push({
          roundIndex: Number.isInteger(parsed.roundIndex) ? parsed.roundIndex : markers.length,
          runIds: [...parsed.runIds],
          exitStatus: typeof parsed.exitStatus === 'number' ? parsed.exitStatus : EXIT_FAILURE,
        });
      }
    } catch {
      // Malformed lines are validated elsewhere by predecessor progress checks.
    }
  }
  return markers;
}

function allRunsPassed(runs) {
  if (runs.length === 0) return false;
  for (let index = 0; index < runs.length; index += 1) {
    if (runs[index]?.complete !== true || runs[index]?.exitStatus !== EXIT_SUCCESS) return false;
  }
  return true;
}

function runsForRound(allRuns, round) {
  const ids = new Set(round?.runIds ?? []);
  return arrayFilter(allRuns, (run) => ids.has(run?.runId));
}

function settledOfRun(run) {
  if (run?.complete === true) return Array.isArray(run.results) ? run.results : [];
  return Array.isArray(run?.settled) ? run.settled : [];
}

function isCleanInterLaneRound(allRuns, round) {
  return allRunsPassed(runsForRound(allRuns, round)) &&
    INTER_LANE_STOP_EXITS.has(round?.exitStatus);
}

function countCleanPassedPrefix(rounds, allRuns, maxCount) {
  let count = 0;
  while (count < maxCount && isCleanInterLaneRound(allRuns, rounds[count])) {
    count += 1;
  }
  return count;
}

function isPassingAttempt(item) {
  return item?.ok === true && Number(item?.assertions) > 0;
}

function countFailedAttemptsForRecord(record) {
  const attempts = Array.isArray(record?.attempts) ? record.attempts : [];
  if (attempts.length === 0) return isPassingAttempt(record) ? 0 : 1;
  let failed = 0;
  for (let index = 0; index < attempts.length; index += 1) {
    if (!isPassingAttempt(attempts[index])) failed += 1;
  }
  return failed;
}

function countFailedAttemptsByFile(priorRuns, planned) {
  const plannedSet = new Set(planned);
  const counts = new Map();
  for (let index = 0; index < priorRuns.length; index += 1) {
    const settled = settledOfRun(priorRuns[index]);
    for (let itemIndex = 0; itemIndex < settled.length; itemIndex += 1) {
      const record = settled[itemIndex];
      if (!plannedSet.has(record?.file)) continue;
      const failed = countFailedAttemptsForRecord(record);
      if (failed > 0) counts.set(record.file, (counts.get(record.file) ?? 0) + failed);
    }
  }
  return counts;
}

function hasUnexplainedCleanExit(priorRounds, priorRuns) {
  return arraySome(priorRounds, (round) =>
    allRunsPassed(runsForRound(priorRuns, round)) &&
    !INTER_LANE_STOP_EXITS.has(round?.exitStatus));
}

function hasRemainingSettledInLaterRounds(priorRounds, priorRuns, remainingFiles) {
  const cleanPrefix = countCleanPassedPrefix(priorRounds, priorRuns, priorRounds.length);
  const laterRounds = arraySlice(priorRounds, cleanPrefix + 1);
  if (laterRounds.length === 0) return false;
  const laterRunIds = new Set(arrayFlatMap(laterRounds, (round) => round.runIds));
  const settledLater = new Set();
  for (let index = 0; index < priorRuns.length; index += 1) {
    const run = priorRuns[index];
    if (!laterRunIds.has(run?.runId)) continue;
    const settled = settledOfRun(run);
    for (let itemIndex = 0; itemIndex < settled.length; itemIndex += 1) {
      if (settled[itemIndex]?.file) settledLater.add(settled[itemIndex].file);
    }
  }
  return arraySome(remainingFiles, (file) => settledLater.has(file));
}

export function resolvePriorRounds(priorRuns, priorText) {
  const markers = readRoundMarkers(priorText);
  if (markers.length > 0) return markers;
  if (priorRuns.length === 0) return [];
  return [{
    roundIndex: 0,
    runIds: arrayMap(priorRuns, (run) => run.runId),
    exitStatus: allRunsPassed(priorRuns) ? EXIT_SUCCESS : EXIT_FAILURE,
  }];
}

export function appendSectionBlocks(targetPath, blocks) {
  let combined = EMPTY_TEXT;
  for (let index = 0; index < blocks.length; index += 1) {
    const chunk = blocks[index];
    if (!chunk) continue;
    combined += stringEndsWith(chunk, NEWLINE) ? chunk : `${chunk}${NEWLINE}`;
  }
  fs.mkdirSync(path.dirname(targetPath), {recursive: true});
  fs.writeFileSync(targetPath, combined, UTF8);
  return combined;
}

export function formatRoundMarker(roundIndex, runIds, exitStatus) {
  if (runIds.length === 0) return EMPTY_TEXT;
  return jsonStringify({
    kind: PREDECESSOR_ROUND_SECTION_KIND,
    roundIndex,
    runIds,
    exitStatus,
  });
}

export function buildProgressBindingInfo({
  predecessor, tests, checkoutRoot, sha, tree, runLiveE2e, env,
}) {
  const retained = predecessor?.retained?.required ?? [];
  const liveChecks = runLiveE2e ? [LIVE_CHECK_NAME] : [];
  return {
    retained,
    ...predecessor.progress.buildPredecessorProgressBinding({
      checkoutRoot,
      baseSha: predecessor.base,
      candidateSha: sha,
      candidateTree: tree,
      planned: tests,
      retained,
      liveChecks,
      route: PREDECESSOR_ROUTE,
      env,
    }),
  };
}

export function resolveLedgerDirectory({
  progressDirectory, loaded, predecessor, checkoutRoot, sha, bindingInfo, reportRoot,
}) {
  if (progressDirectory) return progressDirectory;
  if (loaded?.directory) return loaded.directory;
  if (bindingInfo?.bindingDigest &&
      typeof predecessor?.progress?.predecessorProgressDirectory === 'function') {
    const resolved = predecessor.progress.predecessorProgressDirectory({
      checkoutRoot, candidateSha: sha, bindingDigest: bindingInfo.bindingDigest,
    });
    if (resolved) return resolved;
  }
  return path.resolve(reportRoot, DEFAULT_LEDGER_PARENT);
}

function checkCompleteReuseAdmissibility({
  predecessor, loaded, checkout, checkoutRoot, tests, sha, tree,
}) {
  const priorText = readTextOrEmpty(loaded.sectionsPath);
  const priorRounds = resolvePriorRounds(loaded.priorRuns, priorText);
  const candidateReport = buildCombinedExecution({
    report: predecessor.report,
    checkout,
    tests,
    allRuns: loaded.priorRuns,
    rounds: priorRounds,
    priorSectionsText: priorText,
    sha,
    status: EXIT_SUCCESS,
  });
  return predecessor.report.executionReportProblems(candidateReport, {
    sha,
    tree,
    retryPolicy: predecessor.report.RETRY_POLICY.ADMIT_QUALIFIED,
    requiredFiles: tests,
    allowPlacement: true,
    root: checkoutRoot,
  }).problems;
}

function checkProgressBlocking(loaded, tests, binding, say, text) {
  const maxRetry = binding?.policy?.automaticRerunMaxFiles ?? DEFAULT_MAX_RETRY_FILES;
  const failedAttempts = countFailedAttemptsByFile(loaded.priorRuns, tests);
  const perFileExhausted = arraySome(
    loaded.failedFiles,
    (entry) => (failedAttempts.get(entry.file) ?? 0) > AUTOMATIC_RERUNS_PER_FILE,
  );
  if (loaded.nonRetryableFiles.length > 0) {
    const names = arrayMap(
      loaded.nonRetryableFiles, (entry) => `${entry.file} (${entry.failureClass})`,
    );
    say(`${text.PROGRESS_BLOCKED_FAILURE} ${arrayJoin(names, LIST_SEPARATOR)}`);
    return {action: RECOVERY_ACTION.BLOCK, reason: BLOCK_REASON_FAILURE, loaded};
  } else if ((loaded.failedFiles.length > 0 && failedAttempts.size > maxRetry) ||
      perFileExhausted) {
    say(text.PROGRESS_BLOCKED_BUDGET);
    return {action: RECOVERY_ACTION.BLOCK, reason: BLOCK_REASON_BUDGET, loaded};
  } else {
    return null;
  }
}

function assessValidatedProgress({
  predecessor, loaded, binding, checkout, checkoutRoot, tests, sha, tree, say, text,
}) {
  const blocked = checkProgressBlocking(loaded, tests, binding, say, text);
  if (blocked !== null) return blocked;
  if (loaded.remainingFiles.length === 0) {
    const problems = checkCompleteReuseAdmissibility({
      predecessor, loaded, checkout, checkoutRoot, tests, sha, tree,
    });
    if (problems.length > 0) {
      say(`${text.PROGRESS_REFUSED} ${REFUSE_NOT_ADMISSIBLE} (${problems[0].code})`);
      return {action: RECOVERY_ACTION.FRESH};
    }
    say(
      `${text.PROGRESS_REUSED_COMPLETE} ` +
      `${loaded.completedFiles.length}/${loaded.state.planned.length} test(s)`,
    );
    return {action: RECOVERY_ACTION.REUSE_COMPLETE, loaded};
  }
  const priorText = readTextOrEmpty(loaded.sectionsPath);
  const priorRounds = resolvePriorRounds(loaded.priorRuns, priorText);
  if (hasUnexplainedCleanExit(priorRounds, loaded.priorRuns)) {
    say(`${text.PROGRESS_REFUSED} ${REFUSE_UNEXPLAINED_EXIT}`);
    return {action: RECOVERY_ACTION.FRESH};
  }
  if (hasRemainingSettledInLaterRounds(priorRounds, loaded.priorRuns, loaded.remainingFiles)) {
    say(`${text.PROGRESS_REFUSED} ${REFUSE_PRIOR_RETRY_FRESH}`);
    return {action: RECOVERY_ACTION.FRESH};
  }
  say(
    `${text.PROGRESS_RESUMING} ${loaded.remainingFiles.length} remaining ` +
    `(${loaded.completedFiles.length} completed, 0 repeated)`,
  );
  return {action: RECOVERY_ACTION.RESUME, filesToRun: loaded.remainingFiles, loaded};
}

export function resolveRecoveryPlan({
  predecessor, tests, checkout, checkoutRoot, checkoutClean, sha, tree, runLiveE2e,
  nowMs, progressDirectory, env, say, text,
}) {
  const canConsume = PREDECESSOR_PROGRESS_CONSUME_ENABLED === true &&
    predecessor?.hasProgressSupport === true &&
    typeof predecessor?.progress?.buildPredecessorProgressBinding === 'function' &&
    typeof predecessor?.progress?.loadPredecessorProgress === 'function' &&
    checkoutClean === true;
  if (!canConsume) return {action: RECOVERY_ACTION.FRESH, bindingInfo: null};
  const bindingInfo = buildProgressBindingInfo({
    predecessor, tests, checkoutRoot, sha, tree, runLiveE2e, env,
  });
  const loaded = predecessor.progress.loadPredecessorProgress({
    checkoutRoot,
    expectedBinding: bindingInfo.binding,
    expectedBindingDigest: bindingInfo.bindingDigest,
    now: nowMs,
    directory: progressDirectory,
  });
  if (!loaded.ok) {
    if (loaded.reason === PREDECESSOR_PROGRESS_REFUSAL.UNRESOLVED_WORKER) {
      say(text.PROGRESS_BLOCKED_WORKER);
      return {action: RECOVERY_ACTION.BLOCK, reason: loaded.reason, bindingInfo, loaded: null};
    }
    if (loaded.reason !== PREDECESSOR_PROGRESS_REFUSAL.MISSING_STATE) {
      say(`${text.PROGRESS_REFUSED} ${loaded.reason}`);
    }
    return {action: RECOVERY_ACTION.FRESH, bindingInfo};
  }
  const assessed = assessValidatedProgress({
    predecessor, loaded, binding: bindingInfo.binding, checkout, checkoutRoot,
    tests, sha, tree, say, text,
  });
  return {...assessed, bindingInfo};
}

let activeCapture = NO_ACTIVE_CAPTURE;
let cleanupHandle = NO_CLEANUP_HANDLE;
const sharedSignalHandlers = new Map();

function uninstallSharedSignalHandlers() {
  for (const [signal, handler] of sharedSignalHandlers) {
    process.off(signal, handler);
  }
  sharedSignalHandlers.clear();
}

function onCapturedSignal(signal) {
  const state = activeCapture;
  if (state === NO_ACTIVE_CAPTURE) return;
  if (state.finished) {
    if (state.handled) return;
    if (cleanupHandle !== NO_CLEANUP_HANDLE) {
      clearImmediate(cleanupHandle);
      cleanupHandle = NO_CLEANUP_HANDLE;
    }
    activeCapture = NO_ACTIVE_CAPTURE;
    uninstallSharedSignalHandlers();
    process.kill(process.pid, signal);
    return;
  }
  if (state.signal === NO_INTERRUPTED_SIGNAL) state.signal = signal;
}

function installSharedSignalHandlers() {
  if (sharedSignalHandlers.size > 0) return;
  for (let index = 0; index < INTERRUPT_SIGNALS.length; index += 1) {
    const signal = INTERRUPT_SIGNALS[index];
    const handler = () => onCapturedSignal(signal);
    process.on(signal, handler);
    sharedSignalHandlers.set(signal, handler);
  }
}

function signalStatus(signal) {
  return SIGNAL_EXIT_BASE + (SIGNAL_NUMBERS[signal] ?? EXIT_FAILURE);
}

function settleCaptureOutcome(state, status, interrupted) {
  if (interrupted !== NO_INTERRUPTED_SIGNAL) {
    state.handled = true;
    return {status: signalStatus(interrupted), interruptedSignal: interrupted};
  }
  return {status, interruptedSignal: NO_INTERRUPTED_SIGNAL};
}

export function executeWithSignalCapture(fn) {
  if (cleanupHandle !== NO_CLEANUP_HANDLE) {
    clearImmediate(cleanupHandle);
    cleanupHandle = NO_CLEANUP_HANDLE;
  }
  installSharedSignalHandlers();
  const state = {finished: false, handled: false, signal: NO_INTERRUPTED_SIGNAL};
  activeCapture = state;
  let status = EXIT_SUCCESS;
  let caughtSignal = NO_INTERRUPTED_SIGNAL;
  try {
    status = fn();
  } catch (error) {
    if (error instanceof PredecessorSignalInterrupt) caughtSignal = error.signal;
    else throw error;
  } finally {
    state.finished = true;
    cleanupHandle = setImmediate(() => {
      cleanupHandle = NO_CLEANUP_HANDLE;
      if (activeCapture === state) {
        activeCapture = NO_ACTIVE_CAPTURE;
        uninstallSharedSignalHandlers();
      }
    });
  }
  const interrupted = caughtSignal !== NO_INTERRUPTED_SIGNAL ? caughtSignal : state.signal;
  return settleCaptureOutcome(state, status, interrupted);
}

export function buildRoundEnv({baseEnv, sectionsPath, report, isResume, ledgerDir}) {
  const env = {...baseEnv, [report.EXECUTION_SECTIONS_ENV]: sectionsPath};
  if (ledgerDir) env[RETRY_LEDGER_ENV] = path.join(ledgerDir, PREDECESSOR_RETRY_LEDGER_FILE);
  else delete env[RETRY_LEDGER_ENV];
  if (isResume) delete env[report.RETRY_FAILED_ONCE_ENV ?? DEFAULT_RETRY_ENV];
  return env;
}

function commandExitForRound({round, index, totalRounds, allRuns, hasContinuation}) {
  const isPriorRound = index < totalRounds - 1;
  if (isPriorRound && hasContinuation && isCleanInterLaneRound(allRuns, round)) {
    return EXIT_SUCCESS;
  }
  return round.exitStatus;
}

export function buildCombinedExecution({
  report, checkout, tests, allRuns, rounds, priorSectionsText, sha, status,
}) {
  const obligation = report.TEST_EXECUTION_OBLIGATION ?? DEFAULT_TEST_OBLIGATION;
  const activeRounds = arrayFilter(rounds, (round) => round.runIds.length > 0);
  const candidate = {
    sha: checkout.head, tree: checkout.tree, clean: checkout.clean, identity: null,
  };
  const producer = {kind: REPORT_PRODUCER.kind, id: `${REPORT_PRODUCER.idPrefix}${process.pid}`};
  if (activeRounds.length <= 1) {
    const singleExit = activeRounds.length === 1 ? activeRounds[0].exitStatus : status;
    return report.buildExecutionReport({
      candidate,
      producer,
      commands: [{
        label: REPORT_LABEL, argv: process.argv, exitStatus: singleExit, obligation,
        runs: arrayMap(allRuns, (run) => run.runId),
      }],
      planned: tests,
      runs: allRuns,
    });
  }
  const cleanPrefix = countCleanPassedPrefix(activeRounds, allRuns, activeRounds.length - 1);
  const split = mathMin(cleanPrefix + 1, activeRounds.length - 1);
  const priorIds = new Set(arrayFlatMap(arraySlice(activeRounds, 0, split), (r) => r.runIds));
  const priorRuns = arrayFilter(allRuns, (run) => priorIds.has(run.runId));
  const continuedFiles = typeof report.outstandingObligations === 'function' ?
    report.outstandingObligations({planned: tests, runs: priorRuns}, {sha}).files : [];
  const hasContinuation = continuedFiles.length > 0;
  const commands = arrayMap(activeRounds, (round, index) => ({
    label: index < split ? REPORT_LABEL : CONTINUATION_LABEL,
    argv: process.argv,
    exitStatus: commandExitForRound({
      round, index, totalRounds: activeRounds.length, allRuns, hasContinuation,
    }),
    obligation,
    runs: [...round.runIds],
  }));
  const continuation = hasContinuation ? {
    files: continuedFiles,
    rounds: arrayMap(arraySlice(activeRounds, split), (round) => ({
      trigger: AUTOMATIC_TRIGGER,
      runs: [...round.runIds],
    })),
    of: sha256Text(priorSectionsText || PREDECESSOR_ROUTE),
  } : null;
  return report.buildExecutionReport({
    candidate, producer, commands, planned: tests, runs: allRuns, continuation,
  });
}

export function persistSettledPredecessorState({
  predecessor, tests, checkoutRoot, checkoutClean, sha, tree, sections, runLiveE2e,
  nonTestObligations = {}, status, nowMs, progressDirectory, bindingInfo = null,
  terminationReason = null, preservedLivePhase = null, env = process.env,
}) {
  const progress = predecessor?.progress;
  if (!progress || checkoutClean !== true) return NO_PERSISTED_STATE;
  const resolved = bindingInfo ?? buildProgressBindingInfo({
    predecessor, tests, checkoutRoot, sha, tree, runLiveE2e, env,
  });
  const livePhase = preservedLivePhase ?? {
    required: runLiveE2e === true,
    status: runLiveE2e === true ? LIVE_PHASE_STATUS.PENDING : LIVE_PHASE_STATUS.NOT_REQUIRED,
  };
  const persisted = progress.persistPredecessorProgress({
    checkoutRoot,
    sectionsFile: sections,
    binding: resolved.binding,
    bindingDigest: resolved.bindingDigest,
    planned: tests,
    retained: resolved.retained,
    nonTestObligations,
    livePhase,
    activeWorkers: [],
    incomplete: status !== EXIT_SUCCESS,
    terminationReason: terminationReason ?? (status === EXIT_SUCCESS ? null : `exit-${status}`),
    now: nowMs,
    directory: progressDirectory ?? null,
  });
  return persisted.ok ? {directory: persisted.directory, bindingDigest: resolved.bindingDigest} :
    NO_PERSISTED_STATE;
}
