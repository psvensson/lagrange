#!/usr/bin/env node

// The single execution-policy owner for test files.
//
// Selection decides WHICH tests are required. This runner decides HOW that
// exact set may share a machine. Every caller uses the same primary/resource
// classifications, so a widened change proof cannot bypass the serial policy
// used by the complete release proof.

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {text as readStreamText} from 'node:stream/consumers';
import {fileURLToPath} from 'node:url';

import {
  PRIMARY_CLASSES,
  PRIMARY_CLASS_BOOTSTRAP,
  PRIMARY_CLASS_CONVERGENCE_PROBE,
  PRIMARY_CLASS_INTEGRATION,
  derivePrimaryClasses,
} from './checks/test-primary-classification.js';
import {
  deriveResourceClasses,
} from './checks/test-resource-classification.js';
import {PlacementRefusal} from './checks/test-resource-classification-requirements.js';
import {
  isMachineWideRefusal,
  prepareSelectedObligations,
  refusalsFor,
  reportRefusals,
} from './checks/test-resource-classification-prerequisites.js';
import {
  LANE_JOBS_CAP_ENV,
  RESOURCE_CLASSES,
  RESOURCE_CLASS_CPU_HEAVY,
  RESOURCE_CLASS_EXCLUSIVE,
  RESOURCE_CLASS_EXTERNAL_TOOLCHAIN,
  RESOURCE_CLASS_JOBS,
  RESOURCE_CLASS_ORDINARY,
} from './checks/test-resource-classification-constants.js';
import {
  HEADROOM,
  THERMAL_REFUSAL,
  THERMAL_REFUSAL_EXIT,
  THERMAL_SKIP_ENV,
  formatThermalOutcome,
  readThermalHeadroom,
  waitForThermalHeadroom,
} from './checks/wait-for-thermal-headroom.js';
import {
  CONTROLLER_RESERVATION_OUTCOME,
  CONTROLLER_RESERVATION_REFUSAL,
  CONTROLLER_RESERVATION_REFUSAL_EXIT,
  waitForControllerReservationClear,
} from './lab/controller-reservation.js';
import {
  DEFAULT_DISPATCH_GATE_INTERVAL_MS,
  DISPATCH_GATE_INTERVAL_MS_ENV,
  DISPATCH_GATE_REFUSAL_FILE_ENV,
  DISPATCH_GATE_THERMAL_ENABLED,
  DISPATCH_GATE_THERMAL_ENV,
  DISPATCH_GATE_WORKER,
  GATE_DECISION,
  THERMAL_ONCE_OUTCOMES,
  UNKNOWN_ADMISSION_REFUSAL,
  allocateDispatchRefusalPath,
  consumeDispatchRefusal,
  parseDispatchGateIntervalMs,
  workerAdmission, workerLaneStdio,
} from './test-dispatch-gate.js';
import {parseLaneArgs, planLane} from './plan-test-lane.js';
import {
  DEADLINE_BUDGET_EXHAUSTED,
  DEADLINE_EXIT_CODE,
  DEFAULT_DRAIN_RESERVE_MS,
  DRAIN_RESERVE_MS_ENV,
  PARENT_DEADLINE_AT_MS_ENV,
} from './predecessor-progress-constants.js';
import {isDirectExecution} from './entrypoint-identity.js';
import {placementDeps, runPlacedTestFiles} from './lab/probe.js';
import {formatBatchSignalLine, formatPlannedLine} from './run-test-files.js';
import {
  invocationContextEnv, parseInvocationCliFlags,
  requiresSemanticLocalDispatch, resolveSemanticGroups,
} from './test-execution-invocation-dispatch.js';
import {
  appendArrayValue,
  appendArrayValues,
  copyOwnDataRecord,
  copyOwnStringArray,
  createOrderedStringMap,
  createOrderedStringSet,
  orderedStringMapGet,
  orderedStringMapSet,
  orderedStringSetValues,
  sortByStringProjection,
  sortStrings,
  stringCollectionHas,
} from './checks/change-proof-string-collections.js';

const arrayJoin = Function.call.bind(Array.prototype.join);
const arraySort = Function.call.bind(Array.prototype.sort);
const arraySlice = Function.call.bind(Array.prototype.slice);
const mathRound = Math.round;
const numberParseFloat = Number.parseFloat;
const numberParseInt = Number.parseInt;
const objectHasOwn = Object.hasOwn;
const regExpExec = Function.call.bind(RegExp.prototype.exec);
const stringLastIndexOf = Function.call.bind(String.prototype.lastIndexOf);
const stringPadStart = Function.call.bind(String.prototype.padStart);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = 'scripts/run-test-files.js';
const STDIN_FLAG = '--stdin';
const PRIMARY_FLAG = '--primary';
const RESOURCE_FLAG = '--resource';
const EXCLUDE_FLAG = '--exclude';
const EXCLUDE_PREFIX_FLAG = '--exclude-prefix';
// Keep-going is the one policy for every invocation - the gate's cone, npm
// test, the local corpus, a placed shard: every lane runs continuously without
// chunk drain barriers and the first non-zero status is reported at the end, so
// one red ordinary lane cannot hide the exclusive lane that holds every
// integration and bootstrap file, and a multi-red push learns every red in one
// run. Stopping at the first red lane is the explicit opt-in.
const FAIL_FAST_FLAG = '--fail-fast';
const EXCLUSIVE_TAP_TIMEOUT_FLOOR_SECONDS = '120';
const NEWLINE = '\n';
const UTF8 = 'utf8';
const LAST_RESULTS_DIRECTORY = '.tap/test-results';
const LAST_RESULT_EXTENSION = '.tap';
const LAST_RESULT_TIME_MARKER = '\n# time=';
const LAST_RESULT_TIME_PATTERN = /^# time=(\d+(?:\.\d+)?)ms$/mu;
const LAST_RESULT_RED_PATTERN = /^not ok /mu;
const LAST_RESULT_GREEN_PATTERN = /^ok /mu;
const GIT_FILE = '.git';
const GIT_DIR_PREFIX = 'gitdir: ';
const GIT_COMMON_DIR_FILE = 'commondir';
const DISPATCH_RANK_RED_OR_UNKNOWN = '0';
const DISPATCH_RANK_MEASURED = '1';
const DISPATCH_KEY_SEPARATOR = '\u0000';
const DISPATCH_DURATION_WIDTH = 12;
const DISPATCH_DURATION_CEILING = 999999999999;
const DISPATCH_DURATION_PAD = '0';
const SERIAL_JOBS = 1;
// A file this machine has never timed: what placement assumes it costs when
// its lane has no timed file either.
const UNTIMED_FILE_MS = 10000;
const MEDIAN_DIVISOR = 2;
const INVALID_RESULTS_ROOTS_PROBLEM =
  'classified test plan requires an own-data string array of results roots';
const DUPLICATE_FILES_PROBLEM =
  'classified test plan contains duplicate files';
const NO_FILES_PROBLEM =
  'run-classified-test-files: no test files provided';
const INVALID_FILES_PROBLEM =
  'classified test plan requires an own-data string array';
const BOOTSTRAP_RESOURCE_PROBLEM =
  'a bootstrap test cannot also carry a curated resource class: ';
const UNKNOWN_LANE_JOBS_PROBLEM =
  'lane order names a lane with no worker count: ';
const INVALID_OPTIONS_PROBLEM =
  'classified test runner requires an own-data options record';
const INCOMPLETE_PLAN_PROBLEM =
  'classified test plan did not preserve every input file';
const INVALID_LANE_JOBS_CAP_PROBLEM =
  `${LANE_JOBS_CAP_ENV} must be a positive integer, not: `;
const LANE_JOBS_CAP_PATTERN = /^[1-9]\d*$/u;
const DECIMAL_RADIX = 10;
// No cap: every lane runs at its own worker count.
const NO_LANE_JOBS_CAP = Number.POSITIVE_INFINITY;
// A lane the runner gated carries the one skip, so a runner nested inside
// one of its tests does not gate a second time inside a gated lane.
const THERMAL_SKIP_VALUE = '1';
const WORD_SEPARATOR = ' ';
// What one lane came to, and what that does to the run.
const BATCH_OUTCOME = Object.freeze({
  PASSED: 'passed', FAILED: 'failed', REFUSED: 'refused', SIGNALED: 'signaled',
});
const SIGNAL_EXIT_BASE = 128;
const TERMINATING_SIGNALS = Object.freeze({SIGHUP: 1, SIGINT: 2, SIGTERM: 15});
const SIGNAL_REASON_PREFIX = 'signal-';
const RUN_STEP = Object.freeze({CONTINUE: 'continue', STOP: 'stop'});
const MIXED_INPUT_PROBLEM =
  'classified test plan cannot combine filters and stdin';
const UNEXPECTED_FILTER_ARGUMENT_PREFIX =
  'classified test plan has an unexpected filter argument: ';
const LANE_FILTER_FLAGS = Object.freeze([
  PRIMARY_FLAG,
  RESOURCE_FLAG,
  EXCLUDE_FLAG,
  EXCLUDE_PREFIX_FLAG,
]);
// The bootstrap class owns a lane of its own, at two workers. It is not
// ordinary - these are cluster tests with wall-clock budgets, so they never
// share a machine with the ordinary lane - but it is not exclusive either:
// measured 2026-09-17 over 13 runs on three hosts (20, 12 and 8 threads), two
// workers halved the lane on the dev box and took a third off the lab nodes
// with no contention failure. The one red in those runs was
// fresh-join-via-non-seed-node, which this repository already records as
// flaky at 1 in 6 on HEAD, and 8 standalone repeats of it passed. Integration
// and the convergence probes stay serial: overlapping THEM is measured to red
// five contention-sensitive SLOs, which is a different question from running
// one bounded class two-up.
const LANE_BOOTSTRAP = 'bootstrap';
const BOOTSTRAP_LANE_JOBS = 2;
const LANE_ORDER = Object.freeze([
  RESOURCE_CLASS_ORDINARY,
  RESOURCE_CLASS_CPU_HEAVY,
  RESOURCE_CLASS_EXTERNAL_TOOLCHAIN,
  LANE_BOOTSTRAP,
  RESOURCE_CLASS_EXCLUSIVE,
]);
// Every lane, in the order a run takes them: the names a hand lab run takes
// with --lane.
export const CLASSIFIED_LANES = LANE_ORDER;
// The classes that may never share a machine with anything else.
const SERIAL_PRIMARY_CLASSES = Object.freeze([
  PRIMARY_CLASS_CONVERGENCE_PROBE,
  PRIMARY_CLASS_INTEGRATION,
]);
// Every lane a file can be assigned to, and the workers it runs with.
const LANE_JOBS = Object.freeze({
  ...RESOURCE_CLASS_JOBS,
  [LANE_BOOTSTRAP]: BOOTSTRAP_LANE_JOBS,
});
// A lane whose files carry cluster wall-clock budgets advises the runner's
// timeout floor, whatever its worker count.
const TIMEOUT_FLOOR_LANES = Object.freeze([
  LANE_BOOTSTRAP,
  RESOURCE_CLASS_EXCLUSIVE,
]);

function effectiveResourceClass(primaryClass, resourceClass, file) {
  if (stringCollectionHas(SERIAL_PRIMARY_CLASSES, primaryClass)) {
    return RESOURCE_CLASS_EXCLUSIVE;
  }
  if (primaryClass !== PRIMARY_CLASS_BOOTSTRAP) return resourceClass;
  // The bootstrap lane answers before the resource class does, so a curated
  // shard entry on a bootstrap test would be inert - and silently so, in the
  // less conservative direction (two workers where the curator asked for
  // one). Refuse instead: the next curator to declare a bootstrap test
  // exclusive is told, rather than ignored (verifier round 1).
  if (resourceClass !== RESOURCE_CLASS_ORDINARY) {
    throw new Error(`${BOOTSTRAP_RESOURCE_PROBLEM}${file} is ${resourceClass}`);
  }
  return LANE_BOOTSTRAP;
}

// The last results decide dispatch order, never membership. The runner leaves
// .tap/test-results/<file>.tap with a top-level `# time=<ms>ms` line: tap's
// own, or the wall time it appends when there is none. A file with no result,
// no time, a top-level `not ok`, or no top-level `ok` at all (a crash at
// import leaves only the appended time) is red or unknown and dispatches
// first, so a persisting red refuses a gate in minutes. The rest
// dispatch longest-first on a parallel lane, so the long files share the
// first batch instead of trailing every batch, and shortest-first on a serial
// lane, where packing gains nothing and the earliest red is what order buys.
export function lastResultsRoots(root) {
  const roots = [root];
  // A fresh linked worktree (a quest, the push gate's corpus checkout) has no
  // results of its own; the main checkout's are the last ones this machine
  // measured. A plain checkout's .git is a directory and reads throw.
  try {
    const gitFile = fs.readFileSync(path.join(root, GIT_FILE), UTF8);
    if (!stringStartsWith(gitFile, GIT_DIR_PREFIX)) return roots;
    const gitDir = path.resolve(root,
      stringTrim(stringSlice(gitFile, GIT_DIR_PREFIX.length)));
    const commonDir = path.resolve(gitDir, stringTrim(
      fs.readFileSync(path.join(gitDir, GIT_COMMON_DIR_FILE), UTF8)));
    const mainRoot = path.dirname(commonDir);
    if (path.basename(commonDir) === GIT_FILE && mainRoot !== root) {
      appendArrayValue(roots, mainRoot);
    }
  } catch {
    return roots;
  }
  return roots;
}

function readLastResult(resultsRoots, file) {
  for (let index = 0; index < resultsRoots.length; index += 1) {
    let output;
    try {
      output = fs.readFileSync(path.join(resultsRoots[index],
        LAST_RESULTS_DIRECTORY, file + LAST_RESULT_EXTENSION), UTF8);
    } catch {
      continue;
    }
    const tail = regExpExec(LAST_RESULT_TIME_PATTERN, stringSlice(output,
      stringLastIndexOf(output, LAST_RESULT_TIME_MARKER) + NEWLINE.length));
    if (!tail || regExpExec(LAST_RESULT_RED_PATTERN, output) ||
        !regExpExec(LAST_RESULT_GREEN_PATTERN, output)) {
      return null;
    }
    const milliseconds = mathRound(numberParseFloat(tail[1]));
    return milliseconds < DISPATCH_DURATION_CEILING ?
      milliseconds : DISPATCH_DURATION_CEILING;
  }
  return null;
}

export function orderLaneFiles(files, resultsRoots, jobs) {
  const keys = createOrderedStringMap();
  for (let index = 0; index < files.length; index += 1) {
    const milliseconds = readLastResult(resultsRoots, files[index]);
    const rank = milliseconds === null ?
      DISPATCH_RANK_RED_OR_UNKNOWN : DISPATCH_RANK_MEASURED;
    const duration = milliseconds === null ? 0 :
      jobs === SERIAL_JOBS ? milliseconds :
        DISPATCH_DURATION_CEILING - milliseconds;
    orderedStringMapSet(keys, files[index], rank + DISPATCH_KEY_SEPARATOR +
      stringPadStart(`${duration}`, DISPATCH_DURATION_WIDTH,
        DISPATCH_DURATION_PAD) +
      DISPATCH_KEY_SEPARATOR + files[index]);
  }
  return sortByStringProjection(files,
    (file) => orderedStringMapGet(keys, file));
}

function medianOf(values) {
  const sorted = arraySort([...values], (left, right) => left - right);
  return sorted[mathRound((sorted.length - 1) / MEDIAN_DIVISOR)];
}

// What each planned file is expected to cost, for placement: its last green
// duration here, else the median of its lane's timed files, else a default.
// A red or unknown file is priced like its lane, never as free. Each names
// its lane, which a placed shard tells other agents on the lab it runs.
export function estimateFileCosts(plan, resultsRoots, cap = NO_LANE_JOBS_CAP) {
  const costs = [];
  for (let laneIndex = 0; laneIndex < plan.length; laneIndex += 1) {
    const lane = plan[laneIndex];
    const timed = [];
    const measured = [];
    for (let index = 0; index < lane.files.length; index += 1) {
      const milliseconds = readLastResult(resultsRoots, lane.files[index]);
      appendArrayValue(measured, milliseconds);
      if (milliseconds !== null) appendArrayValue(timed, milliseconds);
    }
    const fallback = timed.length > 0 ? medianOf(timed) : UNTIMED_FILE_MS;
    for (let index = 0; index < lane.files.length; index += 1) {
      appendArrayValue(costs, {
        file: lane.files[index],
        jobs: laneJobs(lane, cap),
        ms: measured[index] === null ? fallback : measured[index],
        lane: lane.resourceClass,
      });
    }
  }
  return costs;
}

function validatePlanInputs(inputFiles, resultsRoots) {
  const copiedInput = copyOwnStringArray(inputFiles);
  if (!copiedInput) throw new Error(INVALID_FILES_PROBLEM);
  const copiedResultsRoots = copyOwnStringArray(resultsRoots);
  if (!copiedResultsRoots) throw new Error(INVALID_RESULTS_ROOTS_PROBLEM);
  if (copiedInput.length === 0) throw new Error(NO_FILES_PROBLEM);
  const uniqueFiles = createOrderedStringSet(copiedInput);
  const files = sortStrings(orderedStringSetValues(uniqueFiles));
  if (files.length !== copiedInput.length) {
    throw new Error(DUPLICATE_FILES_PROBLEM);
  }
  return {copiedResultsRoots, files};
}

function classifySingleFileLane(primary, resource, file) {
  if (!objectHasOwn(primary.classes, file) ||
      !objectHasOwn(resource.classes, file)) {
    throw new Error(`unclassified or missing test file: ${file}`);
  }
  const primaryClass = primary.classes[file];
  const resourceClass = resource.classes[file];
  if (!stringCollectionHas(PRIMARY_CLASSES, primaryClass) ||
      !stringCollectionHas(RESOURCE_CLASSES, resourceClass)) {
    throw new Error(`unclassified or missing test file: ${file}`);
  }
  return effectiveResourceClass(primaryClass, resourceClass, file);
}

function classifyFilesIntoLanes(root, files) {
  const primary = derivePrimaryClasses(root);
  const resource = deriveResourceClasses(root);
  if (resource.problems.length > 0) {
    throw new Error(arrayJoin(resource.problems, NEWLINE));
  }
  const lanes = createOrderedStringMap();
  for (let index = 0; index < RESOURCE_CLASSES.length; index += 1) {
    orderedStringMapSet(lanes, RESOURCE_CLASSES[index], []);
  }
  orderedStringMapSet(lanes, LANE_BOOTSTRAP, []);
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const laneClass = classifySingleFileLane(primary, resource, file);
    appendArrayValue(orderedStringMapGet(lanes, laneClass), file);
  }
  return lanes;
}

function buildLanePlan(lanes, copiedResultsRoots, totalFiles) {
  const plan = [];
  let plannedFiles = 0;
  for (let index = 0; index < LANE_ORDER.length; index += 1) {
    const resourceClass = LANE_ORDER[index];
    const laneFiles = orderedStringMapGet(lanes, resourceClass);
    if (laneFiles.length === 0) continue;
    plannedFiles += laneFiles.length;
    if (!objectHasOwn(LANE_JOBS, resourceClass)) {
      throw new Error(`${UNKNOWN_LANE_JOBS_PROBLEM}${resourceClass}`);
    }
    const jobs = LANE_JOBS[resourceClass];
    appendArrayValue(plan, {
      files: orderLaneFiles(laneFiles, copiedResultsRoots, jobs),
      jobs,
      resourceClass,
    });
  }
  if (plannedFiles !== totalFiles || plan.length === 0) {
    throw new Error(INCOMPLETE_PLAN_PROBLEM);
  }
  return plan;
}

export function planClassifiedTestFiles(
  root, inputFiles, resultsRoots = lastResultsRoots(root)) {
  const {copiedResultsRoots, files} = validatePlanInputs(inputFiles, resultsRoots);
  const lanes = classifyFilesIntoLanes(root, files);
  return buildLanePlan(lanes, copiedResultsRoots, files.length);
}

function isValidRunnerOptionShape(root, spawn, failFast, env, write, sources, reservation) {
  const validRoot = typeof root === 'string' && root.length > 0;
  const validCallbacks = typeof spawn === 'function' && typeof write === 'function';
  const validEnv = Boolean(env) && typeof env === 'object' && Boolean(sources) &&
    Boolean(reservation);
  return validRoot && validCallbacks && typeof failFast === 'boolean' && validEnv;
}

// The runner's options, validated: every one an own data value, so an
// inherited or accessor option can never replace the root, the launcher or
// the thermal sources.
function runnerOptions(options) {
  const ownedOptions = copyOwnDataRecord(options);
  if (!ownedOptions) throw new Error(INVALID_OPTIONS_PROBLEM);
  const {root = ROOT, spawn = spawnSync, failFast = false, env = process.env,
    write = (text) => process.stdout.write(text), thermalSources = {},
    thermalSleep, reservationOptions = {}} = ownedOptions;
  const sources = copyOwnDataRecord(thermalSources);
  const reservation = copyOwnDataRecord(reservationOptions);
  if (!isValidRunnerOptionShape(root, spawn, failFast, env, write, sources, reservation)) {
    throw new Error(INVALID_OPTIONS_PROBLEM);
  }
  return {root, spawn, failFast, env, write, sources, sleep: thermalSleep, reservation};
}

// A host's ceiling on any lane's workers: none unless the runner's own env
// names one, and garbage is refused rather than read as no cap.
export function laneJobsCap(env) {
  const value = env[LANE_JOBS_CAP_ENV];
  if (value === undefined) return NO_LANE_JOBS_CAP;
  if (typeof value !== 'string' || !regExpExec(LANE_JOBS_CAP_PATTERN, value)) {
    throw new Error(`${INVALID_LANE_JOBS_CAP_PROBLEM}${value}`);
  }
  return numberParseInt(value, DECIMAL_RADIX);
}

// Batch admission before a local batch: wait bounded for any foreign controller
// reservation to clear, then ask the one thermal owner. Either exhaustion
// refuses with its typed diagnostic and exit code before starting any test.
function createBatchGate({env, write, sources, sleep, reservation}) {
  const admitWorker = workerAdmission(env, write, sources, null, {sleep});
  let announced = false;
  return () => {
    const window = waitForControllerReservationClear({
      ...reservation,
      env,
      log: (line) => write(`${line}${NEWLINE}`),
    });
    if (window.outcome === CONTROLLER_RESERVATION_OUTCOME.REFUSED) {
      return {
        decision: GATE_DECISION.REFUSE,
        refusal: CONTROLLER_RESERVATION_REFUSAL,
        status: CONTROLLER_RESERVATION_REFUSAL_EXIT,
      };
    }
    if (admitWorker) return admitWorker();
    const result = waitForThermalHeadroom({env, sleep,
      read: () => readThermalHeadroom({...sources, publisher: true}),
      log: (line) => write(`${line}${NEWLINE}`)});
    const once = stringCollectionHas(THERMAL_ONCE_OUTCOMES, result.outcome);
    if (!once || !announced) write(`${formatThermalOutcome(result)}${NEWLINE}`);
    if (once) announced = true;
    return result.outcome === HEADROOM.EXHAUSTED ?
      {decision: GATE_DECISION.REFUSE, refusal: THERMAL_REFUSAL, status: THERMAL_REFUSAL_EXIT} :
      {decision: GATE_DECISION.PROCEED, thermalOutcome: result.outcome};
  };
}

// A lane's workers on this host: its own count, lowered to the host's cap.
function laneJobs(lane, cap) {
  return lane.jobs < cap ? lane.jobs : cap;
}

// The refusal's summary line: every file from the refused lane on, by name.
function reportNotRun(plan, laneIndex, firstFile, write, refusal) {
  const notRun = [];
  for (let index = laneIndex; index < plan.length; index += 1) {
    const files = plan[index].files;
    for (let fileIndex = index === laneIndex ? firstFile : 0;
      fileIndex < files.length;
      fileIndex += 1) {
      appendArrayValue(notRun, files[fileIndex]);
    }
  }
  write(`# ${refusal}: ${notRun.length} file(s) not run: ` +
    `${arrayJoin(notRun, WORD_SEPARATOR)}${NEWLINE}`);
}

// Every lane carries the skip for nested test processes: the top-level runner
// gated the lane already, and periodic mid-lane admission runs inside
// run-test-files.js through the runner-consumed dispatch-gate env vars (which
// prepareTestRun strips before launching individual tests). The lane cap is
// consumed here too. A floor, not a cap: the runner owns the final TAP_TIMEOUT
// and lifts it to the file's declared budget when that is larger.
function laneEnv(env, resourceClass, gateIntervalMs, checkThermal, refusalFile) {
  const gated = {
    ...env,
    [THERMAL_SKIP_ENV]: THERMAL_SKIP_VALUE,
    [DISPATCH_GATE_INTERVAL_MS_ENV]: `${gateIntervalMs}`,
    [DISPATCH_GATE_REFUSAL_FILE_ENV]: refusalFile,
  };
  delete gated[LANE_JOBS_CAP_ENV];
  if (env[DISPATCH_GATE_THERMAL_ENV] === DISPATCH_GATE_WORKER) {
    gated[DISPATCH_GATE_THERMAL_ENV] = DISPATCH_GATE_WORKER;
  } else if (checkThermal) {
    gated[DISPATCH_GATE_THERMAL_ENV] = DISPATCH_GATE_THERMAL_ENABLED;
  } else {
    delete gated[DISPATCH_GATE_THERMAL_ENV];
  }
  if (stringCollectionHas(TIMEOUT_FLOOR_LANES, resourceClass)) {
    gated.TAP_TIMEOUT_FLOOR = EXCLUSIVE_TAP_TIMEOUT_FLOOR_SECONDS;
  }
  return gated;
}

// A refused lane starts nothing: every file from it on is reported not run.
function refuseLane(write, plan, laneIndex, gateResult) {
  reportNotRun(plan, laneIndex, 0, write, gateResult.refusal);
  return {outcome: BATCH_OUTCOME.REFUSED, status: gateResult.status};
}

function batchArgs(jobs, files, contextArgs = []) {
  const args = [RUNNER, `--jobs=${jobs}`];
  appendArrayValues(args, contextArgs);
  appendArrayValues(args, files);
  return args;
}

function isAdmissionRefusalExit(status) {
  return status === THERMAL_REFUSAL_EXIT ||
    status === CONTROLLER_RESERVATION_REFUSAL_EXIT;
}

function isTerminatingSignal(signal) {
  return typeof signal === 'string' && objectHasOwn(TERMINATING_SIGNALS, signal);
}

function laneOutcome(result, status) {
  if (isTerminatingSignal(result.signal)) return BATCH_OUTCOME.SIGNALED;
  if (status === 0) return BATCH_OUTCOME.PASSED;
  if (!result.signal && isAdmissionRefusalExit(status)) return BATCH_OUTCOME.REFUSED;
  return BATCH_OUTCOME.FAILED;
}

function withDispatchRefusalFile(runLane) {
  const refusalFile = allocateDispatchRefusalPath();
  let spawnResult;
  let refusalLabel = null;
  try {
    spawnResult = runLane(refusalFile);
  } finally {
    refusalLabel = consumeDispatchRefusal(refusalFile);
  }
  return {spawnResult, refusalLabel};
}

// A lane the runner started: its status, named passed, failed or refused. A
// lane ended by a signal may have left files without a verdict, and says so.
// A mid-lane admission refusal (exit 75) stops remaining lanes immediately and
// reports every subsequent lane's unrun files using the exact typed reason the
// child recorded (never re-querying live state post-exit).
function laneResult({spawnResult: result, refusalLabel}, plan, laneIndex, run) {
  const files = plan[laneIndex].files;
  if (result.signal) run.write(`${formatBatchSignalLine(result.signal, files.length)}${NEWLINE}`);
  const terminating = isTerminatingSignal(result.signal);
  const status = terminating ? SIGNAL_EXIT_BASE + TERMINATING_SIGNALS[result.signal] :
    (result.status ?? 1);
  const outcome = laneOutcome(result, status);
  if (outcome === BATCH_OUTCOME.REFUSED && laneIndex + 1 < plan.length) {
    reportNotRun(plan, laneIndex + 1, 0, run.write, refusalLabel ?? UNKNOWN_ADMISSION_REFUSAL);
  } else if (outcome === BATCH_OUTCOME.SIGNALED && laneIndex + 1 < plan.length) {
    reportNotRun(plan, laneIndex + 1, 0, run.write, `${SIGNAL_REASON_PREFIX}${result.signal}`);
  }
  return {outcome, status};
}

// What a lane does to the run. Keep-going keeps the first red as the status;
// a refusal or terminating signal ends the run immediately, and a red ends it
// only under the explicit fail-fast.
function settleBatch(firstFailure, batch, failFast) {
  const stops = batch.outcome === BATCH_OUTCOME.REFUSED ||
    batch.outcome === BATCH_OUTCOME.SIGNALED ||
    (failFast && batch.outcome === BATCH_OUTCOME.FAILED);
  return {step: stops ? RUN_STEP.STOP : RUN_STEP.CONTINUE,
    status: firstFailure === 0 ? batch.status : firstFailure};
}

const POSITIVE_DEADLINE_PATTERN = /^[1-9]\d*$/u;

function parseDeadlineMs(env, key) {
  const raw = env?.[key];
  if (typeof raw !== 'string' || !regExpExec(POSITIVE_DEADLINE_PATTERN, raw)) return null;
  return numberParseInt(raw, DECIMAL_RADIX);
}

function parentDeadlineExhausted(env, now) {
  const deadlineAtMs = parseDeadlineMs(env, PARENT_DEADLINE_AT_MS_ENV);
  if (deadlineAtMs === null) return false;
  const reserveMs = parseDeadlineMs(env, DRAIN_RESERVE_MS_ENV) ?? DEFAULT_DRAIN_RESERVE_MS;
  return now() + reserveMs >= deadlineAtMs;
}

function runSemanticGroups(groups, options) {
  let firstFailure = 0;
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];
    const status = runClassifiedTestFiles(group.files, {
      ...options, env: invocationContextEnv(options.env, group.context),
      invocationContext: null, invocations: null, semanticContextArgs: group.cliArgs,
    });
    if (firstFailure === 0 && status !== 0) firstFailure = status;
    if (options.failFast && status !== 0) return firstFailure;
  }
  return firstFailure;
}

function deadlineExceededExit(run, plan, laneIndex, now, firstFailure) {
  if (!parentDeadlineExhausted(run.env, now)) return null;
  reportNotRun(plan, laneIndex, 0, run.write, DEADLINE_BUDGET_EXHAUSTED);
  return firstFailure === 0 ? DEADLINE_EXIT_CODE : firstFailure;
}

const laneContextArgs = (opts) => (Array.isArray(opts.semanticContextArgs) ?
  opts.semanticContextArgs : []);

export function runClassifiedTestFiles(inputFiles, options = {}) {
  const groups = resolveSemanticGroups(inputFiles, options);
  if (groups !== null) return runSemanticGroups(groups, options);
  const contextArgs = laneContextArgs(options);
  const run = runnerOptions(options);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const plan = planClassifiedTestFiles(run.root, inputFiles);
  const cap = laneJobsCap(run.env);
  const gateIntervalMs = parseDispatchGateIntervalMs(run.env) ?? DEFAULT_DISPATCH_GATE_INTERVAL_MS;
  const gate = createBatchGate(run);
  run.write(`${formatPlannedLine(inputFiles.length)}${NEWLINE}`);
  let firstFailure = 0;
  for (let laneIndex = 0; laneIndex < plan.length; laneIndex += 1) {
    const preExit = deadlineExceededExit(run, plan, laneIndex, now, firstFailure);
    if (preExit !== null) return preExit;
    const lane = plan[laneIndex];
    const jobs = laneJobs(lane, cap);
    run.write(`classified lane ${lane.resourceClass}: ${lane.files.length} file(s), ` +
      `jobs=${jobs}${NEWLINE}`);
    const admission = gate();
    if (admission.decision === GATE_DECISION.PROCEED) {
      const postExit = deadlineExceededExit(run, plan, laneIndex, now, firstFailure);
      if (postExit !== null) return postExit;
    }
    const checkThermal = !run.env[THERMAL_SKIP_ENV] && admission.thermalOutcome === HEADROOM.OK;
    const outcome = admission.decision === GATE_DECISION.PROCEED ?
      laneResult(withDispatchRefusalFile((refusalFile) =>
        run.spawn(process.execPath, batchArgs(jobs, lane.files, contextArgs), {
          cwd: run.root, stdio: workerLaneStdio(run.env),
          env: laneEnv(run.env, lane.resourceClass, gateIntervalMs, checkThermal, refusalFile),
        })), plan, laneIndex, run) :
      refuseLane(run.write, plan, laneIndex, admission);
    const settled = settleBatch(firstFailure, outcome, run.failFast);
    if (settled.step === RUN_STEP.STOP) return settled.status;
    firstFailure = settled.status;
  }
  return firstFailure;
}

async function readInputFiles(argv) {
  if (stringCollectionHas(argv, PRIMARY_FLAG) ||
      stringCollectionHas(argv, RESOURCE_FLAG)) {
    if (stringCollectionHas(argv, STDIN_FLAG)) {
      throw new Error(MIXED_INPUT_PROBLEM);
    }
    for (let index = 0; index < argv.length; index += 2) {
      if (!stringCollectionHas(LANE_FILTER_FLAGS, argv[index])) {
        throw new Error(UNEXPECTED_FILTER_ARGUMENT_PREFIX + argv[index]);
      }
    }
    const laneFiles = copyOwnStringArray(planLane(ROOT, parseLaneArgs(argv)));
    if (!laneFiles) throw new Error(INVALID_FILES_PROBLEM);
    return laneFiles;
  }
  const useStdin = stringCollectionHas(argv, STDIN_FLAG);
  const files = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== STDIN_FLAG) appendArrayValue(files, argv[index]);
  }
  if (useStdin) {
    const stdinLines = stringSplit(await readStreamText(process.stdin), NEWLINE);
    for (let index = 0; index < stdinLines.length; index += 1) {
      const line = stringTrim(stdinLines[index]);
      if (line.length > 0) appendArrayValue(files, line);
    }
  }
  return files;
}

// Every file with what it needs, for placement to honour.
function withRequirements(costs, requires) {
  return costs.map((cost) => ({...cost, requires: requires[cost.file] ?? []}));
}

// The one entry of every surface: the prerequisites of the whole selection are
// prepared first, before placement, and a missing one refuses by name with no
// test started. A prerequisite this machine lacks is refused where this machine
// would run its files, and routed around where a lab host provides it.
// `options.placement` replaces placement's collaborators with the world (fleet
// discovery, the commit, the controller's headroom), as a test of the entry does.
export async function runPlacedClassifiedTestFiles(files, options = {}) {
  const root = options.root || ROOT;
  const failFast = Boolean(options.failFast);
  const write = options.write ?? ((text) => process.stdout.write(text));
  const host = {root, ...options.prerequisites};
  // A Docker daemon can create work outside the worker's PID namespace.
  if ((options.env ?? process.env)[DISPATCH_GATE_THERMAL_ENV] === DISPATCH_GATE_WORKER) {
    host.probes = {...host.probes, dockerReachable: () => false};
  }
  const prepared = prepareSelectedObligations(files, host);
  const wide = prepared.refusals.filter(isMachineWideRefusal);
  if (wide.length > 0) return reportRefusals(write, wide);
  if (requiresSemanticLocalDispatch(resolveSemanticGroups(files, options))) {
    const refused = refusalsFor(prepared.refusals, files);
    return refused.length > 0 ? reportRefusals(write, refused) :
      runClassifiedTestFiles(files, options);
  }
  const runLocal = (planned, localOptions) => {
    const refused = refusalsFor(prepared.refusals, planned);
    return refused.length > 0 ? reportRefusals(write, refused) :
      runClassifiedTestFiles(planned, {...options, ...localOptions});
  };
  try {
    return await runPlacedTestFiles(files, {...placementDeps({
      root,
      failFast,
      env: options.env ?? process.env,
      controllerCapability: prepared.capability,
      planCosts: (planned) => withRequirements(estimateFileCosts(
        planClassifiedTestFiles(root, planned), lastResultsRoots(root),
        laneJobsCap(options.env ?? process.env)), prepared.requires),
      runLocal,
    }), ...options.placement});
  } catch (error) {
    if (!(error instanceof PlacementRefusal)) throw error;
    return reportRefusals(write, error.refusals);
  }
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  const argv = arraySlice(process.argv, 2);
  const failFast = stringCollectionHas(argv, FAIL_FAST_FLAG);
  const laneArgv = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== FAIL_FAST_FLAG) appendArrayValue(laneArgv, argv[index]);
  }
  const {context: invocationContext, hasExplicitContext, restArgv} =
    parseInvocationCliFlags(laneArgv);
  const files = await readInputFiles(restArgv);
  if (files.length === 0) {
    process.stderr.write(NO_FILES_PROBLEM + NEWLINE);
    process.exitCode = 1;
  } else {
    process.exitCode = await runPlacedClassifiedTestFiles(files, {
      root: ROOT, failFast, ...(hasExplicitContext ? {invocationContext} : {}),
    });
  }
}
