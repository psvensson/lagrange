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
  NO_NEXT_HOST: ', and no ready lab host is left', DEADLINE: 'deadline', INTERRUPTED: 'interrupted',
});

const PLACEMENT_ENV_TEXT = Object.freeze({
  LOCAL_OVERRIDE: 'LAGRANGE_PLACEMENT=local is set for a large batch',
  REFUSAL_PREFIX: 'placement: refused single-host execution of large batch',
  REMEDIATION: 'distribute across the home-lab fleet (check \'node scripts/lab.js fleet\', ' +
    `commit dirty changes, or pass ${ALLOW_SINGLE_HOST_ENV}=1 to override explicitly)`,
  LEFTOVER_REFUSED: 'mid-run remote failures left a large unproved batch with no healthy lab host',
  CENSUS_REFUSED: 'fallback-branch-census: refused unsharded single-host collection of lane ',
  CENSUS_REMEDIATION: 'shard across the home-lab fleet with --command (or pass ' +
    `${ALLOW_SINGLE_HOST_ENV}=1 to override explicitly)`,
  LAB_TEST_REFUSED: 'lab test: refused single-host execution of large batch without --split',
});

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

/**
 * Pick the fastest healthy lab host (not previously refused in this run) that
 * fits every unproved file. Unlike a `tried` set that blocks every initially
 * assigned host, excluding only `unhealthy` hosts allows healthy peers to pick
 * up shards from a thermally aborted or busy host instead of dumping onto the
 * controller.
 * @param {string[]} files
 * @param {{machines: Object[], unhealthy: Set<string>, costs: Object[],
 *   fits: Function, bySpeed: Function, setupMs: number}} context
 * @return {{machine: Object, files: string[], loadMs: number}|null}
 */
function nextHealthyHostFor(files, {machines, unhealthy, costs, fits, bySpeed, setupMs}) {
  const priced = costs.filter((cost) => files.includes(cost.file));
  const machine = machines
    .filter((one) => !unhealthy.has(one.name))
    .sort(bySpeed)
    .find((one) => priced.every((cost) => fits(one, cost)));
  if (!machine) return null;
  return {
    machine,
    files,
    loadMs: setupMs + priced.reduce((sum, cost) => sum + cost.ms / cost.jobs, 0) * machine.speed,
  };
}

/**
 * Reserve a peer host slot synchronously so multiple failing shards targeting
 * the same healthy peer serialize cleanly without machine.lock self-contention.
 * @param {string[]} unreported
 * @param {{machines: Object[], unhealthy: Set<string>, activeByHost?: Map,
 *   costs: Object[], fits: Function, bySpeed: Function, setupMs: number}} context
 * @return {Promise<{next: Object, slot: Promise, releaseSlot: Function}|null>}
 */
async function acquirePeerHostSlot(unreported, context) {
  for (;;) {
    const next = nextHealthyHostFor(unreported, context);
    if (!next) return null;
    const host = next.machine.name;
    const active = context.activeByHost?.get(host);
    if (active) {
      await active.catch(() => {});
      if (context.activeByHost.get(host) === active) context.activeByHost.delete(host);
      continue;
    }
    let releaseSlot;
    const slot = new Promise((resolve) => {
      releaseSlot = resolve;
    });
    context.activeByHost?.set(host, slot);
    return {next, slot, releaseSlot};
  }
}

export {
  ALLOW_SINGLE_HOST_ENV,
  CONTROLLER_RESERVE_MIN_HOSTS,
  CONTROLLER_THERMAL_LANE_CAP,
  LARGE_BATCH_MIN_FILES,
  PLACEMENT_CHILD_ENV,
  PLACEMENT_CHILD_VALUE,
  PLACEMENT_ENV_TEXT,
  PLACEMENT_TEXT,
  SINGLE_HOST_REFUSAL_EXIT,
  acquirePeerHostSlot,
  assertShardedCensusAllowed,
  assertSingleHostLabTestAllowed,
  effectiveControllerAloneMs,
  formatLeftoverSingleHostRefusal,
  formatSingleHostRefusal,
  isLargeTestBatch,
  isPlacementChild,
  isSingleHostAllowed,
  nextHealthyHostFor,
  placeAcrossFleetWithReserve,
  resolveControllerThermalCap,
  withControllerThermalLaneCap,
};
