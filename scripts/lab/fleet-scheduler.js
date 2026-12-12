/**
 * Dynamic bounded-batch fleet scheduler, checkout-reuse coordinator, and
 * measured efficiency reporter extending scripts/lab/probe.js.
 *
 * Keeps runPlacedTestFiles as the single placement owner while adding:
 * - bounded work batches with capability/exclusive-lane awareness
 * - empirical per-host duration tracking and speed updates
 * - worker-local interruption (never interrupting healthy workers)
 * - thermal cooldown and automatic re-admission
 * - checkout/dependency reuse across batches on the same host
 * - continuous live streaming relay of completed execution-report sections
 * - measured verification work/hour, repeated work, thermal downtime, setup
 *   overhead, and unutilized capacity reporting
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_COOLDOWN_MS,
  estimateHostFileMs,
  normalizeHostPolicy,
} from './fleet-host-policy.js';
import {
  createLiveExecutionReportRelay,
  executionReportOption,
  relayOutcomeExecutionReport,
  relayShardLines,
} from './placement-execution-report-relay.js';

const DYNAMIC_BATCH_MS_ENV = 'LAGRANGE_DYNAMIC_FLEET_BATCH_MS';
const STATIC_PLACEMENT_ENV = 'LAGRANGE_PLACEMENT_STATIC';
const STATIC_PLACEMENT_ENABLED = '1';
const FLEET_METRICS_FILE_ENV = 'LAGRANGE_FLEET_METRICS_FILE';
const DEFAULT_BATCH_TARGET_MS = 180_000;
const MIN_BATCH_TARGET_MS = 10_000;
const MAX_BATCH_FILES = 40;
const EXCLUSIVE_BATCH_MAX_FILES = 6;
const MAX_CONSECUTIVE_THERMAL_REFUSALS = 6;
const MAX_CONSECUTIVE_INTERRUPTIONS = 3;
const DEFAULT_RERUN_CAP = 5;
const THERMAL_BACKOFF_CAP = 4;
const BUSY_COOLDOWN_CAP_MS = 30_000;
const MIN_BATCH_LOAD_MS = 1000;
const QUEUE_POLL_MS = 50;
const SETUP_EXIT_CODE = 97;
const SESSION_SHA_LEN = 12;
const DECIMAL_RADIX = 10;
const MS_PER_HOUR = 3_600_000;
const MS_PER_MINUTE = 60_000;
const MS_PER_SECOND = 1000;
const TENTHS_SCALE = 10;
const PERCENT_TENTHS_SCALE = 1000;
const VERDICT_DURATION_GROUP = 3;
const JSON_INDENT = 2;
const UTF8 = 'utf8';
const NEWLINE = '\n';
const SAFE_CHAR = '_';
const ABORT_EVENT = 'abort';
const EXCLUSIVE_LANE = 'exclusive';
const DEFAULT_REFUSAL_HOT = 'too hot to run';
const OVER_CAP_LINE =
  'placement: too many remote failures for a controller rerun; leaving the run red';
const WORKER_STATE = Object.freeze({
  READY: 'ready',
  BUSY: 'busy',
  COOLING: 'cooling',
  RETIRED: 'retired',
});
const BATCH_DISPOSITION = Object.freeze({
  HEALTHY_ZERO: 'healthy-zero',
  HEALTHY_RED: 'healthy-red',
  THERMAL_REFUSED: 'thermal-refused',
  BUSY_REFUSED: 'busy-refused',
  INTERRUPTED: 'interrupted',
});
const VERDICT_DURATION_LINE = /^(?:ok|not ok) (\S+) \((\d+) assertions, (\d+)ms\)/u;
const SETUP_ELAPSED_LINE = /^placement-setup-ms=(\d+)$/u;
const CHECKOUT_REUSED_LINE = /^placement-checkout=reused$/u;
const LINE_SPLIT = /\r?\n/u;
const UNSAFE_NAME_CHARS = /[^\w.-]/gu;

function parseDynamicBatchTargetMs(env = {}) {
  const raw = env[DYNAMIC_BATCH_MS_ENV];
  if (raw === undefined || raw === '') return null;
  const parsed = Number.parseInt(String(raw), DECIMAL_RADIX);
  if (!Number.isInteger(parsed) || parsed < MIN_BATCH_TARGET_MS) return null;
  return parsed;
}

/**
 * Whether a placed run should use dynamic bounded-batch scheduling.
 * Enabled explicitly via LAGRANGE_DYNAMIC_FLEET_BATCH_MS or automatically when
 * any remote host carries an explicit pacing policy (maxLaneJobs, cooldownMs,
 * cpuQuotaPercent, etc.).
 * @param {Object} env
 * @param {Array<Object>} remoteMachines
 * @return {boolean}
 */
export function shouldUseDynamicFleetScheduling(env = {}, remoteMachines = []) {
  if (env[STATIC_PLACEMENT_ENV] === STATIC_PLACEMENT_ENABLED) return false;
  if (parseDynamicBatchTargetMs(env) !== null) return true;
  return remoteMachines.some((machine) =>
    machine?.policy && Object.keys(normalizeHostPolicy(machine.policy)).length > 0);
}

function parseBatchTelemetry(log) {
  const durations = new Map();
  let setupMs = 0;
  let reused = false;
  for (const line of String(log || '').split(LINE_SPLIT)) {
    const verdict = VERDICT_DURATION_LINE.exec(line);
    if (verdict) durations.set(verdict[1], Number(verdict[VERDICT_DURATION_GROUP]));
    const setup = SETUP_ELAPSED_LINE.exec(line);
    if (setup) setupMs = Number(setup[1]);
    if (CHECKOUT_REUSED_LINE.test(line)) reused = true;
  }
  return {durations, setupMs, reused};
}

function selectNextBatch({queue, machine, fits, jobsOn, batchTargetMs, healthyWorkers}) {
  if (queue.length === 0) return null;
  const eligibleIndices = [];
  for (let i = 0; i < queue.length; i += 1) {
    if (fits(machine, queue[i])) eligibleIndices.push(i);
  }
  if (eligibleIndices.length === 0) return null;

  const firstCost = queue[eligibleIndices[0]];
  const isExclusive = firstCost.lane === EXCLUSIVE_LANE;
  const maxFiles = Math.min(
    isExclusive ? EXCLUSIVE_BATCH_MAX_FILES : MAX_BATCH_FILES,
    Math.max(1, Math.ceil(eligibleIndices.length / Math.max(1, healthyWorkers))),
  );
  const pickedIndices = [];
  let estimatedWallMs = 0;
  for (const idx of eligibleIndices) {
    const cost = queue[idx];
    if ((cost.lane === EXCLUSIVE_LANE) !== isExclusive) continue;
    const perFileWallMs = estimateHostFileMs(machine, cost) / Math.max(1, jobsOn(machine, cost));
    if (pickedIndices.length > 0 &&
        (pickedIndices.length >= maxFiles || estimatedWallMs + perFileWallMs > batchTargetMs)) {
      break;
    }
    pickedIndices.push(idx);
    estimatedWallMs += perFileWallMs;
  }
  const pickedCosts = [];
  for (let i = pickedIndices.length - 1; i >= 0; i -= 1) {
    pickedCosts.unshift(queue.splice(pickedIndices[i], 1)[0]);
  }
  return {
    machine,
    costs: pickedCosts,
    files: pickedCosts.map((c) => c.file),
    loadMs: Math.max(MIN_BATCH_LOAD_MS, Math.round(estimatedWallMs)),
  };
}

function abortableSleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener(ABORT_EVENT, onAbort);
      resolve();
    }, ms);
    signal?.addEventListener(ABORT_EVENT, onAbort, {once: true});
  });
}

function createHostMetrics(machine) {
  return {
    name: machine.name,
    batches: 0,
    completedFiles: 0,
    failedFiles: 0,
    repeatedFiles: 0,
    verifiedWorkMs: 0,
    activeMs: 0,
    setupMs: 0,
    checkoutsReused: 0,
    thermalRefusals: 0,
    thermalDowntimeMs: 0,
    interruptionDowntimeMs: 0,
    busyRefusals: 0,
    interruptedBatches: 0,
    readmissions: 0,
  };
}

function classifyBatchDisposition({refusal, thermalRefusalLabel, outcome, verdicts}) {
  if (refusal === thermalRefusalLabel) return BATCH_DISPOSITION.THERMAL_REFUSED;
  if (refusal) return BATCH_DISPOSITION.BUSY_REFUSED;
  if (outcome.status !== 0 && verdicts.unreported.length > 0) return BATCH_DISPOSITION.INTERRUPTED;
  return outcome.status === 0 ? BATCH_DISPOSITION.HEALTHY_ZERO : BATCH_DISPOSITION.HEALTHY_RED;
}

/**
 * Compute fleet efficiency metrics from recorded per-host counters.
 * @param {{wallMs: number, hostMetrics: Map<string, Object>, repeatedFiles: number,
 *   repeatedMs: number, totalFiles: number}} input
 * @return {Object}
 */
export function computeFleetEfficiencyMetrics({
  wallMs,
  hostMetrics,
  repeatedFiles,
  repeatedMs,
  totalFiles,
}) {
  const safeWallMs = Math.max(1, wallMs);
  const hosts = [...hostMetrics.values()];
  const verifiedFiles = hosts.reduce((s, h) => s + h.completedFiles, 0);
  const verifiedWorkMs = hosts.reduce((s, h) => s + h.verifiedWorkMs, 0);
  const thermalDowntimeMs = hosts.reduce((s, h) => s + h.thermalDowntimeMs, 0);
  const interruptionDowntimeMs = hosts.reduce((s, h) => s + (h.interruptionDowntimeMs || 0), 0);
  const setupOverheadMs = hosts.reduce((s, h) => s + h.setupMs, 0);
  const activeMs = hosts.reduce((s, h) => s + h.activeMs, 0);
  const checkoutsReused = hosts.reduce((s, h) => s + h.checkoutsReused, 0);
  const totalAvailableCapacityMs = Math.max(0, hosts.length * safeWallMs - thermalDowntimeMs);
  const unutilizedCapacityMs = Math.max(0, totalAvailableCapacityMs - activeMs);
  const completedFilesPerHour =
    Math.round((verifiedFiles / safeWallMs) * MS_PER_HOUR * TENTHS_SCALE) / TENTHS_SCALE;
  const verifiedWorkMinutesPerHour = Math.round(
    ((verifiedWorkMs / MS_PER_MINUTE) / (safeWallMs / MS_PER_HOUR)) * TENTHS_SCALE,
  ) / TENTHS_SCALE;
  const setupOverheadPct = activeMs > 0 ?
    Math.round((setupOverheadMs / activeMs) * PERCENT_TENTHS_SCALE) / TENTHS_SCALE : 0;
  const utilizationPct = totalAvailableCapacityMs > 0 ? Math.round(
    (Math.min(activeMs, totalAvailableCapacityMs) / totalAvailableCapacityMs) *
    PERCENT_TENTHS_SCALE,
  ) / TENTHS_SCALE : 0;
  return {
    wallMs: safeWallMs,
    totalFiles,
    verifiedFiles,
    completedFilesPerHour,
    verifiedWorkMs,
    verifiedWorkMinutesPerHour,
    repeatedFiles,
    repeatedMs,
    thermalDowntimeMs,
    interruptionDowntimeMs,
    setupOverheadMs,
    setupOverheadPct,
    checkoutsReused,
    totalAvailableCapacityMs,
    unutilizedCapacityMs,
    utilizationPct,
    hosts,
  };
}

export function formatFleetEfficiencyLine(metrics) {
  return `placement: efficiency ${metrics.completedFilesPerHour} files/hr ` +
    `(${metrics.verifiedWorkMinutesPerHour} test-min/hr), ` +
    `repeated=${metrics.repeatedFiles}, ` +
    `thermal-downtime=${(metrics.thermalDowntimeMs / MS_PER_SECOND).toFixed(1)}s, ` +
    `setup=${(metrics.setupOverheadMs / MS_PER_SECOND).toFixed(1)}s ` +
    `(${metrics.setupOverheadPct}%, reused=${metrics.checkoutsReused}), ` +
    `unutilized=${(metrics.unutilizedCapacityMs / MS_PER_SECOND).toFixed(1)}s ` +
    `(${metrics.utilizationPct}% util)`;
}

/**
 * Execute a fleet run using dynamic bounded batches, worker-local interruption,
 * thermal cooldown + automatic re-admission, checkout reuse, live execution-report
 * streaming, and measured efficiency reporting.
 * @param {Object} input
 * @return {Promise<{status: number, metrics: Object}>}
 */
export async function runDynamicFleet({
  files,
  costs,
  machines,
  controllerMachine,
  controllerHeadroom,
  deps,
  fleet,
  sha,
  forward,
  env,
  write,
  executionReportFile,
  fits,
  jobsOn,
  logVerdicts,
  hostRefusal,
  deadlineFor,
  labTestPurpose,
  runHere,
  activeRuns,
  touchedSessions = new Map(),
  cleanupSession,
  thermalRefusalLabel = DEFAULT_REFUSAL_HOT,
  rerunCap = DEFAULT_RERUN_CAP,
}) {
  const now = deps.now || Date.now;
  const startedAt = now();
  const batchTargetMs = parseDynamicBatchTargetMs(env) ?? DEFAULT_BATCH_TARGET_MS;
  const costByFile = new Map(costs.map((c) => [c.file, c]));
  const queue = [...costs].sort((a, b) =>
    (b.ms / Math.max(1, b.jobs)) - (a.ms / Math.max(1, a.jobs)) ||
    (a.file < b.file ? -1 : 1));
  const remoteMachines = machines.filter((m) => !m.controller);
  const liveRelay = executionReportFile ?
    createLiveExecutionReportRelay(executionReportFile) : null;

  const hostStates = new Map();
  const hostMetrics = new Map();
  for (const m of remoteMachines) {
    const safeHost = m.name.replace(UNSAFE_NAME_CHARS, SAFE_CHAR);
    hostStates.set(m.name, {
      machine: m,
      policy: normalizeHostPolicy(m.policy),
      status: WORKER_STATE.READY,
      consecutiveThermal: 0,
      consecutiveInterruptions: 0,
      hasPreparedCheckout: false,
      sessionId: `sess-${sha.slice(0, SESSION_SHA_LEN)}-${process.pid}-${safeHost}`,
    });
    hostMetrics.set(m.name, createHostMetrics(m));
  }
  if (controllerHeadroom.fit && controllerMachine) {
    hostMetrics.set(controllerMachine.name, createHostMetrics(controllerMachine));
  }

  const executionCount = new Map();
  const redByHost = new Map();
  let repeatedFiles = 0;
  let repeatedMs = 0;
  let inFlightCount = 0;

  const queueDoneController = new AbortController();
  let wakeWaiters = [];
  const notifyQueue = () => {
    const waiters = wakeWaiters;
    wakeWaiters = [];
    for (const resolve of waiters) resolve();
  };
  const waitForQueueEvent = (timeoutMs) => {
    if (queueDoneController.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        queueDoneController.signal.removeEventListener(ABORT_EVENT, done);
        resolve();
      };
      timer = setTimeout(done, timeoutMs);
      queueDoneController.signal.addEventListener(ABORT_EVENT, done, {once: true});
      wakeWaiters.push(done);
    });
  };

  const healthyWorkerCount = () => {
    let n = 0;
    for (const st of hostStates.values()) {
      if (st.status === WORKER_STATE.READY || st.status === WORKER_STATE.BUSY) n += 1;
    }
    if (controllerHeadroom.fit && controllerMachine) n += 1;
    return Math.max(1, n);
  };

  const anyRemoteEligibleForQueue = () => {
    for (const st of hostStates.values()) {
      if (st.status === WORKER_STATE.RETIRED) continue;
      if (queue.some((cost) => fits(st.machine, cost))) return true;
    }
    return false;
  };

  const trackAttempt = (file, durationMs) => {
    const prev = executionCount.get(file) || 0;
    executionCount.set(file, prev + 1);
    if (prev >= 1) {
      repeatedFiles += 1;
      repeatedMs += durationMs;
    }
  };

  const applyPostBatchPolicy = async ({state, metrics, disposition, outcome, verdicts}) => {
    const {machine, policy} = state;
    if (disposition === BATCH_DISPOSITION.HEALTHY_ZERO) {
      state.consecutiveThermal = 0;
      state.consecutiveInterruptions = 0;
      state.hasPreparedCheckout = true;
      state.status = WORKER_STATE.READY;
      return;
    }
    if (disposition === BATCH_DISPOSITION.HEALTHY_RED) {
      // Remote placement script removes $wt on non-zero exit, so keep state exact.
      state.consecutiveThermal = 0;
      state.consecutiveInterruptions = 0;
      state.hasPreparedCheckout = false;
      state.status = WORKER_STATE.READY;
      return;
    }
    state.hasPreparedCheckout = false;
    if (disposition === BATCH_DISPOSITION.THERMAL_REFUSED) {
      metrics.thermalRefusals += 1;
      state.consecutiveThermal += 1;
      if (state.consecutiveThermal >= MAX_CONSECUTIVE_THERMAL_REFUSALS) {
        state.status = WORKER_STATE.RETIRED;
        return;
      }
      state.status = WORKER_STATE.COOLING;
      const baseCooldown = policy.cooldownMs ?? DEFAULT_COOLDOWN_MS;
      const cooldownMs = baseCooldown * Math.min(THERMAL_BACKOFF_CAP, state.consecutiveThermal);
      write(
        `placement: ${machine.name}: cooling down for ` +
        `${(cooldownMs / MS_PER_SECOND).toFixed(1)}s before re-admission ` +
        `(${verdicts.unreported.length} file(s) reassigned)`,
      );
      notifyQueue();
      const coolStart = now();
      await abortableSleep(cooldownMs, queueDoneController.signal);
      metrics.thermalDowntimeMs += Math.max(0, now() - coolStart);
      state.status = WORKER_STATE.READY;
      if (!queueDoneController.signal.aborted && (queue.length > 0 || inFlightCount > 0)) {
        metrics.readmissions += 1;
        write(`placement: ${machine.name}: re-admitted after cooldown`);
      }
      return;
    }
    if (disposition === BATCH_DISPOSITION.BUSY_REFUSED) {
      metrics.busyRefusals += 1;
      state.status = WORKER_STATE.COOLING;
      const waitMs = Math.min(policy.cooldownMs ?? DEFAULT_COOLDOWN_MS, BUSY_COOLDOWN_CAP_MS);
      notifyQueue();
      await abortableSleep(waitMs, queueDoneController.signal);
      state.status = WORKER_STATE.READY;
      if (!queueDoneController.signal.aborted && (queue.length > 0 || inFlightCount > 0)) {
        metrics.readmissions += 1;
      }
      return;
    }
    metrics.interruptedBatches += 1;
    state.consecutiveInterruptions += 1;
    const hardSetupFailure = verdicts.green.size === 0 && verdicts.red.size === 0 &&
      outcome.status === SETUP_EXIT_CODE;
    if (hardSetupFailure || state.consecutiveInterruptions >= MAX_CONSECUTIVE_INTERRUPTIONS) {
      state.status = WORKER_STATE.RETIRED;
      return;
    }
    state.status = WORKER_STATE.COOLING;
    const cooldownMs = policy.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    notifyQueue();
    const waitStart = now();
    await abortableSleep(cooldownMs, queueDoneController.signal);
    metrics.interruptionDowntimeMs += Math.max(0, now() - waitStart);
    state.status = WORKER_STATE.READY;
    if (!queueDoneController.signal.aborted && (queue.length > 0 || inFlightCount > 0)) {
      metrics.readmissions += 1;
    }
  };

  const runRemoteWorkerLoop = async (state) => {
    const {machine} = state;
    const metrics = hostMetrics.get(machine.name);
    for (;;) {
      if (state.status === WORKER_STATE.RETIRED || queueDoneController.signal.aborted) return;
      const batch = selectNextBatch({
        queue,
        machine,
        fits,
        jobsOn,
        batchTargetMs,
        healthyWorkers: healthyWorkerCount(),
      });
      if (!batch) {
        if ((inFlightCount === 0 && queue.length === 0) || queueDoneController.signal.aborted) {
          return;
        }
        await waitForQueueEvent(QUEUE_POLL_MS);
        continue;
      }

      state.status = WORKER_STATE.BUSY;
      inFlightCount += 1;
      metrics.batches += 1;
      const batchStart = now();
      const lanes = batch.costs.map((c) => c.lane);
      const shard = {
        machine,
        files: batch.files,
        loadMs: batch.loadMs,
        sessionId: state.sessionId,
        reuseCheckout: state.hasPreparedCheckout,
      };
      const run = await deps.runRemote(shard, {
        sha,
        deadlineMs: deadlineFor(shard),
        forward,
        sessionId: state.sessionId,
        reuseCheckout: state.hasPreparedCheckout,
        keepSession: true,
        ...executionReportOption(executionReportFile),
        ...(liveRelay ? {onLine: (line) => liveRelay.onLine(line)} : {}),
        holder: {purpose: labTestPurpose(lanes), expectedMs: shard.loadMs},
      });
      activeRuns.push(run);
      touchedSessions.set(machine.name, {machine, sessionId: state.sessionId});

      let outcome;
      try {
        outcome = await run.done;
      } finally {
        inFlightCount -= 1;
      }
      const batchElapsed = Math.max(1, now() - batchStart);
      metrics.activeMs += batchElapsed;

      relayShardLines(shard, outcome, write);
      relayOutcomeExecutionReport(outcome, executionReportFile, liveRelay);
      const telemetry = parseBatchTelemetry(outcome.log);
      metrics.setupMs += telemetry.setupMs;
      if (telemetry.reused) metrics.checkoutsReused += 1;

      const verdicts = logVerdicts(batch.files, outcome.log);
      const timingSamples = [];
      for (const file of verdicts.green) {
        const expectedMs = costByFile.get(file)?.ms || 0;
        const actualMs = telemetry.durations.get(file) || expectedMs;
        metrics.completedFiles += 1;
        metrics.verifiedWorkMs += expectedMs;
        trackAttempt(file, actualMs);
        if (actualMs > 0) timingSamples.push({file, actualMs, expectedMs});
      }
      for (const file of verdicts.red) {
        const expectedMs = costByFile.get(file)?.ms || 0;
        const actualMs = telemetry.durations.get(file) || expectedMs;
        metrics.failedFiles += 1;
        trackAttempt(file, actualMs);
        if (!redByHost.has(machine.name)) redByHost.set(machine.name, {machine, files: new Set()});
        redByHost.get(machine.name).files.add(file);
      }
      if (timingSamples.length > 0 && typeof fleet.recordTiming === 'function') {
        await fleet.recordTiming(machine.name, machine.gapsKey, timingSamples);
      }

      const refusal = hostRefusal(shard, outcome, write);
      if (verdicts.unreported.length > 0) {
        const requeuedCosts = verdicts.unreported
          .map((file) => costByFile.get(file))
          .filter(Boolean);
        queue.unshift(...requeuedCosts);
        notifyQueue();
      }
      const disposition = classifyBatchDisposition({
        refusal, thermalRefusalLabel, outcome, verdicts,
      });
      await applyPostBatchPolicy({state, metrics, disposition, outcome, verdicts});
      notifyQueue();
    }
  };

  const runControllerLoop = async () => {
    if (!controllerHeadroom.fit || !controllerMachine) return 0;
    const metrics = hostMetrics.get(controllerMachine.name);
    let failureStatus = 0;
    for (;;) {
      if (queue.length === 0) {
        if (inFlightCount === 0 || queueDoneController.signal.aborted) return failureStatus;
        await waitForQueueEvent(QUEUE_POLL_MS);
        continue;
      }
      const batch = selectNextBatch({
        queue,
        machine: controllerMachine,
        fits,
        jobsOn,
        batchTargetMs,
        healthyWorkers: healthyWorkerCount(),
      });
      if (!batch) return failureStatus;
      inFlightCount += 1;
      metrics.batches += 1;
      const batchStart = now();
      let status;
      try {
        status = await runHere(batch.files);
      } finally {
        inFlightCount -= 1;
      }
      metrics.activeMs += Math.max(1, now() - batchStart);
      if (status !== 0 && failureStatus === 0) failureStatus = status;
      for (const cost of batch.costs) {
        if (status === 0) {
          metrics.completedFiles += 1;
          metrics.verifiedWorkMs += cost.ms;
        } else {
          metrics.failedFiles += 1;
        }
        trackAttempt(cost.file, cost.ms);
      }
      notifyQueue();
    }
  };

  let controllerLoopStatus = 0;
  try {
    const workerLoops = [...hostStates.values()].map((state) => runRemoteWorkerLoop(state));
    const controllerLoop = runControllerLoop().then((status) => {
      controllerLoopStatus = status;
    });
    const completionWatcher = (async () => {
      for (;;) {
        if (queue.length === 0 && inFlightCount === 0) {
          queueDoneController.abort();
          notifyQueue();
          return;
        }
        if (inFlightCount === 0 && !controllerHeadroom.fit && !anyRemoteEligibleForQueue()) {
          queueDoneController.abort();
          notifyQueue();
          return;
        }
        await waitForQueueEvent(QUEUE_POLL_MS);
      }
    })();

    await Promise.all([...workerLoops, controllerLoop, completionWatcher]);
  } finally {
    queueDoneController.abort();
    if (typeof cleanupSession === 'function' && touchedSessions.size > 0) {
      await Promise.all([...touchedSessions.values()].map(({machine, sessionId}) =>
        Promise.resolve().then(() => cleanupSession(machine, sessionId)).catch(() => {})));
    }
  }

  const settleFallback = async () => {
    const leftoverFiles = queue.splice(0).map((c) => c.file);
    const redEntries = [...redByHost.values()].map((entry) => ({
      machine: entry.machine,
      files: [...entry.files],
    }));
    const redCount = redEntries.reduce((sum, entry) => sum + entry.files.length, 0);
    let rerunStatus = 0;
    if (redCount > rerunCap) {
      write(OVER_CAP_LINE);
      rerunStatus = 1;
    } else if (redCount > 0) {
      const allRed = redEntries.flatMap((entry) => entry.files);
      for (const file of allRed) trackAttempt(file, costByFile.get(file)?.ms || 0);
      rerunStatus = await runHere(allRed);
      for (const {machine, files: redFiles} of redEntries) {
        const misses = redFiles.filter((file) => deps.lastGreen(file));
        if (misses.length > 0 && typeof fleet.record === 'function') {
          await fleet.record(machine.name, machine.gapsKey, misses);
        }
      }
    }
    let leftoverStatus = 0;
    if (leftoverFiles.length > 0) {
      const ctrlMetrics = controllerMachine ?
        (hostMetrics.get(controllerMachine.name) || createHostMetrics(controllerMachine)) : null;
      if (ctrlMetrics && !hostMetrics.has(controllerMachine.name)) {
        hostMetrics.set(controllerMachine.name, ctrlMetrics);
      }
      if (ctrlMetrics) ctrlMetrics.batches += 1;
      const leftoverStart = now();
      leftoverStatus = await runHere(leftoverFiles);
      if (ctrlMetrics) ctrlMetrics.activeMs += Math.max(1, now() - leftoverStart);
      for (const file of leftoverFiles) {
        const ms = costByFile.get(file)?.ms || 0;
        if (ctrlMetrics) {
          if (leftoverStatus === 0) {
            ctrlMetrics.completedFiles += 1;
            ctrlMetrics.verifiedWorkMs += ms;
          } else {
            ctrlMetrics.failedFiles += 1;
          }
        }
        trackAttempt(file, ms);
      }
    }
    return controllerLoopStatus || rerunStatus || leftoverStatus;
  };

  const finalStatus = await settleFallback();
  const metrics = computeFleetEfficiencyMetrics({
    wallMs: now() - startedAt,
    hostMetrics,
    repeatedFiles,
    repeatedMs,
    totalFiles: files.length,
  });
  write(formatFleetEfficiencyLine(metrics));
  const metricsFile = env[FLEET_METRICS_FILE_ENV];
  if (metricsFile) {
    fs.mkdirSync(path.dirname(metricsFile), {recursive: true});
    fs.writeFileSync(metricsFile, `${JSON.stringify(metrics, null, JSON_INDENT)}${NEWLINE}`, UTF8);
  }
  return {status: finalStatus, metrics};
}

export {
  DEFAULT_BATCH_TARGET_MS,
  DYNAMIC_BATCH_MS_ENV,
  FLEET_METRICS_FILE_ENV,
  selectNextBatch,
};
