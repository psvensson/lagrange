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
  } else if (lines.some((line) => thermalRefusalLine.test(line))) {
    result = custodyOutcome(true, CUSTODY_REPORT_KIND.THERMAL, PLACEMENT_TEXT.REFUSED_HOT);
  } else if (outcome.status === exits.SETUP) {
    result = custodyOutcome(true, CUSTODY_REPORT_KIND.SETUP,
      outcome.reason || PLACEMENT_TEXT.REFUSED_SETUP);
  } else if (unreportedCount === 0) {
    result = custodyOutcome(true, CUSTODY_REPORT_KIND.COMPLETE, PLACEMENT_TEXT.CUSTODY_COMPLETE);
  } else {
    const started = lines.some((line) => WORKER_STARTED_LINE.test(line));
    result = classifyIncompleteCustody(outcome, started, exits, deadlineReason);
  }
  return result;
}

function orderCostsLongestFirst(costs) {
  return [...costs].sort((left, right) =>
    (right.ms / right.jobs) - (left.ms / left.jobs) ||
    (left.file < right.file ? -1 : 1));
}

function pickPeerShardForCost(peerShards, cost, fits, jobsOn) {
  let best = null;
  let bestFinish = Infinity;
  let bestDelta = 0;
  for (const shard of peerShards) {
    if (!fits(shard.machine, cost)) continue;
    const jobs = jobsOn(shard.machine, cost);
    const delta = (cost.ms / jobs) * shard.machine.speed;
    const finish = shard.loadMs + delta;
    const tie = finish === bestFinish && best && (
      shard.machine.speed < best.machine.speed ||
      (shard.machine.speed === best.machine.speed && shard.machine.name < best.machine.name)
    );
    if (!best || finish < bestFinish || tie) {
      best = shard;
      bestFinish = finish;
      bestDelta = delta;
    }
  }
  return {best, bestFinish, bestDelta};
}

/**
 * Partition demonstrably unfinished files per-file across all eligible healthy
 * lab peers, using the existing cost, lane-concurrency, setup-cost, speed, and
 * queued-load owners.
 * @param {string[]} unreported
 * @param {{machines: Object[], unhealthy: Set<string>, costs: Object[],
 *   fits: Function, jobsOn: Function, queuedLoadByHost?: Map<string, number>,
 *   setupMs: number}} context
 * @return {{shards: Array<{machine: Object, files: string[], loadMs: number,
 *   projectedFinishMs: number}>, unplaceable: string[]}}
 */
function planPeerRedistribution(unreported, {
  machines, unhealthy, costs, fits, jobsOn, queuedLoadByHost, setupMs,
}) {
  const peers = machines.filter((one) => !unhealthy.has(one.name));
  if (peers.length === 0) return {shards: [], unplaceable: [...unreported]};
  const fileSet = new Set(unreported);
  const priced = orderCostsLongestFirst(costs.filter((cost) => fileSet.has(cost.file)));
  const pricedFiles = new Set(priced.map((cost) => cost.file));
  const peerShards = peers.map((machine) => {
    const queued = queuedLoadByHost?.get(machine.name) ?? 0;
    return {machine, files: [], loadMs: queued + setupMs, addedMs: setupMs};
  });
  const unplaceable = unreported.filter((file) => !pricedFiles.has(file));
  for (const cost of priced) {
    const {best, bestFinish, bestDelta} = pickPeerShardForCost(peerShards, cost, fits, jobsOn);
    if (!best) {
      unplaceable.push(cost.file);
      continue;
    }
    best.files.push(cost.file);
    best.loadMs = bestFinish;
    best.addedMs += bestDelta;
  }
  return {
    shards: peerShards
      .filter((shard) => shard.files.length > 0)
      .map((shard) => ({
        machine: shard.machine,
        files: shard.files,
        loadMs: shard.addedMs,
        projectedFinishMs: shard.loadMs,
      })),
    unplaceable,
  };
}

/**
 * Serialize per-physical-host slot reservations so concurrent redistributions
 * targeting the same peer never contend on machine.lock or duplicate work.
 * Returns null if the host became unhealthy while waiting.
 * @param {string} host
 * @param {Map<string, Promise>} activeByHost
 * @param {Set<string>} unhealthy
 * @return {Promise<{slot: Promise, releaseSlot: Function}|null>}
 */
async function reserveHostSlot(host, activeByHost, unhealthy) {
  for (;;) {
    if (unhealthy.has(host)) return null;
    const active = activeByHost?.get(host);
    if (!active) {
      let releaseSlot;
      const slot = new Promise((resolve) => {
        releaseSlot = resolve;
      });
      activeByHost?.set(host, slot);
      return {slot, releaseSlot};
    }
    await active.catch(() => {});
    if (activeByHost.get(host) === active) activeByHost.delete(host);
  }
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

function adjustQueuedLoad(queuedLoadByHost, host, deltaMs) {
  const next = (queuedLoadByHost.get(host) ?? 0) + deltaMs;
  if (next > 0) queuedLoadByHost.set(host, next);
  else queuedLoadByHost.delete(host);
}

async function launchRedistributedShard(next, sourceName, reason, context) {
  adjustQueuedLoad(context.queuedLoadByHost, next.machine.name, next.loadMs);
  const reserved = await reserveHostSlot(next.machine.name, context.activeByHost,
    context.unhealthy);
  if (!reserved) {
    adjustQueuedLoad(context.queuedLoadByHost, next.machine.name, -next.loadMs);
    const fallback = await runPeerRedistribution(next.files, sourceName, reason, context);
    return {entries: fallback.entries, placedCount: fallback.redistributedCount,
      unplaceableCount: fallback.outstandingCount};
  }
  const {slot, releaseSlot} = reserved;
  context.write(`${PLACEMENT_TEXT.PREFIX}${next.machine.name}: ${next.files.length} files, ` +
    `~${context.minutes(next.loadMs)} min${PLACEMENT_TEXT.MOVED_FROM}${sourceName}` +
    `${PLACEMENT_TEXT.MOVED_CLOSE}`);
  let moved;
  const release = () => {
    if (context.activeByHost.get(next.machine.name) === slot) {
      context.activeByHost.delete(next.machine.name);
    }
    adjustQueuedLoad(context.queuedLoadByHost, next.machine.name, -next.loadMs);
    releaseSlot();
  };
  try {
    moved = await context.startShard(next);
  } catch (error) {
    release();
    throw error;
  }
  context.runs.push(moved);
  moved.done.finally(release);
  return {entries: await context.followShard(next, moved), placedCount: next.files.length,
    unplaceableCount: 0};
}

/**
 * Partition demonstrably unfinished files across eligible healthy peers and
 * execute each redistributed shard under per-host slot serialization.
 * @param {string[]} unreported
 * @param {string} sourceName
 * @param {string} reason
 * @param {Object} context
 * @return {Promise<{entries: Object[], redistributedCount: number, outstandingCount: number}>}
 */
async function runPeerRedistribution(unreported, sourceName, reason, context) {
  const plan = planPeerRedistribution(unreported, {
    machines: context.machines, unhealthy: context.unhealthy, costs: context.costs,
    fits: context.fits, jobsOn: context.jobsOn, queuedLoadByHost: context.queuedLoadByHost,
    setupMs: context.setupMs,
  });
  if (plan.unplaceable.length > 0) {
    context.write(`${PLACEMENT_TEXT.PREFIX}${sourceName}: ${plan.unplaceable.length}` +
      `${PLACEMENT_TEXT.UNREPORTED}${reason}${PLACEMENT_TEXT.NO_NEXT_HOST}`);
    context.leftover.push(...plan.unplaceable);
  }
  if (plan.shards.length === 0) {
    return {entries: [], redistributedCount: 0, outstandingCount: plan.unplaceable.length};
  }
  const outcomes = await Promise.all(
    plan.shards.map((next) => launchRedistributedShard(next, sourceName, reason, context)),
  );
  return {
    entries: outcomes.flatMap((one) => one.entries),
    redistributedCount: outcomes.reduce((sum, one) => sum + one.placedCount, 0),
    outstandingCount: plan.unplaceable.length +
      outcomes.reduce((sum, one) => sum + one.unplaceableCount, 0),
  };
}

function trackInitialRemoteShards(remote, started, context) {
  remote.forEach((shard, index) => {
    const done = started[index].done;
    context.activeByHost.set(shard.machine.name, done);
    adjustQueuedLoad(context.queuedLoadByHost, shard.machine.name, shard.loadMs);
    done.finally(() => {
      if (context.activeByHost.get(shard.machine.name) === done) {
        context.activeByHost.delete(shard.machine.name);
      }
      adjustQueuedLoad(context.queuedLoadByHost, shard.machine.name, -shard.loadMs);
    });
  });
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
function collectFailingFiles(failedRuns) {
  const failingFiles = new Set();
  for (const run of failedRuns) {
    for (const file of failingOrUnsettledFilesOfRun(run)) failingFiles.add(file);
  }
  return failingFiles;
}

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

function isClearingRun(run, failingFiles) {
  return run?.complete === true && run.exitStatus === 0 &&
    Array.isArray(run.planned) && run.planned.length > 0 &&
    run.planned.every((file) => failingFiles.has(file));
}

function buildPlacementContinuation(runs, planned, status) {
  if (status !== 0 || !Array.isArray(runs) || runs.length < 2) return null;
  const failedRuns = runs.filter((run) => run?.complete !== true || run.exitStatus !== 0);
  if (failedRuns.length === 0) return null;
  const failingFiles = collectFailingFiles(failedRuns);
  const later = failingFiles.size > 0 ?
    runs.filter((run) => isClearingRun(run, failingFiles)) : [];
  if (later.length === 0) return null;
  const laterIds = new Set(later.map((run) => run.runId));
  const prior = runs.filter((run) => !laterIds.has(run?.runId));
  const files = collectOutstandingFiles(prior, planned);
  if (files.length === 0) return null;
  const of = createHash(SHA256_ALGORITHM)
    .update(JSON.stringify({planned, priorRuns: prior.map((run) => run?.runId)}))
    .digest(HEX_DIGEST);
  return {
    of,
    files,
    rounds: [{
      trigger: CONTINUATION_EXPLICIT_TRIGGER,
      reason: CONTINUATION_EXPLICIT_REASON,
      runs: later.map((run) => run.runId),
    }],
  };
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
  adjustQueuedLoad,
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
  runPeerRedistribution,
  singleHostPlanRefusal,
  summarizeHostAccounting,
  trackInitialRemoteShards,
  withControllerThermalLaneCap,
};
