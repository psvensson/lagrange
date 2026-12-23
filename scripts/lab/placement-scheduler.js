// Batch-aware, indivisible-file placement scheduler, offline simulator, and
// native Harnessd preflight checks for the Lagrange home-lab fleet.

const DEFAULT_MAX_FILES_PER_BATCH = 48;
const DEFAULT_WARM_SETUP_RATIO = 0.5;
const DEFAULT_UNKNOWN_FILE_MS = 10_000;
const DEFAULT_UNKNOWN_UNCERTAINTY = 1.5;
const DEFAULT_MAX_TELEMETRY_AGE_MS = 5 * 60 * 1000;
const ZERO = 0;
const ONE = 1;
const MIN_JOBS = 1;
const KIB = 1024;
const NATIVE_MAX_BUNDLE_KIB = 720;
const NATIVE_MAX_BUNDLE_BYTES = NATIVE_MAX_BUNDLE_KIB * KIB;
const DERIVED_LANE_SERIAL = 'serial';
const DERIVED_LANE_JOBS_PREFIX = 'jobs-';
const PREFLIGHT_REASON = Object.freeze({
  BUNDLE_TOO_LARGE: 'bundle-exceeds-native-limit',
  MISSING_OBJECTS: 'missing-git-objects',
  NODE_INCOMPATIBLE: 'node-major-incompatible',
  TOOLS_MISSING: 'required-tools-missing',
  TELEMETRY_STALE: 'telemetry-stale',
  IDENTITY_INVALID: 'host-identity-invalid',
});

function laneKeyOf(cost) {
  if (typeof cost?.lane === 'string' && cost.lane.length > ZERO) return cost.lane;
  const jobs = Math.max(MIN_JOBS, cost?.jobs || MIN_JOBS);
  return jobs === ONE ? DERIVED_LANE_SERIAL : `${DERIVED_LANE_JOBS_PREFIX}${jobs}`;
}

/**
 * Expand planned lanes into lane-annotated cost entries for scheduling and
 * wall-clock estimation so assignment, cutoff, and replay share one model.
 * @param {Array<Object>} lanes
 * @param {Map<string, Object>} costByFile
 * @return {Array<Object>}
 */
function costsForPlannedLanes(lanes, costByFile) {
  return lanes.flatMap((lane) => lane.files.map((file) => {
    const found = costByFile.get(file);
    const laneName = found?.lane ?? lane.resourceClass ?? lane.name;
    return found ?
      {...found, lane: laneName, jobs: found.jobs ?? lane.jobs} :
      {file, lane: laneName, jobs: lane.jobs, unknown: true};
  }));
}

function effectiveSpeedForCost(machine, cost) {
  const laneSpeed = cost?.lane && machine?.laneSpeeds ? machine.laneSpeeds[cost.lane] : null;
  if (Number.isFinite(laneSpeed) && laneSpeed > ZERO) return laneSpeed;
  return Number.isFinite(machine?.speed) && machine.speed > ZERO ? machine.speed : ONE;
}

function effectiveFileMs(cost, {
  unknownFileMs = DEFAULT_UNKNOWN_FILE_MS,
  unknownUncertainty = DEFAULT_UNKNOWN_UNCERTAINTY,
} = {}) {
  const isUnknown = cost?.unknown === true || cost?.ms === undefined || cost?.ms === null;
  if (isUnknown) return unknownFileMs * unknownUncertainty;
  return Number.isFinite(cost.ms) && cost.ms >= ZERO ? cost.ms : unknownFileMs * unknownUncertainty;
}

function resolvedFileMsOnMachine(machine, cost, options) {
  if (typeof options?.costOn === 'function') {
    const measured = options.costOn(machine, cost);
    if (Number.isFinite(measured) && measured > ZERO) return measured;
  }
  return effectiveFileMs(cost, options) * effectiveSpeedForCost(machine, cost);
}

function resolveBatchSetupMs(machine, batchIndex, coldSetupMs, warmSetupMs) {
  if (machine.controller) return ZERO;
  if (batchIndex === ZERO && !machine.warmRepo) return coldSetupMs;
  return warmSetupMs;
}

function resolveWarmSetupMs(coldSetupMs, warmSetupMs) {
  if (Number.isFinite(warmSetupMs) && warmSetupMs >= ZERO) return warmSetupMs;
  return Math.round(coldSetupMs * DEFAULT_WARM_SETUP_RATIO);
}

function batchWallMs(machine, batchCosts, jobsOn, options) {
  const byLane = new Map();
  for (const cost of batchCosts) {
    const key = laneKeyOf(cost);
    const singleMs = resolvedFileMsOnMachine(machine, cost, options);
    const jobs = Math.max(MIN_JOBS, jobsOn(machine, cost));
    const entry = byLane.get(key) ?? {workMs: ZERO, maxSingleMs: ZERO};
    entry.workMs += singleMs / jobs;
    if (singleMs > entry.maxSingleMs) entry.maxSingleMs = singleMs;
    byLane.set(key, entry);
  }
  let totalMs = ZERO;
  for (const entry of byLane.values()) {
    totalMs += Math.max(entry.workMs, entry.maxSingleMs);
  }
  return totalMs;
}

/**
 * Estimate wall-clock finish time for a single host's assigned files, pricing
 * waitMs, cold/warm per-batch setup, parallel lane work, and the slowest
 * indivisible file per batch.
 * @param {Object} machine
 * @param {Array<Object>} fileCosts
 * @param {Object} options
 * @return {number}
 */
function estimateShardWallMs(machine, fileCosts, options) {
  const {
    jobsOn,
    coldSetupMs = ZERO,
    warmSetupMs,
    maxFilesPerBatch = DEFAULT_MAX_FILES_PER_BATCH,
  } = options;
  const resolvedWarm = resolveWarmSetupMs(coldSetupMs, warmSetupMs);
  const waitMs = machine.controller ? ZERO : (machine.waitMs ?? ZERO);
  if (fileCosts.length === ZERO) return ZERO;
  if (machine.controller) {
    return batchWallMs(machine, fileCosts, jobsOn, options);
  }
  let totalMs = waitMs;
  let batchIndex = ZERO;
  for (let offset = ZERO; offset < fileCosts.length; offset += maxFilesPerBatch) {
    const slice = fileCosts.slice(offset, offset + maxFilesPerBatch);
    totalMs += resolveBatchSetupMs(machine, batchIndex, coldSetupMs, resolvedWarm);
    totalMs += batchWallMs(machine, slice, jobsOn, options);
    batchIndex += ONE;
  }
  return totalMs;
}

function createShardState(machine) {
  const waitMs = machine.controller ? ZERO : (machine.waitMs ?? ZERO);
  return {
    machine,
    files: [],
    fileCosts: [],
    completedBatchesMs: waitMs,
    currentBatchCount: ZERO,
    currentBatchLanes: new Map(),
    currentBatchWallMs: ZERO,
    batchIndex: ZERO,
    loadMs: ZERO,
  };
}

function projectShardFinishMs(state, cost, {
  jobsOn, coldSetupMs, warmSetupMs, maxFilesPerBatch, unknownFileMs, unknownUncertainty, costOn,
}) {
  const laneKey = laneKeyOf(cost);
  const singleMs = resolvedFileMsOnMachine(
    state.machine, cost, {unknownFileMs, unknownUncertainty, costOn},
  );
  const jobs = Math.max(MIN_JOBS, jobsOn(state.machine, cost));
  const workDelta = singleMs / jobs;
  const startsNewBatch = !state.machine.controller &&
    state.currentBatchCount >= maxFilesPerBatch;
  if (!startsNewBatch) {
    const setup = resolveBatchSetupMs(state.machine, state.batchIndex, coldSetupMs, warmSetupMs);
    const prev = state.currentBatchLanes.get(laneKey) ?? {workMs: ZERO, maxSingleMs: ZERO};
    const prevWall = Math.max(prev.workMs, prev.maxSingleMs);
    const nextLaneWork = prev.workMs + workDelta;
    const nextLaneMax = Math.max(prev.maxSingleMs, singleMs);
    const nextBatchWall = state.currentBatchWallMs - prevWall +
      Math.max(nextLaneWork, nextLaneMax);
    return {
      startsNewBatch: false,
      laneKey,
      nextLaneWork,
      nextLaneMax,
      nextBatchWall,
      finishMs: state.completedBatchesMs + setup + nextBatchWall,
    };
  }
  const finishedSetup = resolveBatchSetupMs(
    state.machine, state.batchIndex, coldSetupMs, warmSetupMs,
  );
  const nextCompleted = state.completedBatchesMs + finishedSetup + state.currentBatchWallMs;
  const nextBatchSetup = resolveBatchSetupMs(
    state.machine, state.batchIndex + ONE, coldSetupMs, warmSetupMs,
  );
  const nextBatchWall = Math.max(workDelta, singleMs);
  return {
    startsNewBatch: true,
    laneKey,
    nextCompleted,
    nextLaneWork: workDelta,
    nextLaneMax: singleMs,
    nextBatchWall,
    finishMs: nextCompleted + nextBatchSetup + nextBatchWall,
  };
}

function commitShardAddition(state, cost, projection) {
  if (projection.startsNewBatch) {
    state.completedBatchesMs = projection.nextCompleted;
    state.batchIndex += ONE;
    state.currentBatchCount = ONE;
    state.currentBatchLanes = new Map();
  } else {
    state.currentBatchCount += ONE;
  }
  state.currentBatchLanes.set(projection.laneKey, {
    workMs: projection.nextLaneWork,
    maxSingleMs: projection.nextLaneMax,
  });
  state.currentBatchWallMs = projection.nextBatchWall;
  state.files.push(cost.file);
  state.fileCosts.push(cost);
  state.loadMs = projection.finishMs;
}

function pickBestScheduledShard(states, cost, params) {
  let best = null;
  let bestProjection = null;
  for (const state of states) {
    if (!params.fits(state.machine, cost)) continue;
    const projection = projectShardFinishMs(state, cost, params);
    const tier = state.machine.tier || ZERO;
    const bestTier = best ? (best.machine.tier || ZERO) : ZERO;
    const betterTier = !best || tier < bestTier;
    const betterFinish = Boolean(bestProjection) && tier === bestTier &&
      projection.finishMs < bestProjection.finishMs;
    if (betterTier || betterFinish) {
      best = state;
      bestProjection = projection;
    }
  }
  return {best, bestProjection};
}

function memoizeByMachineFile(fn) {
  if (typeof fn !== 'function') return null;
  const byMachine = new Map();
  return (machine, cost) => {
    let byFile = byMachine.get(machine);
    if (!byFile) {
      byFile = new Map();
      byMachine.set(machine, byFile);
    }
    if (byFile.has(cost.file)) return byFile.get(cost.file);
    const value = fn(machine, cost);
    byFile.set(cost.file, value);
    return value;
  };
}

function machineWorkEstimate(machine, cost, params) {
  const measured = params.costOn(machine, cost);
  const hit = Number.isFinite(measured) && measured > ZERO;
  const singleMs = hit ? measured :
    effectiveFileMs(cost, params) * effectiveSpeedForCost(machine, cost);
  return {hit, perJob: singleMs / Math.max(MIN_JOBS, params.jobsOn(machine, cost))};
}

function schedulingWeight(cost, machines, params) {
  if (typeof params.costOn === 'function') {
    let hasMeasured = false;
    let bestWork = null;
    for (const machine of machines) {
      if (!params.fits(machine, cost)) continue;
      const {hit, perJob} = machineWorkEstimate(machine, cost, params);
      if (hit) hasMeasured = true;
      if (bestWork === null || perJob < bestWork) bestWork = perJob;
    }
    if (hasMeasured && bestWork !== null) return bestWork;
  }
  return effectiveFileMs(cost, params) / Math.max(MIN_JOBS, cost.jobs || MIN_JOBS);
}

function countEligibleMachines(cost, machines, fits) {
  let count = ZERO;
  for (const machine of machines) {
    if (fits(machine, cost)) count += ONE;
  }
  return count;
}

function compareWeightedCosts(left, right) {
  if (left.eligibleCount !== right.eligibleCount) {
    return left.eligibleCount - right.eligibleCount;
  }
  if (right.weight !== left.weight) return right.weight - left.weight;
  return left.cost.file < right.cost.file ? -ONE : (left.cost.file > right.cost.file ? ONE : ZERO);
}

/**
 * Assign test files across candidate machines while pricing multi-batch setup
 * (cold first batch, warm subsequent batches), indivisible single-file lower
 * bounds, per-lane speeds, scarce-first eligibility ordering, and unknown-file
 * uncertainty during assignment.
 * @param {Array<Object>} costs
 * @param {Array<Object>} machines
 * @param {Object} options
 * @return {{shards: Array<Object>, refused: Array<Object>}}
 */
function assignShardsBySchedule(costs, machines, options) {
  const {
    fits,
    jobsOn,
    coldSetupMs = ZERO,
    warmSetupMs,
    maxFilesPerBatch = DEFAULT_MAX_FILES_PER_BATCH,
    unknownFileMs = DEFAULT_UNKNOWN_FILE_MS,
    unknownUncertainty = DEFAULT_UNKNOWN_UNCERTAINTY,
    costOn,
  } = options;
  const resolvedWarm = resolveWarmSetupMs(coldSetupMs, warmSetupMs);
  const states = machines.map((machine) => createShardState(machine));
  const cachedCostOn = memoizeByMachineFile(costOn);
  const cachedFits = memoizeByMachineFile(fits) ?? fits;
  const params = {
    fits: cachedFits,
    jobsOn,
    coldSetupMs,
    warmSetupMs: resolvedWarm,
    maxFilesPerBatch,
    unknownFileMs,
    unknownUncertainty,
    costOn: cachedCostOn,
  };
  const weighted = costs.map((cost) => ({
    cost,
    eligibleCount: countEligibleMachines(cost, machines, cachedFits),
    weight: schedulingWeight(cost, machines, params),
  }));
  weighted.sort(compareWeightedCosts);
  const refused = [];
  for (const {cost} of weighted) {
    const {best, bestProjection} = pickBestScheduledShard(states, cost, params);
    if (!best) {
      refused.push(cost);
      continue;
    }
    commitShardAddition(best, cost, bestProjection);
  }
  const shards = states.map((state) => ({
    machine: state.machine,
    files: state.files,
    loadMs: state.files.length === ZERO ? ZERO : state.loadMs,
  }));
  return {shards, refused};
}

function simulateLaneWallMs(items) {
  if (items.length === ZERO) return ZERO;
  let maxJobs = MIN_JOBS;
  for (const item of items) {
    if (item.jobs > maxJobs) maxJobs = item.jobs;
  }
  if (maxJobs === ONE) {
    let total = ZERO;
    for (const item of items) total += item.ms;
    return total;
  }
  const slots = new Array(maxJobs).fill(ZERO);
  for (const item of items) {
    const cap = Math.min(slots.length, item.jobs);
    let minIndex = ZERO;
    for (let idx = ONE; idx < cap; idx += ONE) {
      if (slots[idx] < slots[minIndex]) minIndex = idx;
    }
    slots[minIndex] += item.ms;
  }
  return Math.max(ZERO, ...slots);
}

function simulateExactBatchWallMs(machine, batchCosts, options, {preserveLaneOrder = false} = {}) {
  if (batchCosts.length === ZERO) return ZERO;
  const {jobsOn} = options;
  const byLane = new Map();
  for (const cost of batchCosts) {
    const key = laneKeyOf(cost);
    const list = byLane.get(key) ?? [];
    list.push({
      ms: resolvedFileMsOnMachine(machine, cost, options),
      jobs: Math.max(MIN_JOBS, jobsOn(machine, cost)),
    });
    byLane.set(key, list);
  }
  let totalMs = ZERO;
  for (const items of byLane.values()) {
    if (!preserveLaneOrder) items.sort((left, right) => right.ms - left.ms);
    totalMs += simulateLaneWallMs(items);
  }
  return totalMs;
}

/**
 * Simulate lane-sequential LPT execution makespan for an assignment produced by
 * either the legacy or batch-aware policy, pricing cold/warm setup, waitMs,
 * per-lane sequential boundaries, and exact indivisible file durations.
 * @param {Array<Object>} shards
 * @param {Map<string, Object>} costByFile
 * @param {Object} options
 * @return {{predictedMakespanMs: number, simulatedMakespanMs: number, perHost: Array<Object>}}
 */
function simulateAssignedShards(shards, costByFile, options) {
  const {
    coldSetupMs = ZERO,
    warmSetupMs,
    maxFilesPerBatch = DEFAULT_MAX_FILES_PER_BATCH,
  } = options;
  const resolvedWarm = resolveWarmSetupMs(coldSetupMs, warmSetupMs);
  const perHost = [];
  let predictedMakespanMs = ZERO;
  let simulatedMakespanMs = ZERO;
  for (const shard of shards) {
    const machine = shard.machine;
    if (shard.files.length === ZERO) {
      perHost.push({
        name: machine.name,
        fileCount: ZERO,
        batchCount: ZERO,
        predictedMs: ZERO,
        simulatedMs: ZERO,
      });
      continue;
    }
    const waitMs = machine.controller ? ZERO : (machine.waitMs ?? ZERO);
    let simulatedMs = waitMs;
    const batches = machine.controller ?
      [shard.files] :
      splitIntoBatches(shard.files, maxFilesPerBatch);
    for (let b = ZERO; b < batches.length; b += ONE) {
      const batchCosts = batches[b].map(
        (file) => costByFile.get(file) ?? {file, jobs: ONE, unknown: true},
      );
      simulatedMs += resolveBatchSetupMs(machine, b, coldSetupMs, resolvedWarm);
      simulatedMs += simulateExactBatchWallMs(machine, batchCosts, options);
    }
    if (shard.loadMs > predictedMakespanMs) predictedMakespanMs = shard.loadMs;
    if (simulatedMs > simulatedMakespanMs) simulatedMakespanMs = simulatedMs;
    perHost.push({
      name: machine.name,
      fileCount: shard.files.length,
      batchCount: batches.length,
      predictedMs: Math.round(shard.loadMs),
      simulatedMs: Math.round(simulatedMs),
    });
  }
  return {predictedMakespanMs, simulatedMakespanMs, perHost};
}

// The divided-work estimate can hide an extra wave of indivisible files.
// Compare the placed lower bound with the local lane simulation before
// dropping a remote plan that the controller is fit and equipped to run.
function controllerCanMatchPlacement(
  controller, shards, costs, {fits, jobsOn, aloneMs, costOn},
) {
  const placedMs = Math.max(...shards.map((shard) => shard.loadMs));
  const controllerBoundMs = typeof costOn === 'function' ?
    estimateShardWallMs(controller, costs, {jobsOn, costOn}) :
    aloneMs;
  if (controller.tier || placedMs < controllerBoundMs ||
      !costs.every((cost) => fits(controller, cost))) {
    return false;
  }
  // The classified plan already orders its lanes, including red and untimed files first.
  const localMs = simulateExactBatchWallMs(
    controller, costs, {jobsOn, costOn}, {preserveLaneOrder: true},
  );
  return localMs <= placedMs;
}

function splitIntoBatches(files, maxFilesPerBatch) {
  const batches = [];
  for (let offset = ZERO; offset < files.length; offset += maxFilesPerBatch) {
    batches.push(files.slice(offset, offset + maxFilesPerBatch));
  }
  return batches;
}

const PREFLIGHT_FLAG_CHECKS = Object.freeze([
  ['shaReachable', PREFLIGHT_REASON.MISSING_OBJECTS],
  ['nodeMajorCompatible', PREFLIGHT_REASON.NODE_INCOMPATIBLE],
  ['hasRequiredTools', PREFLIGHT_REASON.TOOLS_MISSING],
  ['telemetryFresh', PREFLIGHT_REASON.TELEMETRY_STALE],
  ['identityValid', PREFLIGHT_REASON.IDENTITY_INVALID],
]);

/**
 * Preflight a native Harnessd shard before dispatch: fail closed unless bundle
 * size is within the 720 KiB native transport cap and every required readiness
 * fact (Git objects, Node version compatibility, tools, telemetry freshness,
 * and host identity) is explicitly verified true.
 * @param {Object} input
 * @return {{ok: boolean, reasons: string[]}}
 */
function preflightNativeShard(input) {
  const record = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  const bundleBytes = record ? record.bundleBytes : Number.NaN;
  const maxBundleBytes = record?.maxBundleBytes ?? NATIVE_MAX_BUNDLE_BYTES;
  const validBound = Number.isFinite(maxBundleBytes) && maxBundleBytes >= ZERO;
  const validSize = validBound && Number.isFinite(bundleBytes) &&
    bundleBytes >= ZERO && bundleBytes <= maxBundleBytes;
  const checks = validSize ? [] : [PREFLIGHT_REASON.BUNDLE_TOO_LARGE];
  for (const [flag, reason] of PREFLIGHT_FLAG_CHECKS) {
    if (record?.[flag] !== true) checks.push(reason);
  }
  return {ok: checks.length === ZERO, reasons: checks};
}

export {
  DEFAULT_MAX_FILES_PER_BATCH,
  DEFAULT_MAX_TELEMETRY_AGE_MS,
  DEFAULT_UNKNOWN_FILE_MS,
  DEFAULT_UNKNOWN_UNCERTAINTY,
  NATIVE_MAX_BUNDLE_BYTES,
  PREFLIGHT_REASON,
  assignShardsBySchedule,
  controllerCanMatchPlacement,
  costsForPlannedLanes,
  effectiveFileMs,
  effectiveSpeedForCost,
  estimateShardWallMs,
  preflightNativeShard,
  simulateAssignedShards,
};
