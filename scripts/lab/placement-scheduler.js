// Batch-aware, indivisible-file placement scheduler, offline simulator, and
// native Harnessd preflight checks for the Lagrange home-lab fleet.

const DEFAULT_MAX_FILES_PER_BATCH = 48;
const DEFAULT_WARM_SETUP_RATIO = 0.5;
const DEFAULT_UNKNOWN_FILE_MS = 10_000;
const DEFAULT_UNKNOWN_UNCERTAINTY = 1.5;
const ZERO = 0;
const ONE = 1;
const MIN_JOBS = 1;
const KIB = 1024;
const NATIVE_MAX_BUNDLE_KIB = 720;
const NATIVE_MAX_BUNDLE_BYTES = NATIVE_MAX_BUNDLE_KIB * KIB;
const PREFLIGHT_REASON = Object.freeze({
  BUNDLE_TOO_LARGE: 'bundle-exceeds-native-limit',
  MISSING_OBJECTS: 'missing-git-objects',
  NODE_INCOMPATIBLE: 'node-major-incompatible',
  TOOLS_MISSING: 'required-tools-missing',
  TELEMETRY_STALE: 'telemetry-stale',
});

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
  let parallelWorkMs = ZERO;
  let maxSingleFileMs = ZERO;
  for (const cost of batchCosts) {
    const speed = effectiveSpeedForCost(machine, cost);
    const singleMs = effectiveFileMs(cost, options) * speed;
    const jobs = Math.max(MIN_JOBS, jobsOn(machine, cost));
    parallelWorkMs += singleMs / jobs;
    if (singleMs > maxSingleFileMs) maxSingleFileMs = singleMs;
  }
  return Math.max(parallelWorkMs, maxSingleFileMs);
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
  if (fileCosts.length === ZERO) {
    return waitMs + resolveBatchSetupMs(machine, ZERO, coldSetupMs, resolvedWarm);
  }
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

function createShardState(machine, coldSetupMs, warmSetupMs) {
  const waitMs = machine.controller ? ZERO : (machine.waitMs ?? ZERO);
  return {
    machine,
    files: [],
    fileCosts: [],
    completedBatchesMs: waitMs,
    currentBatchCount: ZERO,
    currentBatchWorkMs: ZERO,
    currentBatchMaxMs: ZERO,
    batchIndex: ZERO,
    loadMs: waitMs + resolveBatchSetupMs(machine, ZERO, coldSetupMs, warmSetupMs),
  };
}

function projectShardFinishMs(state, cost, {
  jobsOn, coldSetupMs, warmSetupMs, maxFilesPerBatch, unknownFileMs, unknownUncertainty,
}) {
  const speed = effectiveSpeedForCost(state.machine, cost);
  const singleMs = effectiveFileMs(cost, {unknownFileMs, unknownUncertainty}) * speed;
  const jobs = Math.max(MIN_JOBS, jobsOn(state.machine, cost));
  const workDelta = singleMs / jobs;
  const startsNewBatch = !state.machine.controller &&
    state.currentBatchCount >= maxFilesPerBatch;
  if (!startsNewBatch) {
    const setup = resolveBatchSetupMs(state.machine, state.batchIndex, coldSetupMs, warmSetupMs);
    const nextWork = state.currentBatchWorkMs + workDelta;
    const nextMax = Math.max(state.currentBatchMaxMs, singleMs);
    return {
      startsNewBatch: false,
      nextWork,
      nextMax,
      finishMs: state.completedBatchesMs + setup + Math.max(nextWork, nextMax),
    };
  }
  const finishedSetup = resolveBatchSetupMs(
    state.machine, state.batchIndex, coldSetupMs, warmSetupMs,
  );
  const finishedBatchMs = finishedSetup +
    Math.max(state.currentBatchWorkMs, state.currentBatchMaxMs);
  const nextBatchSetup = resolveBatchSetupMs(
    state.machine, state.batchIndex + ONE, coldSetupMs, warmSetupMs,
  );
  const nextCompleted = state.completedBatchesMs + finishedBatchMs;
  return {
    startsNewBatch: true,
    nextCompleted,
    nextWork: workDelta,
    nextMax: singleMs,
    finishMs: nextCompleted + nextBatchSetup + Math.max(workDelta, singleMs),
  };
}

function commitShardAddition(state, cost, projection) {
  if (projection.startsNewBatch) {
    state.completedBatchesMs = projection.nextCompleted;
    state.batchIndex += ONE;
    state.currentBatchCount = ONE;
  } else {
    state.currentBatchCount += ONE;
  }
  state.currentBatchWorkMs = projection.nextWork;
  state.currentBatchMaxMs = projection.nextMax;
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

/**
 * Assign test files across candidate machines while pricing multi-batch setup
 * (cold first batch, warm subsequent batches), indivisible single-file lower
 * bounds, per-lane speeds, and unknown-file uncertainty during assignment.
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
  } = options;
  const resolvedWarm = resolveWarmSetupMs(coldSetupMs, warmSetupMs);
  const states = machines.map((machine) => createShardState(machine, coldSetupMs, resolvedWarm));
  const weight = (cost) => effectiveFileMs(cost, {unknownFileMs, unknownUncertainty}) /
    Math.max(MIN_JOBS, cost.jobs || MIN_JOBS);
  const ordered = [...costs].sort((left, right) =>
    weight(right) - weight(left) || (left.file < right.file ? -ONE : ONE));
  const params = {
    fits,
    jobsOn,
    coldSetupMs,
    warmSetupMs: resolvedWarm,
    maxFilesPerBatch,
    unknownFileMs,
    unknownUncertainty,
  };
  const refused = [];
  for (const cost of ordered) {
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
    loadMs: state.loadMs,
  }));
  return {shards, refused};
}

function simulateExactBatchWallMs(machine, batchCosts, jobsOn, options) {
  if (batchCosts.length === ZERO) return ZERO;
  const durations = batchCosts
    .map((cost) => ({
      ms: effectiveFileMs(cost, options) * effectiveSpeedForCost(machine, cost),
      jobs: Math.max(MIN_JOBS, jobsOn(machine, cost)),
    }))
    .sort((left, right) => right.ms - left.ms);
  let maxParallelJobs = MIN_JOBS;
  for (const item of durations) {
    if (item.jobs > maxParallelJobs) maxParallelJobs = item.jobs;
  }
  const slots = new Array(maxParallelJobs).fill(ZERO);
  let serialTailMs = ZERO;
  for (const item of durations) {
    if (item.jobs === ONE) {
      serialTailMs += item.ms;
      continue;
    }
    let minIndex = ZERO;
    for (let idx = ONE; idx < slots.length; idx += ONE) {
      if (slots[idx] < slots[minIndex]) minIndex = idx;
    }
    slots[minIndex] += item.ms;
  }
  return Math.max(ZERO, ...slots) + serialTailMs;
}

/**
 * Simulate actual LPT execution makespan for an assignment produced by either
 * the legacy or batch-aware policy, pricing cold/warm setup, waitMs, serial
 * boundaries, and exact indivisible file durations.
 * @param {Array<Object>} shards
 * @param {Map<string, Object>} costByFile
 * @param {Object} options
 * @return {{predictedMakespanMs: number, actualMakespanMs: number, perHost: Array<Object>}}
 */
function simulateAssignedShards(shards, costByFile, options) {
  const {
    jobsOn,
    coldSetupMs = ZERO,
    warmSetupMs,
    maxFilesPerBatch = DEFAULT_MAX_FILES_PER_BATCH,
  } = options;
  const resolvedWarm = resolveWarmSetupMs(coldSetupMs, warmSetupMs);
  const perHost = [];
  let predictedMakespanMs = ZERO;
  let actualMakespanMs = ZERO;
  for (const shard of shards) {
    const machine = shard.machine;
    const waitMs = machine.controller ? ZERO : (machine.waitMs ?? ZERO);
    let actualMs = waitMs;
    const batches = machine.controller ?
      [shard.files] :
      splitIntoBatches(shard.files, maxFilesPerBatch);
    for (let b = ZERO; b < batches.length; b += ONE) {
      const batchCosts = batches[b].map(
        (file) => costByFile.get(file) ?? {file, jobs: ONE, unknown: true},
      );
      actualMs += resolveBatchSetupMs(machine, b, coldSetupMs, resolvedWarm);
      actualMs += simulateExactBatchWallMs(machine, batchCosts, jobsOn, options);
    }
    if (shard.loadMs > predictedMakespanMs) predictedMakespanMs = shard.loadMs;
    if (actualMs > actualMakespanMs) actualMakespanMs = actualMs;
    perHost.push({
      name: machine.name,
      fileCount: shard.files.length,
      batchCount: batches.length,
      predictedMs: Math.round(shard.loadMs),
      actualMs: Math.round(actualMs),
    });
  }
  return {predictedMakespanMs, actualMakespanMs, perHost};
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
]);

/**
 * Preflight a native Harnessd shard before dispatch: check bundle size against
 * the 720 KiB native transport cap, Git object reachability, toolchain
 * readiness, and telemetry freshness.
 * @param {Object} input
 * @return {{ok: boolean, reasons: string[]}}
 */
function preflightNativeShard(input = {}) {
  const bundleBytes = input.bundleBytes ?? ZERO;
  const maxBundleBytes = input.maxBundleBytes ?? NATIVE_MAX_BUNDLE_BYTES;
  const invalidSize = !Number.isFinite(bundleBytes) || bundleBytes < ZERO ||
    bundleBytes > maxBundleBytes;
  const checks = invalidSize ? [PREFLIGHT_REASON.BUNDLE_TOO_LARGE] : [];
  for (const [flag, reason] of PREFLIGHT_FLAG_CHECKS) {
    if (input[flag] === false) checks.push(reason);
  }
  return {ok: checks.length === ZERO, reasons: checks};
}

export {
  DEFAULT_MAX_FILES_PER_BATCH,
  DEFAULT_UNKNOWN_FILE_MS,
  DEFAULT_UNKNOWN_UNCERTAINTY,
  NATIVE_MAX_BUNDLE_BYTES,
  PREFLIGHT_REASON,
  assignShardsBySchedule,
  effectiveFileMs,
  effectiveSpeedForCost,
  estimateShardWallMs,
  preflightNativeShard,
  simulateAssignedShards,
};
