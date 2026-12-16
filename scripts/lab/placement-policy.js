// Single policy owner for distributed-only large-batch enforcement, thermal
// concurrency capping on the controller, and healthy-host shard re-placement.
//
// Invariants:
// 1. A large test batch (estimated controller wall time >= PLACEMENT_MIN_PLAN_MS
//    under the controller's active thermal cap, OR >= LARGE_BATCH_MIN_FILES)
//    NEVER silently falls back to running on a single machine. Unless this
//    process is already an internal placement worker (LAGRANGE_PLACEMENT_CHILD=1),
//    a CI runner (CI=true / GITHUB_ACTIONS=true), or explicitly authorized by
//    the operator (LAGRANGE_ALLOW_SINGLE_HOST=1), inability to distribute
//    refuses non-zero with an explicit typed diagnostic.
// 2. Whenever >= CONTROLLER_RESERVE_MIN_HOSTS lab hosts can carry the run, the
//    controller acts as a reserve (taking only files no lab host fits) so the
//    controller stays thermally cool.
// 3. On a thermally measured controller without an explicit tighter lane cap,
//    concurrency defaults to resolveThermalConcurrency (2 workers max).
// 4. Mid-run shard refusals (busy / thermal-unfit) exclude only unhealthy
//    hosts, allowing remaining healthy lab hosts to pick up unfinished files
//    instead of dumping large work back onto the controller.

import {createHash} from 'node:crypto';

import {LANE_JOBS_CAP_ENV} from '../checks/test-resource-classification-constants.js';
import {resolveThermalConcurrency} from '../checks/thermal-watchdog.js';
import {readThermalHeadroom} from '../checks/wait-for-thermal-headroom.js';

const PLACEMENT_CHILD_ENV = 'LAGRANGE_PLACEMENT_CHILD';
const PLACEMENT_CHILD_VALUE = '1';
const ALLOW_SINGLE_HOST_ENV = 'LAGRANGE_ALLOW_SINGLE_HOST';
const ALLOW_SINGLE_HOST_VALUE = '1';
const CI_TRUE = 'true';
const LARGE_BATCH_MIN_FILES = 50;
const CONTROLLER_RESERVE_MIN_HOSTS = 2;
const CONTROLLER_THERMAL_LANE_CAP = Object.freeze({UNMEASURED: 4, MEASURED: 2});
const SINGLE_HOST_REFUSAL_EXIT = 1;
const MS_PER_MINUTE = 60000;
const MINUTE_DIGITS = 1;
const LANE_CAP_PATTERN = /^[1-9]\d*$/u;
const DECIMAL_RADIX = 10;
const CENSUS_SINGLE_HOST_REFUSED_LANES = Object.freeze(['unit', 'integration']);
const PLACEMENT_TEXT = Object.freeze({
  PREFIX: 'placement: ',
  LOCAL: 'placement: local - ',
  NOT_A_COMMIT: 'the tree is not exactly a commit, and only a commit is sent',
  NO_MACHINE: 'no lab machine is ready',
  NO_GAIN: 'no lab machine would shorten this run',
  NO_HISTORY: 'shares no history with this commit',
  UNREPORTED: ' file(s) with no result from there run on the controller: ',
  NO_INVENTORY: 'the lab inventory could not be read: ',
  NO_REQUIREMENT: 'the placed commit\'s requirement could not be read: ',
  NO_DISCOVERY: 'lab discovery failed: ',
  NO_CHECK_BASE: 'the check base a lab machine would be handed is unresolved: ',
  RED_THERE: ' file(s) red there are decided on the controller',
  OVER_CAP: 'remote reds exceed the rerun cap: breakage, reported red without a rerun',
  MISS: ' passed on the controller: routed away from ',
  FAIL_FAST: 'fail-fast asks for the first red, which a placed run cannot give',
  THERMAL_UNFIT: 'host-thermal-unfit ',
  HOST_BUSY: 'host-busy ', HELD_BY: ' held-by ', SINCE: ' since ',
  NO_HOLDER: ' held-by (no holder record)', MOVED_FROM: ' (from ', MOVED_CLOSE: ')',
  REFUSED_BUSY: 'held by another agent', REFUSED_HOT: 'too hot to run',
  REFUSED_SETUP: 'setup failed', REFUSED_SSH: 'ssh disconnected',
  REFUSED_SILENT: 'exited without verdicts', REFUSED_UNSETTLED: 'unsettled exit',
  CUSTODY_COMPLETE: 'complete',
  EXIT_PREFIX: 'exit ',
  UNSETTLED_OUTSTANDING: ' file(s) outstanding (execution custody unsettled: ',
  UNSETTLED_CLOSE: ')',
  HOST_SUMMARY_PREFIX: 'host-summary ',
  NO_NEXT_HOST: ', and no ready lab host is left', DEADLINE: 'deadline', INTERRUPTED: 'interrupted',
});

const PLACEMENT_ENV_TEXT = Object.freeze({
  LOCAL_OVERRIDE: 'LAGRANGE_PLACEMENT=local is set for a large batch',
  REFUSAL_PREFIX: 'placement: refused single-host execution of large batch',
  REMEDIATION: 'distribute across the home-lab fleet (check \'node scripts/lab.js fleet\', ' +
    `commit dirty changes, or pass ${ALLOW_SINGLE_HOST_ENV}=1 to override explicitly)`,
  SOLE_CONTROLLER: 'only the controller is eligible for this large batch',
  SOLE_REMOTE_PREFIX: 'only one host (',
  SOLE_REMOTE_SUFFIX: ') is eligible for this large batch',
  LEFTOVER_REFUSED: 'mid-run remote failures left a large unproved batch with no healthy lab host',
  CENSUS_REFUSED: 'fallback-branch-census: refused unsharded single-host collection of lane ',
  CENSUS_REMEDIATION: 'shard across the home-lab fleet with --command (or pass ' +
    `${ALLOW_SINGLE_HOST_ENV}=1 to override explicitly)`,
  LAB_TEST_REFUSED: 'lab test: refused single-host execution of large batch without --split',
});

const CUSTODY_REPORT_KIND = Object.freeze({
  COMPLETE: 'complete',
  BUSY: 'busy',
  THERMAL: 'thermal',
  SETUP: 'setup',
  EXITED: 'exited',
  UNSETTLED: 'unsettled',
});
const WORKER_STARTED_LINE = /^(?:placement-pid=\d+|# test-files planned=\d+)/u;
const MIN_DISTRIBUTABLE_FILES = 2;
const SHA256_ALGORITHM = 'sha256';
const HEX_DIGEST = 'hex';
const CONTINUATION_EXPLICIT_TRIGGER = 'explicit';
const CONTINUATION_EXPLICIT_REASON = 'placed-shard-recovery';

function isPlacementChild(env = process.env) {
  return env?.[PLACEMENT_CHILD_ENV] === PLACEMENT_CHILD_VALUE;
}

function isSingleHostAllowed(env = process.env) {
  return env?.[ALLOW_SINGLE_HOST_ENV] === ALLOW_SINGLE_HOST_VALUE ||
    env?.CI === CI_TRUE ||
    env?.GITHUB_ACTIONS === CI_TRUE;
}

function parseExplicitLaneCap(env = process.env) {
  const raw = env?.[LANE_JOBS_CAP_ENV];
  if (typeof raw !== 'string' || !LANE_CAP_PATTERN.test(raw)) return null;
  return Number.parseInt(raw, DECIMAL_RADIX);
}

/**
 * Effective lane worker ceiling for the controller: respects an explicit
 * LAGRANGE_LANE_JOBS_CAP, otherwise applies resolveThermalConcurrency so a
 * thermally measured controller is capped at 2 workers instead of 4.
 * @param {{env?: Object, reading?: Object|null}} [options]
 * @return {number}
 */
function resolveControllerThermalCap({env = process.env, reading = null} = {}) {
  const explicit = parseExplicitLaneCap(env);
  if (explicit !== null) return explicit;
  const thermalReading = reading ?? readThermalHeadroom({preferSysfs: true});
  return resolveThermalConcurrency({
    reading: thermalReading,
    defaultMax: CONTROLLER_THERMAL_LANE_CAP.UNMEASURED,
    measuredMax: CONTROLLER_THERMAL_LANE_CAP.MEASURED,
  });
}

/**
 * Apply the controller's default thermal lane cap to a child environment when
 * the caller did not already supply an explicit LAGRANGE_LANE_JOBS_CAP.
 * @param {Object} [env]
 * @param {Object|null} [reading]
 * @return {Object}
 */
function withControllerThermalLaneCap(env = process.env, reading = null) {
  if (env?.[LANE_JOBS_CAP_ENV] !== undefined) return env;
  const cap = resolveControllerThermalCap({env, reading});
  if (cap >= CONTROLLER_THERMAL_LANE_CAP.UNMEASURED) return env;
  return {...env, [LANE_JOBS_CAP_ENV]: String(cap)};
}

function effectiveControllerAloneMs(costs, controllerCap = null) {
  let sum = 0;
  for (let index = 0; index < costs.length; index += 1) {
    const cost = costs[index];
    const jobs = controllerCap !== null && controllerCap > 0 ?
      Math.min(cost.jobs, controllerCap) : cost.jobs;
    sum += cost.ms / jobs;
  }
  return sum;
}

function isLargeTestBatch({fileCount, aloneMs, minPlanMs}) {
  return aloneMs >= minPlanMs || fileCount >= LARGE_BATCH_MIN_FILES;
}

function formatSingleHostRefusal({fileCount, aloneMs, reason}) {
  const mins = (aloneMs / MS_PER_MINUTE).toFixed(MINUTE_DIGITS);
  return `${PLACEMENT_ENV_TEXT.REFUSAL_PREFIX} (${fileCount} file(s), ~${mins} min): ` +
    `${reason}; ${PLACEMENT_ENV_TEXT.REMEDIATION}`;
}

function formatLeftoverSingleHostRefusal({fileCount, aloneMs}) {
  return formatSingleHostRefusal({
    fileCount,
    aloneMs,
    reason: PLACEMENT_ENV_TEXT.LEFTOVER_REFUSED,
  });
}

function assertShardedCensusAllowed({lane, command, env = process.env}) {
  if (command || isSingleHostAllowed(env)) return;
  if (!CENSUS_SINGLE_HOST_REFUSED_LANES.includes(lane)) return;
  throw new Error(
    `${PLACEMENT_ENV_TEXT.CENSUS_REFUSED}'${lane}'; ${PLACEMENT_ENV_TEXT.CENSUS_REMEDIATION}`,
  );
}

function assertSingleHostLabTestAllowed({fileCount, aloneMs, minPlanMs, on, env = process.env}) {
  if (on !== null || isSingleHostAllowed(env)) return;
  if (!isLargeTestBatch({fileCount, aloneMs, minPlanMs})) return;
  const mins = (aloneMs / MS_PER_MINUTE).toFixed(MINUTE_DIGITS);
  throw new Error(
    `${PLACEMENT_ENV_TEXT.LAB_TEST_REFUSED} (${fileCount} file(s), ~${mins} min); ` +
    `pass --split (or --on <host> / ${ALLOW_SINGLE_HOST_ENV}=1)`,
  );
}

/**
 * Unify controller-reserve and held-host queuing for runPlacedTestFiles so
 * large placed runs keep the controller cool whenever >= 2 lab hosts can carry
 * the load, and queue on held hosts rather than refusing when free hosts are
 * temporarily occupied.
 * @param {{costs: Object[], controller: Object, machines: Object[], held: Object[],
 *   headroom: {fit: boolean}, tier: {HELD: number, HOT: number},
 *   maxWaitMs: number, placeTestFiles: Function}} input
 * @return {Object[]}
 */
function placeAcrossFleetWithReserve({
  costs, controller, machines, held = [], headroom, tier, maxWaitMs, placeTestFiles,
}) {
  const heldTier = held.map((machine) => ({...machine, tier: tier.HELD}));
  if (!headroom.fit) {
    return placeTestFiles(costs, [{...controller, tier: tier.HOT}, ...machines, ...heldTier]);
  }
  if (machines.length >= CONTROLLER_RESERVE_MIN_HOSTS) {
    return placeTestFiles(costs, [{...controller, tier: tier.HOT}, ...machines, ...heldTier]);
  }
  if (machines.length + held.length >= CONTROLLER_RESERVE_MIN_HOSTS && held.length > 0) {
    const queuedHeld = held.map((machine) => ({...machine, waitMs: machine.waitMs ?? maxWaitMs}));
    return placeTestFiles(costs, [{...controller, tier: tier.HOT}, ...machines, ...queuedHeld]);
  }
  if (machines.length === 0 && held.length > 0) {
    const queuedHeld = held.map((machine) => ({...machine, waitMs: machine.waitMs ?? maxWaitMs}));
    return placeTestFiles(costs, [{...controller, tier: 0}, ...queuedHeld]);
  }
  return placeTestFiles(costs, [{...controller, tier: 0}, ...machines, ...heldTier]);
}

function custodyOutcome(settled, reportKind, reason) {
  return {settled, reportKind, reason};
}

function unsettledOrExited(started, reason) {
  return custodyOutcome(
    !started,
    started ? CUSTODY_REPORT_KIND.UNSETTLED : CUSTODY_REPORT_KIND.EXITED,
    reason,
  );
}

function classifyIncompleteCustody(outcome, started, exits, deadlineReason) {
  let result;
  if (outcome.reason === PLACEMENT_TEXT.INTERRUPTED || outcome.status === exits.TERMINATED) {
    result = custodyOutcome(false, CUSTODY_REPORT_KIND.UNSETTLED,
      outcome.reason || PLACEMENT_TEXT.INTERRUPTED);
  } else if (outcome.reason === deadlineReason) {
    result = unsettledOrExited(started, deadlineReason);
  } else if (outcome.status === exits.SSH) {
    result = unsettledOrExited(
      started,
      started ? PLACEMENT_TEXT.REFUSED_SSH : (outcome.reason || PLACEMENT_TEXT.REFUSED_SSH),
    );
  } else if (typeof outcome.status !== 'number') {
    result = unsettledOrExited(started, outcome.reason || PLACEMENT_TEXT.REFUSED_UNSETTLED);
  } else {
    result = custodyOutcome(
      true,
      CUSTODY_REPORT_KIND.EXITED,
      outcome.status === 0 ?
        PLACEMENT_TEXT.REFUSED_SILENT : `${PLACEMENT_TEXT.EXIT_PREFIX}${outcome.status}`,
    );
  }
  return result;
}

/**
 * Classify whether a finished remote shard has settled execution custody (so
 * demonstrably unfinished files may safely move to healthy peers) or unsettled
 * custody (where a remote worker may still be running and must never be
 * automatically duplicated).
 * @param {{outcome: Object, lines: string[], unreportedCount: number,
 *   exits: {BUSY: number, SETUP: number, SSH: number},
 *   thermalRefusalLine: RegExp, deadlineReason: string}} input
 * @return {{settled: boolean, reportKind: string, reason: string}}
 */
function classifyShardCustody({
  outcome, lines, unreportedCount, exits, thermalRefusalLine, deadlineReason,
}) {
  let result;
  if (outcome.status === exits.BUSY) {
    result = custodyOutcome(true, CUSTODY_REPORT_KIND.BUSY, PLACEMENT_TEXT.REFUSED_BUSY);
  } else if (exits.THERMAL !== undefined && outcome.status === exits.THERMAL) {
    result = custodyOutcome(true, CUSTODY_REPORT_KIND.THERMAL, PLACEMENT_TEXT.REFUSED_HOT);
  } else if (outcome.status === exits.SETUP) {
    result = custodyOutcome(true, CUSTODY_REPORT_KIND.SETUP,
      outcome.reason || PLACEMENT_TEXT.REFUSED_SETUP);
  } else if (unreportedCount === 0) {
    result = custodyOutcome(true, CUSTODY_REPORT_KIND.COMPLETE, PLACEMENT_TEXT.CUSTODY_COMPLETE);
  } else {
    const started = lines.some((line) => WORKER_STARTED_LINE.test(line));
    if (exits.THERMAL === undefined && lines.some((line) => thermalRefusalLine.test(line))) {
      result = custodyOutcome(true, CUSTODY_REPORT_KIND.THERMAL, PLACEMENT_TEXT.REFUSED_HOT);
    } else {
      result = classifyIncompleteCustody(outcome, started, exits, deadlineReason);
    }
  }
  return result;
}

/**
 * Check whether a planned multi-file large batch collapsed onto a single host
 * (whether controller or one remote machine) without explicit override.
 * @param {{fileCount: number, aloneMs: number, minPlanMs: number,
 *   shards: Object[], env?: Object}} input
 * @return {string|null} refusal line, or null if admitted
 */
function singleHostPlanRefusal({fileCount, aloneMs, minPlanMs, shards, env = process.env}) {
  if (fileCount < MIN_DISTRIBUTABLE_FILES || shards.length !== 1) return null;
  if (!isLargeTestBatch({fileCount, aloneMs, minPlanMs}) || isSingleHostAllowed(env)) return null;
  const sole = shards[0].machine;
  const reason = sole.controller ?
    PLACEMENT_ENV_TEXT.SOLE_CONTROLLER :
    `${PLACEMENT_ENV_TEXT.SOLE_REMOTE_PREFIX}${sole.name}${PLACEMENT_ENV_TEXT.SOLE_REMOTE_SUFFIX}`;
  return formatSingleHostRefusal({fileCount, aloneMs, reason});
}

/**
 * Aggregate per-host execution accounting across all settled shard records.
 * Conservation invariant per host:
 *   assigned === completed + failed + redistributed + outstanding
 * @param {Array<{host: string, assigned: number, completed: number,
 *   failed: number, redistributed: number, outstanding: number}>} records
 * @return {Array<{host: string, assigned: number, started: number,
 *   completed: number, failed: number, redistributed: number, outstanding: number}>}
 */
function summarizeHostAccounting(records) {
  const byHost = new Map();
  for (const record of records) {
    const existing = byHost.get(record.host) ?? {
      host: record.host,
      assigned: 0,
      started: 0,
      completed: 0,
      failed: 0,
      redistributed: 0,
      outstanding: 0,
    };
    existing.assigned += record.assigned;
    existing.completed += record.completed;
    existing.failed += record.failed;
    existing.started += record.completed + record.failed;
    existing.redistributed += record.redistributed;
    existing.outstanding += record.outstanding;
    byHost.set(record.host, existing);
  }
  return [...byHost.values()];
}

function formatHostAccountingLines(summaries) {
  return summaries.map((entry) =>
    `${PLACEMENT_TEXT.PREFIX}${PLACEMENT_TEXT.HOST_SUMMARY_PREFIX}${entry.host}: ` +
    `assigned=${entry.assigned} started=${entry.started} completed=${entry.completed} ` +
    `failed=${entry.failed} redistributed=${entry.redistributed} ` +
    `outstanding=${entry.outstanding}`);
}

function buildControllerAccounting(controllerShard, controllerStatus, controllerName) {
  if (!controllerShard) return [];
  const count = controllerShard.files.length;
  return [{
    host: controllerName,
    assigned: count,
    completed: controllerStatus === 0 ? count : 0,
    failed: controllerStatus === 0 ? 0 : count,
    redistributed: 0,
    outstanding: 0,
  }];
}

function isPassingSettledResult(result) {
  return Boolean(result && result.ok === true && Number(result.assertions) > 0);
}

function settledResultsOfRun(run) {
  if (run?.complete === true) return Array.isArray(run.results) ? run.results : [];
  return Array.isArray(run?.settled) ? run.settled : [];
}

function failingOrUnsettledFilesOfRun(run) {
  const passed = new Set();
  const failed = new Set();
  for (const result of settledResultsOfRun(run)) {
    if (typeof result?.file !== 'string') continue;
    if (isPassingSettledResult(result)) passed.add(result.file);
    else failed.add(result.file);
  }
  for (const file of Array.isArray(run?.planned) ? run.planned : []) {
    if (!passed.has(file)) failed.add(file);
  }
  return failed;
}

/**
 * When a placed execution finished green (status 0) after earlier remote runs
 * exited non-zero (host-environment misses verified on controller or thermal
 * aborts absorbed by peers), build the honest explicit continuation declaration
 * referencing those exact clearing runs so predecessor admission validates
 * every prior failure and every clearing pass without forging any record.
 * @param {Object[]} runs
 * @param {string[]} planned
 * @param {number} status
 * @return {{of: string, files: string[], rounds: Array<{trigger: string, runs: string[]}>}|null}
 */
function collectOutstandingFiles(prior, planned) {
  const priorPassed = new Set();
  const priorBad = new Set();
  for (const run of prior) {
    if (run?.complete !== true) {
      for (const file of Array.isArray(run?.planned) ? run.planned : []) priorBad.add(file);
    }
    for (const result of settledResultsOfRun(run)) {
      if (typeof result?.file !== 'string') continue;
      if (isPassingSettledResult(result)) {
        priorPassed.add(result.file);
        priorBad.delete(result.file);
      } else {
        priorBad.add(result.file);
      }
    }
  }
  return planned.filter((file) => !priorPassed.has(file) || priorBad.has(file)).sort();
}

function isRunFailed(run) {
  return run?.complete !== true || run.exitStatus !== 0;
}

function runHasUniqueIds(runs) {
  const seen = new Set();
  for (const run of runs) {
    if (typeof run?.runId !== 'string' || run.runId.length === 0 || seen.has(run.runId)) {
      return false;
    }
    seen.add(run.runId);
  }
  return true;
}

function collectCausalLaterRuns(runs, planned) {
  const plannedSet = new Set(planned);
  const outstanding = new Set();
  const passedBefore = new Set();
  const later = [];
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index];
    const runPlanned = Array.isArray(run?.planned) ? run.planned : [];
    const failedFiles = failingOrUnsettledFilesOfRun(run);
    const eligible = runPlanned.length > 0 && runPlanned.every((file) =>
      plannedSet.has(file) && (outstanding.has(file) || !passedBefore.has(file)));
    const touchesOutstanding = runPlanned.some((file) => outstanding.has(file));
    if (later.length > 0 ? eligible : (eligible && touchesOutstanding)) {
      later.push({run, index, failed: isRunFailed(run)});
    }
    for (const file of failedFiles) outstanding.add(file);
    for (const result of settledResultsOfRun(run)) {
      if (typeof result?.file !== 'string') continue;
      if (isPassingSettledResult(result)) {
        passedBefore.add(result.file);
        outstanding.delete(result.file);
      } else {
        outstanding.add(result.file);
      }
    }
  }
  return later;
}

function buildOrderedRounds(laterEntries) {
  let lastFailedPos = -1;
  for (let index = 0; index < laterEntries.length; index += 1) {
    if (laterEntries[index].failed) lastFailedPos = index;
  }
  const intermediate = lastFailedPos >= 0 ?
    laterEntries.slice(0, lastFailedPos + 1).map((entry) => entry.run.runId) : [];
  const deciding = laterEntries.slice(lastFailedPos + 1).map((entry) => entry.run.runId);
  if (deciding.length === 0) return null;
  const rounds = [];
  if (intermediate.length > 0) {
    rounds.push({
      trigger: CONTINUATION_EXPLICIT_TRIGGER,
      reason: CONTINUATION_EXPLICIT_REASON,
      runs: intermediate,
    });
  }
  rounds.push({
    trigger: CONTINUATION_EXPLICIT_TRIGGER,
    reason: CONTINUATION_EXPLICIT_REASON,
    runs: deciding,
  });
  return rounds;
}

function recordLaterRunVerdicts(run, index, latestPass, latestFail) {
  const passedInRun = new Set();
  for (const result of settledResultsOfRun(run)) {
    if (typeof result?.file !== 'string') continue;
    const target = isPassingSettledResult(result) ? latestPass : latestFail;
    if (target === latestPass) passedInRun.add(result.file);
    target.set(result.file, Math.max(target.get(result.file) ?? -1, index));
  }
  if (run?.complete === true) return;
  for (const file of Array.isArray(run?.planned) ? run.planned : []) {
    if (!passedInRun.has(file)) {
      latestFail.set(file, Math.max(latestFail.get(file) ?? -1, index));
    }
  }
}

function verifyLaterClearsAllFiles(laterEntries, prior, files) {
  const lastBadIndex = new Map();
  for (const {run, index} of prior) {
    for (const file of failingOrUnsettledFilesOfRun(run)) {
      lastBadIndex.set(file, Math.max(lastBadIndex.get(file) ?? -1, index));
    }
  }
  const latestPass = new Map();
  const latestFail = new Map();
  for (const {run, index} of laterEntries) {
    recordLaterRunVerdicts(run, index, latestPass, latestFail);
  }
  return files.every((file) => {
    const passIdx = latestPass.get(file) ?? -1;
    const badIdx = Math.max(lastBadIndex.get(file) ?? -1, latestFail.get(file) ?? -1);
    return passIdx > badIdx;
  });
}

function buildPlacementContinuation(runs, planned, status) {
  if (status !== 0 || !Array.isArray(runs) || runs.length < 2 || !runHasUniqueIds(runs)) {
    return null;
  }
  if (!runs.some(isRunFailed)) return null;
  const laterEntries = collectCausalLaterRuns(runs, planned);
  if (laterEntries.length === 0) return null;
  const rounds = buildOrderedRounds(laterEntries);
  if (!rounds) return null;
  const laterIds = new Set(laterEntries.map((entry) => entry.run.runId));
  const priorIndexed = runs.map((run, index) => ({run, index}))
    .filter(({run}) => !laterIds.has(run.runId));
  const files = collectOutstandingFiles(priorIndexed.map(({run}) => run), planned);
  if (files.length === 0) return null;
  const fileSet = new Set(files);
  if (laterEntries.some(({run}) => (run.planned ?? []).some((file) => !fileSet.has(file)))) {
    return null;
  }
  if (!verifyLaterClearsAllFiles(laterEntries, priorIndexed, files)) return null;
  const of = createHash(SHA256_ALGORITHM)
    .update(JSON.stringify({planned, priorRuns: priorIndexed.map(({run}) => run.runId)}))
    .digest(HEX_DIGEST);
  return {of, files, rounds};
}

export {
  ALLOW_SINGLE_HOST_ENV,
  CONTROLLER_RESERVE_MIN_HOSTS,
  CONTROLLER_THERMAL_LANE_CAP,
  CUSTODY_REPORT_KIND,
  LARGE_BATCH_MIN_FILES,
  PLACEMENT_CHILD_ENV,
  PLACEMENT_CHILD_VALUE,
  PLACEMENT_ENV_TEXT,
  PLACEMENT_TEXT,
  SINGLE_HOST_REFUSAL_EXIT,
  assertShardedCensusAllowed,
  assertSingleHostLabTestAllowed,
  buildControllerAccounting,
  buildPlacementContinuation,
  classifyShardCustody,
  effectiveControllerAloneMs,
  formatHostAccountingLines,
  formatLeftoverSingleHostRefusal,
  formatSingleHostRefusal,
  isLargeTestBatch,
  isPlacementChild,
  isSingleHostAllowed,
  placeAcrossFleetWithReserve,
  resolveControllerThermalCap,
  singleHostPlanRefusal,
  summarizeHostAccounting,
  withControllerThermalLaneCap,
};
