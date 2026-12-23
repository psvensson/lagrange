// Feed one batch at a time to each machine in the existing cost plan.
// Starting a remote batch also pays for checkout and graph preparation.
import fs from 'node:fs';
import path from 'node:path';

import {measuredAbort} from '../test-execution-thermal.js';
import {
  PRIMARY_CLASS_BOOTSTRAP,
  PRIMARY_CLASS_CONVERGENCE_PROBE,
  PRIMARY_CLASS_INTEGRATION,
  derivePrimaryClasses,
} from '../checks/test-primary-classification.js';
import {deriveResourceClasses} from '../checks/test-resource-classification.js';
import {
  REQUIRES_DOCKER,
  RESOURCE_CLASS_EXCLUSIVE,
  RESOURCE_CLASS_JOBS,
  RESOURCE_CLASS_ORDINARY,
} from '../checks/test-resource-classification-constants.js';
import {
  deriveTestRequirements,
  unmetRequirements,
  unplaceableRefusals,
} from '../checks/test-resource-classification-requirements.js';
import {THERMAL_REFUSAL_EXIT, THERMAL_SOURCE} from '../checks/wait-for-thermal-headroom.js';
import {
  DOCKER_UNAVAILABLE_REASON,
  EXCLUDED_FLEET_HOSTS,
  PRIVATE_TMP_CAPABILITY,
  allowUnmeasurableWorkers,
} from './fleet-policy.js';
import {
  DEFAULT_MAX_FILES_PER_BATCH,
  DEFAULT_UNKNOWN_FILE_MS,
  assignShardsBySchedule,
  effectiveFileMs,
  effectiveSpeedForCost,
  estimateShardWallMs,
} from './placement-scheduler.js';
import {remoteWorkerJobsCap} from './process.js';

const MAX_FILES = DEFAULT_MAX_FILES_PER_BATCH;
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
const DEFAULT_PLACEMENT_FILE_FIT_MS = 5 * MS_PER_MINUTE;
const FLEET_PLACEMENT_FILE_FIT_MS = 15 * MS_PER_MINUTE;
const DEFAULT_REMOTE_SETUP_MS = 30 * MS_PER_SECOND;
const WARM_SETUP_RATIO = 0.5;
const DEFAULT_CONTROLLER_CPU_MS = 162;
const FACTOR_STEPS = 10;
const TIMING_CONTROLLER_CAPABILITY = 'controller-timing';
const AVOIDED_ALL_CAPABILITY = 'avoid';
const KIB_PER_GIB = 1024 * 1024;
const MEM_BASELINE_GIB = 8;
const MIN_MEM_FACTOR = 0.5;
const MAX_MEM_FACTOR = 4;
const DEFAULT_WORKER_CPU_MS = 500;
const MILLIDEGREES_PER_C = 1000;
const THERMAL_CPU_COOL_C = 48;
const THERMAL_CPU_MODERATE_C = 60;
const THERMAL_CPU_HOT_C = 68;
const THERMAL_TIER = Object.freeze({
  COOL: 0,
  MODERATE: 1,
  WARM: 2,
  HOT: 3,
  UNKNOWN: 1,
});
const DEFAULT_FALLBACK_JOBS = 2;
const LANE_BOOTSTRAP = 'bootstrap';
const BOOTSTRAP_LANE_JOBS = 2;
const UTF8 = 'utf8';
const NEWLINE = '\n';
const GIT_FILE = '.git';
const GIT_DIR_PREFIX = 'gitdir: ';
const GIT_COMMON_FILE = 'commondir';
const LAST_RESULTS_DIR = '.tap/test-results';
const LAST_RESULT_EXT = '.tap';
const LAST_RESULT_TIME_MARKER = '\n# time=';
const LAST_RESULT_TIME_RE = /^# time=(\d+(?:\.\d+)?)ms$/mu;
const LAST_RESULT_RED_RE = /^not ok /mu;
const LAST_RESULT_GREEN_RE = /^ok /mu;
const EXCLUDED_HOST_SET = Object.freeze(new Set(EXCLUDED_FLEET_HOSTS));
const SERIAL_PRIMARY_SET = Object.freeze(new Set([
  PRIMARY_CLASS_CONVERGENCE_PROBE,
  PRIMARY_CLASS_INTEGRATION,
]));
const REFUSAL_REASON_MAP = Object.freeze({
  [REQUIRES_DOCKER]: DOCKER_UNAVAILABLE_REASON,
  [PRIVATE_TMP_CAPABILITY]: `unmet capability: ${PRIVATE_TMP_CAPABILITY}`,
});
const EXCLUDE_REASON = Object.freeze({
  NONE: 'none',
  POLICY: 'excluded-by-fleet-policy',
  NO_SSH: 'missing-ssh-endpoint',
  NO_CAPABILITY: 'no-observed-capability',
  UNMEASURABLE: 'thermal-unmeasurable',
});
const STARTED = /^(?:placement-pid=|__lagrange_exec_report__:)/mu;
const POLLED = /^thermal: thermal-headroom-exhausted - still over the hold threshold after /u;

function refusedForHeat(outcome, lines, started) {
  return outcome.status === THERMAL_REFUSAL_EXIT && !outcome.reason &&
    lines.some((line) => measuredAbort(line) || (!started && POLLED.test(line)));
}

function workerStarted(outcome, reported) {
  return reported || STARTED.test(outcome.log);
}

async function finishLocally(files, run, cancelled) {
  for (let at = 0; at < files.length && !cancelled(); at += MAX_FILES) {
    if (!await run(files.slice(at, at + MAX_FILES))) return;
  }
}

const NEEDS_PRIVATE_TMP_OWNERSHIP = new Set([
  // Needs owned private /tmp (verified via capability.privateTmpOwnership on isolated workers).
  'test/scripts/proof-authority.test.js',
]);

const TIMING_SENSITIVE_CONTROLLER = new Set([
  // Wall-clock and progress controls which failed under paced remote runs.
  'test/partition/partition-cdc-owed-admission-native.test.js',
  'test/partition/learner-promoted-pending-admission-settlement.test.js',
  'test/node/lost-joiner-write-pause-bounded.test.js',
  'test/partition/participant-release-protocol.test.js',
]);

function needsPrivateTmpOwnership(file) {
  return NEEDS_PRIVATE_TMP_OWNERSHIP.has(file);
}

function needsTimingController(file) {
  return TIMING_SENSITIVE_CONTROLLER.has(file);
}

function needsController(file) {
  return NEEDS_PRIVATE_TMP_OWNERSHIP.has(file) || TIMING_SENSITIVE_CONTROLLER.has(file);
}

function annotatePlacementCost(cost) {
  if (NEEDS_PRIVATE_TMP_OWNERSHIP.has(cost.file)) {
    return {...cost, needsPrivateTmpOwnership: true};
  }
  if (TIMING_SENSITIVE_CONTROLLER.has(cost.file)) {
    return {...cost, controllerOnly: true};
  }
  return cost;
}

function machineJobsOn(machine, cost) {
  const cap = machine.controller ? null : remoteWorkerJobsCap(machine);
  return cap === null ? cost.jobs : Math.min(cost.jobs, cap);
}

function machineFitsCost(machine, cost, maxFileFitMs = DEFAULT_PLACEMENT_FILE_FIT_MS) {
  if (unmetRequirements(machine.capability, cost.requires ?? []).length > 0) return false;
  if (machine.controller) return true;
  if (cost.needsPrivateTmpOwnership &&
      machine.capability?.[PRIVATE_TMP_CAPABILITY] !== true) {
    return false;
  }
  if (cost.controllerOnly || (machine.sshTarget && cost.requires?.includes(REQUIRES_DOCKER))) {
    return false;
  }
  return !machine.avoid?.includes(cost.file) &&
    effectiveFileMs(cost) * effectiveSpeedForCost(machine, cost) <= maxFileFitMs;
}

function fleetMachineFitsCost(machine, cost) {
  return machineFitsCost(machine, cost, FLEET_PLACEMENT_FILE_FIT_MS);
}

function refusalCapabilityForCost(machines, cost) {
  const requires = cost.requires ?? [];
  if (requires.includes(REQUIRES_DOCKER) &&
      !machines.some((m) => !m.sshTarget && m.capability?.dockerReachable === true)) {
    return REQUIRES_DOCKER;
  }
  const base = unplaceableRefusals(machines, [cost]);
  if (base[0]?.capability) return base[0].capability;
  if (cost.needsPrivateTmpOwnership &&
      !machines.some((m) => m.controller || m.capability?.[PRIVATE_TMP_CAPABILITY] === true)) {
    return PRIVATE_TMP_CAPABILITY;
  }
  if (cost.controllerOnly && !machines.some((m) => m.controller)) {
    return TIMING_CONTROLLER_CAPABILITY;
  }
  return AVOIDED_ALL_CAPABILITY;
}

function describePlacementRefusals(machines, refused) {
  const byCapability = new Map();
  for (const cost of refused) {
    const capability = refusalCapabilityForCost(machines, cost);
    const list = byCapability.get(capability) ?? [];
    list.push(cost.file);
    byCapability.set(capability, list);
  }
  return [...byCapability.keys()].sort().map((capability) => ({
    capability,
    files: byCapability.get(capability).sort(),
  }));
}

function collectShardRequirements(fileCosts) {
  const required = new Set();
  for (const cost of fileCosts) {
    if (!Array.isArray(cost?.requires)) continue;
    for (const item of cost.requires) {
      if (typeof item === 'string' && item.length > 0) required.add(item);
    }
  }
  return [...required].sort();
}

function splitPlan(shards, costs, setupMs, jobsOn) {
  const batches = [];
  for (const {machine, files} of shards) {
    for (let offset = 0; offset < files.length; offset += MAX_FILES) {
      const group = files.slice(offset, offset + MAX_FILES);
      batches.push({machine, files: group});
    }
  }
  function assign(machine, files) {
    const fileCosts = files.map((file) => costs.get(file) ?? {file, jobs: 1, unknown: true});
    const loadMs = estimateShardWallMs(machine, fileCosts, {jobsOn, coldSetupMs: setupMs});
    return {machine, files, loadMs, requires: collectShardRequirements(fileCosts)};
  }
  return {batches, assign};
}

// A synchronous claim removes a batch before yielding to a worker. Prefer
// the host's priced share, then help another free host with matching inputs.
// Refused hosts take no more work. No dispatch after caller cancellation.
async function runBatches({
  shards, costs, fits, jobsOn, setupMs, run, cancelled, shouldRest = null,
}) {
  const byFile = new Map(costs.map((cost) => [cost.file, cost]));
  const {batches, assign} = splitPlan(shards, byFile, setupMs, jobsOn);
  const activeMachines = new Set(shards.map(({machine}) => machine));
  const claim = (machine) => {
    let index = batches.findIndex((batch) => batch.machine === machine);
    if (index < 0 && !machine.tier) {
      index = batches.findIndex((batch) => batch.files.every((file) =>
        fits(machine, byFile.get(file))));
    }
    if (index < 0) return null;
    return assign(machine, batches.splice(index, 1)[0].files);
  };
  const drain = async (machine) => {
    let ranCount = 0;
    try {
      while (!cancelled()) {
        if (ranCount > 0 && typeof shouldRest === 'function' &&
            await shouldRest({machine, activeMachines, remainingBatches: batches})) {
          return;
        }
        const next = claim(machine);
        if (!next || !await run(next)) return;
        ranCount += 1;
      }
    } finally {
      activeMachines.delete(machine);
    }
  };
  await Promise.all(shards.map(({machine}) => drain(machine)));
  return batches.flatMap((batch) => batch.files);
}

function workerHostName(worker) {
  return worker?.host || worker?.name || '';
}

function workerCadenceMs(worker) {
  const raw = worker?.executionPolicy?.cadence_ms ??
    worker?.target?.execution_policy?.cadence_ms ??
    worker?.cadenceMs ?? 0;
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function workerThroughputScore(worker, preferHighHeadroom) {
  const rawCores = worker?.capability?.cores ?? worker?.cores ?? 1;
  const cores = rawCores > 0 ? rawCores : 1;
  const rawMemKiB = worker?.capability?.memKiB ?? worker?.memKiB ?? 0;
  const memGiB = rawMemKiB > 0 ? rawMemKiB / KIB_PER_GIB : MEM_BASELINE_GIB;
  const memFactor = Math.min(MAX_MEM_FACTOR, Math.max(MIN_MEM_FACTOR, memGiB / MEM_BASELINE_GIB));
  const rawCpu = worker?.capability?.cpuSampleMs ?? worker?.cpuSampleMs ?? DEFAULT_WORKER_CPU_MS;
  const cpuMs = rawCpu > 0 ? rawCpu : DEFAULT_WORKER_CPU_MS;
  return preferHighHeadroom ?
    (cores * memFactor * memFactor) / cpuMs :
    (cores * memFactor) / cpuMs;
}

function observedWorkerCpuCelsius(worker) {
  const obsMilli = worker?.thermal?.observations?.cpu?.millidegrees ??
    worker?.worker?.thermal?.observations?.cpu?.millidegrees;
  if (Number.isFinite(obsMilli)) return obsMilli / MILLIDEGREES_PER_C;
  const direct = worker?.thermal?.cpuCelsius ?? worker?.worker?.thermal?.cpuCelsius;
  return Number.isFinite(direct) ? direct : null;
}

function workerCpuCelsius(worker) {
  const liveC = observedWorkerCpuCelsius(worker);
  if (worker?.sessionCacheHit === true && liveC !== null) return liveC;
  const probed = worker?.capability?.thermalReading?.cpuCelsius ??
    worker?.worker?.capability?.thermalReading?.cpuCelsius;
  if (!Number.isFinite(probed)) return liveC;
  return liveC !== null ? Math.max(liveC, probed) : probed;
}

function isWorkerThermallyHot(worker) {
  const cpuC = workerCpuCelsius(worker);
  return cpuC !== null && cpuC >= THERMAL_CPU_HOT_C;
}

function workerThermalTier(cpuC) {
  if (cpuC === null) return THERMAL_TIER.UNKNOWN;
  if (cpuC <= THERMAL_CPU_COOL_C) return THERMAL_TIER.COOL;
  if (cpuC <= THERMAL_CPU_MODERATE_C) return THERMAL_TIER.MODERATE;
  if (cpuC < THERMAL_CPU_HOT_C) return THERMAL_TIER.WARM;
  return THERMAL_TIER.HOT;
}

function compareHotZone(left, right) {
  const leftC = workerCpuCelsius(left);
  const rightC = workerCpuCelsius(right);
  const leftHot = leftC !== null && leftC >= THERMAL_CPU_HOT_C ? 1 : 0;
  const rightHot = rightC !== null && rightC >= THERMAL_CPU_HOT_C ? 1 : 0;
  if (leftHot !== rightHot) return leftHot - rightHot;
  return leftHot === 1 && leftC !== rightC ? leftC - rightC : 0;
}

function compareCadence(left, right) {
  const leftCadence = workerCadenceMs(left);
  const rightCadence = workerCadenceMs(right);
  if ((leftCadence === 0) !== (rightCadence === 0)) return leftCadence === 0 ? -1 : 1;
  return leftCadence - rightCadence;
}

function compareHeadroomThermal(left, right) {
  const leftC = workerCpuCelsius(left);
  const rightC = workerCpuCelsius(right);
  if (leftC === null && rightC === null) return 0;
  const leftTier = workerThermalTier(leftC);
  const tierDiff = leftTier - workerThermalTier(rightC);
  if (tierDiff !== 0) return tierDiff;
  return leftC !== null && rightC !== null && leftTier >= THERMAL_TIER.WARM ? leftC - rightC : 0;
}

function compareWaveWorkers(left, right) {
  const hotDiff = compareHotZone(left, right);
  if (hotDiff !== 0) return hotDiff;
  const tierDiff = workerThermalTier(workerCpuCelsius(left)) -
    workerThermalTier(workerCpuCelsius(right));
  if (tierDiff !== 0) return tierDiff;
  const leftMs = left?.capability?.cpuSampleMs || Number.MAX_SAFE_INTEGER;
  const rightMs = right?.capability?.cpuSampleMs || Number.MAX_SAFE_INTEGER;
  return leftMs - rightMs;
}

function compareWorkerCandidates(left, right, preferHighHeadroom, scarce) {
  const leftHost = workerHostName(left);
  const rightHost = workerHostName(right);
  const scarceDiff = (scarce.has(leftHost) ? 1 : 0) - (scarce.has(rightHost) ? 1 : 0);
  const thermalDiff = scarceDiff || compareHotZone(left, right) || compareCadence(left, right) ||
    compareHeadroomThermal(left, right);
  if (thermalDiff !== 0) return thermalDiff;
  const scoreDiff = workerThroughputScore(right, preferHighHeadroom) -
    workerThroughputScore(left, preferHighHeadroom);
  if (scoreDiff !== 0) return scoreDiff;
  return leftHost < rightHost ? -1 : (leftHost > rightHost ? 1 : 0);
}

function selectPreferredWorker(workers, {
  preferHighHeadroom = false,
  scarceHosts = new Set(),
} = {}) {
  if (!Array.isArray(workers) || workers.length === 0) return null;
  const scarce = scarceHosts instanceof Set ? scarceHosts : new Set(scarceHosts || []);
  return [...workers].sort((left, right) =>
    compareWorkerCandidates(left, right, preferHighHeadroom, scarce))[0];
}

function resultsRootsForCheckout(root) {
  const roots = [root];
  try {
    const gitText = fs.readFileSync(path.join(root, GIT_FILE), UTF8);
    if (!gitText.startsWith(GIT_DIR_PREFIX)) return roots;
    const gitDir = path.resolve(root, gitText.slice(GIT_DIR_PREFIX.length).trim());
    const common = path.resolve(
      gitDir,
      fs.readFileSync(path.join(gitDir, GIT_COMMON_FILE), UTF8).trim(),
    );
    const mainRoot = path.dirname(common);
    if (path.basename(common) === GIT_FILE && mainRoot !== root) roots.push(mainRoot);
  } catch {
    return roots;
  }
  return roots;
}

function readMeasuredTapMs(roots, file) {
  for (const dir of roots) {
    try {
      const text = fs.readFileSync(
        path.join(dir, LAST_RESULTS_DIR, `${file}${LAST_RESULT_EXT}`),
        UTF8,
      );
      const tail = LAST_RESULT_TIME_RE.exec(
        text.slice(text.lastIndexOf(LAST_RESULT_TIME_MARKER) + NEWLINE.length),
      );
      if (!tail || LAST_RESULT_RED_RE.test(text) || !LAST_RESULT_GREEN_RE.test(text)) return null;
      return Math.round(Number.parseFloat(tail[1]));
    } catch {
      continue;
    }
  }
  return null;
}

function classifyLaneEntry(primary, resource, roots, file, byLane) {
  const pClass = primary[file];
  const rClass = resource[file] || RESOURCE_CLASS_ORDINARY;
  const lane = SERIAL_PRIMARY_SET.has(pClass) ? RESOURCE_CLASS_EXCLUSIVE :
    (pClass === PRIMARY_CLASS_BOOTSTRAP ? LANE_BOOTSTRAP : rClass);
  const jobs = lane === LANE_BOOTSTRAP ? BOOTSTRAP_LANE_JOBS :
    (RESOURCE_CLASS_JOBS[lane] || 1);
  const ms = readMeasuredTapMs(roots, file);
  if (ms !== null) {
    const list = byLane.get(lane) || [];
    list.push(ms);
    byLane.set(lane, list);
  }
  return {file, lane, jobs, ms};
}

function deriveBaseLaneCosts(root, tests, fallbackOnMissingManifests) {
  try {
    const primary = derivePrimaryClasses(root).classes;
    const resource = deriveResourceClasses(root).classes;
    const roots = resultsRootsForCheckout(root);
    const byLane = new Map();
    const raw = tests.map((file) => classifyLaneEntry(primary, resource, roots, file, byLane));
    return raw.map((entry) => {
      if (entry.ms !== null) return entry;
      const samples = (byLane.get(entry.lane) || []).sort((a, b) => a - b);
      const median = samples.length > 0 ?
        samples[Math.round((samples.length - 1) / 2)] : DEFAULT_UNKNOWN_FILE_MS;
      return {...entry, ms: median, unknown: true};
    });
  } catch (error) {
    if (!fallbackOnMissingManifests) throw error;
    return tests.map((file) => ({
      file, ms: DEFAULT_UNKNOWN_FILE_MS, jobs: DEFAULT_FALLBACK_JOBS, lane: RESOURCE_CLASS_ORDINARY,
    }));
  }
}

function classifyFleetFileCosts(root, tests, {
  planCosts = null,
  fallbackOnMissingManifests = false,
} = {}) {
  const baseCosts = typeof planCosts === 'function' ?
    planCosts(tests) : deriveBaseLaneCosts(root, tests, fallbackOnMissingManifests);
  const derivedReqs = deriveTestRequirements(root, tests);
  return baseCosts.map((cost) => {
    const existing = Array.isArray(cost.requires) ? cost.requires : [];
    const merged = [...new Set([...existing, ...Object.keys(derivedReqs[cost.file] || {})])];
    return annotatePlacementCost(merged.length > 0 ? {...cost, requires: merged} : cost);
  });
}

function buildFleetSchedulerMachines(workers, state, env) {
  const allowUnmeasurable = allowUnmeasurableWorkers(env);
  const refMs = state?.controller?.testCapability?.cpuSampleMs || DEFAULT_CONTROLLER_CPU_MS;
  const machines = [];
  for (const worker of workers) {
    if (EXCLUDED_HOST_SET.has(worker.host)) continue;
    const cap = worker.capability || {};
    if (!allowUnmeasurable && cap.thermal !== THERMAL_SOURCE.MEASURED) continue;
    const node = state?.nodes?.[worker.host];
    const speed = cap.cpuSampleMs > 0 ? cap.cpuSampleMs / refMs : 1;
    const factor = Math.max(1, Math.ceil(speed * FACTOR_STEPS) / FACTOR_STEPS);
    const avoid = Array.isArray(node?.placement?.avoid) ? [...node.placement.avoid] : [];
    machines.push({
      name: worker.host, host: worker.host, controller: false, speed, factor,
      cores: cap.cores ?? 0, memKiB: cap.memKiB ?? 0, cpuSampleMs: cap.cpuSampleMs ?? 0,
      executionPolicy: worker.executionPolicy || null,
      sshTarget: worker.target?.endpoint || node?.ssh || worker.host,
      repoPath: worker.repoPath, repoHead: worker.baseSha, avoid,
      capability: cap, worker, waitMs: 0, tier: 0,
    });
  }
  return machines;
}

function excludeReasonForNode(name, node, allowUnmeasurable) {
  if (EXCLUDED_HOST_SET.has(name)) return EXCLUDE_REASON.POLICY;
  if (!node?.ssh) return EXCLUDE_REASON.NO_SSH;
  if (!node.testCapability) return EXCLUDE_REASON.NO_CAPABILITY;
  if (!allowUnmeasurable && node.testCapability.thermal !== THERMAL_SOURCE.MEASURED) {
    return EXCLUDE_REASON.UNMEASURABLE;
  }
  return EXCLUDE_REASON.NONE;
}

function classifyProjectedFleetNodes(state, env) {
  const allowUnmeasurable = allowUnmeasurableWorkers(env);
  const refMs = state?.controller?.testCapability?.cpuSampleMs || DEFAULT_CONTROLLER_CPU_MS;
  const eligibleWorkers = [];
  const excludedWorkers = [];
  const projectedMachines = [];
  for (const name of Object.keys(state?.nodes || {}).sort()) {
    const node = state.nodes[name];
    const excluded = excludeReasonForNode(name, node, allowUnmeasurable);
    if (excluded !== EXCLUDE_REASON.NONE) {
      excludedWorkers.push({host: name, reason: excluded});
      continue;
    }
    const cap = node.testCapability;
    const speed = cap.cpuSampleMs > 0 ? cap.cpuSampleMs / refMs : 1;
    const factor = Math.max(1, Math.ceil(speed * FACTOR_STEPS) / FACTOR_STEPS);
    const avoid = Array.isArray(node.placement?.avoid) ? [...node.placement.avoid] : [];
    const privateTmp = cap[PRIVATE_TMP_CAPABILITY] !== undefined ?
      cap[PRIVATE_TMP_CAPABILITY] === true : cap.usernsAvailable === true;
    const projectedCap = {
      ...cap, dockerReachable: false, [PRIVATE_TMP_CAPABILITY]: privateTmp,
      tools: {...(cap.tools || {})},
    };
    const cadenceMs = node.executionPolicy?.cadence_ms ?? node.policy?.cadenceMs ?? 0;
    projectedMachines.push({
      name, host: name, controller: false, speed, factor, cores: cap.cores ?? 0,
      memKiB: cap.memKiB ?? 0, cpuSampleMs: cap.cpuSampleMs ?? 0, cadenceMs,
      sshTarget: node.ssh, avoid, capability: projectedCap, waitMs: 0, tier: 0,
    });
    eligibleWorkers.push({
      host: name, cores: cap.cores ?? 0, memKiB: cap.memKiB ?? 0,
      cpuSampleMs: cap.cpuSampleMs ?? 0, speed: Number(speed.toFixed(2)), factor,
      thermal: cap.thermal, avoidCount: avoid.length, dockerReachable: false,
      [PRIVATE_TMP_CAPABILITY]: privateTmp,
    });
  }
  return {eligibleWorkers, excludedWorkers, projectedMachines};
}

function shardFilesFitElsewhere(shard, candidates, byFile) {
  return shard.files.every((file) =>
    candidates.some((m) => m !== shard.machine && fleetMachineFitsCost(m, byFile.get(file))));
}

function formatRefusalList(candidates, refused) {
  const capabilityRefusals = describePlacementRefusals(candidates, refused).map((item) => ({
    capability: item.capability,
    reason: REFUSAL_REASON_MAP[item.capability] || `unmet capability: ${item.capability}`,
    files: item.files,
  }));
  const outstanding = capabilityRefusals.flatMap((entry) =>
    entry.files.map((file) => ({file, reason: entry.reason})));
  return {capabilityRefusals, outstanding};
}

function planFleetShards(costs, machines, {
  setupMs = DEFAULT_REMOTE_SETUP_MS,
  costOn = undefined,
  dropIdle = true,
} = {}) {
  const byFile = new Map(costs.map((cost) => [cost.file, cost]));
  let candidates = machines;
  for (;;) {
    const {shards, refused} = assignShardsBySchedule(costs, candidates, {
      fits: fleetMachineFitsCost, jobsOn: machineJobsOn, coldSetupMs: setupMs, costOn,
    });
    if (refused.length > 0) {
      return {shards: [], ...formatRefusalList(candidates, refused)};
    }
    const free = candidates.filter((m) => !m.tier).length;
    const idle = dropIdle ? shards
      .filter((s) => s.files.length > 0 && s.loadMs < 2 * setupMs &&
        free > 1 && shardFilesFitElsewhere(s, candidates, byFile))
      .sort((a, b) => a.loadMs - b.loadMs)[0] : null;
    if (!idle) {
      return {
        shards: shards.filter((s) => s.files.length > 0),
        capabilityRefusals: [],
        outstanding: [],
      };
    }
    candidates = candidates.filter((m) => m !== idle.machine);
  }
}

function summarizeProjectedFleetShards(
  shards, costs, projectedMachines, setupMs = DEFAULT_REMOTE_SETUP_MS,
) {
  const eligibleCountByFile = new Map(costs.map((cost) => [
    cost.file,
    projectedMachines.filter((machine) => fleetMachineFitsCost(machine, cost)).length,
  ]));
  const warmSetupMs = Math.round(setupMs * WARM_SETUP_RATIO);
  const shardsByHost = {};
  let projectedMakespanMs = 0;
  for (const shard of shards) {
    if (shard.files.length === 0) continue;
    const batchCount = Math.ceil(shard.files.length / MAX_FILES);
    const totalSetupMs = setupMs + Math.max(0, batchCount - 1) * warmSetupMs;
    const scarceCount = shard.files.filter((file) => eligibleCountByFile.get(file) === 1).length;
    const projectedWallMs = Math.round(shard.loadMs);
    projectedMakespanMs = Math.max(projectedMakespanMs, projectedWallMs);
    shardsByHost[shard.machine.name] = {
      host: shard.machine.name, fileCount: shard.files.length, scarceCount, batchCount,
      setupMs: totalSetupMs, projectedWallMs, jobsCap: remoteWorkerJobsCap(shard.machine) ?? 1,
      factor: shard.machine.factor,
    };
  }
  return {shardsByHost, projectedMakespanMs};
}

export {
  DEFAULT_REMOTE_SETUP_MS,
  annotatePlacementCost,
  buildFleetSchedulerMachines,
  classifyFleetFileCosts,
  classifyProjectedFleetNodes,
  collectShardRequirements,
  compareWaveWorkers,
  describePlacementRefusals,
  finishLocally,
  fleetMachineFitsCost,
  isWorkerThermallyHot,
  machineFitsCost,
  machineJobsOn,
  needsController,
  needsPrivateTmpOwnership,
  needsTimingController,
  planFleetShards,
  refusedForHeat,
  runBatches,
  selectPreferredWorker,
  summarizeProjectedFleetShards,
  workerStarted,
};
