// Continuous work-queue scheduler and periodic admission gate shared by
// scripts/run-classified-test-files.js and scripts/run-test-files.js.
//
// Keeps all lane workers continuously fed without chunk drain barriers while
// periodically re-checking the single thermal and controller-reservation owners
// before dispatching new files, never blocking active child processes.

import {randomUUID} from 'node:crypto';
import {readFileSync, rmSync, writeFileSync, writeSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {stringCollectionHas} from './checks/change-proof-string-collections.js';
import {
  HEADROOM,
  THERMAL_REFUSAL,
  THERMAL_REFUSAL_EXIT,
  THERMAL_SKIP_ENV,
  THERMAL_STATE,
  THERMAL_THRESHOLDS,
  createWorkerThermalReader,
  criticalAbortReason,
  formatThermalOutcome,
  isThermalCooled,
  isThermalCriticalAbort,
  readThermalHeadroom,
  waitForThermalHeadroomAsync,
} from './checks/wait-for-thermal-headroom.js';
import {
  CONTROLLER_RESERVATION_OUTCOME,
  CONTROLLER_RESERVATION_REFUSAL,
  CONTROLLER_RESERVATION_REFUSAL_EXIT,
  waitForControllerReservationClearAsync,
} from './lab/controller-reservation.js';

const numberParseInt = Number.parseInt;
const regExpExec = Function.call.bind(RegExp.prototype.exec);

const DISPATCH_GATE_INTERVAL_MS_ENV = 'LAGRANGE_DISPATCH_GATE_INTERVAL_MS';
const DISPATCH_GATE_THERMAL_ENV = 'LAGRANGE_DISPATCH_GATE_THERMAL';
const DISPATCH_GATE_REFUSAL_FILE_ENV = 'LAGRANGE_DISPATCH_REFUSAL_FILE';
const DISPATCH_GATE_THERMAL_ENABLED = '1';
const DISPATCH_GATE_WORKER = 'worker-native';
const WORKER_THERMAL_MODE_ENV = 'LAGRANGE_WORKER_THERMAL_MODE';
const WORKER_THERMAL_MODE = Object.freeze({
  STRICT_NATIVE: 'strict-native',
  PACED_UNMEASURABLE: 'paced-unmeasurable',
});
const WORKER_THERMAL_MAX_HOLD_MS_ENV = 'LAGRANGE_WORKER_THERMAL_MAX_HOLD_MS';
const DEFAULT_WORKER_THERMAL_MAX_HOLD_MS = 180_000;
const DEFAULT_WORKER_THERMAL_POLL_MS = 2000;
const WORKER_ACTION = Object.freeze({PROCEED: 'proceed', WAIT: 'wait', REFUSE: 'refuse'});
const WORKER_HOLD_PREFIX = 'thermal: watchdog hold - ';
const WORKER_HOLD_SUFFIX = ` (waiting until <= ${THERMAL_THRESHOLDS.CPU_RESUME_C}C)`;
const WORKER_COOLED_LINE = 'thermal: watchdog cooled - resuming';
const WORKER_MAX_HOLD_PREFIX = 'max thermal hold exceeded (';
const WORKER_MAX_HOLD_SUFFIX = ')';
const WORKER_MISSING_SENSORS = 'native thermal sensors unavailable';
const INVALID_WORKER_THERMAL_MODE = `invalid ${WORKER_THERMAL_MODE_ENV}: `;
const INVALID_WORKER_MAX_HOLD = `invalid ${WORKER_THERMAL_MAX_HOLD_MS_ENV}: `;
const WORKER_STOP_PIPE_ENV = 'LAGRANGE_WORKER_REFUSAL_PIPE';
const WORKER_STOP_PIPE = 3;
const SLEEP_BUFFER_BYTES = 4;
const SLEEP_INDEX = 0;
const SLEEP_EXPECTED = 0;
const INHERIT = 'inherit';
const STOP_EVENT = 'abort';
const NO_WORKER_GATE = null;
const WORKER_REFUSAL = `thermal: ${THERMAL_REFUSAL} - `;
const DEFAULT_DISPATCH_GATE_INTERVAL_MS = 60000;
const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/u;
const DECIMAL_RADIX = 10;
const NEWLINE = '\n';
const WORD_SEPARATOR = ' ';
const NO_INDEX = -1;
const UTF8_ENCODING = 'utf8';
const REFUSAL_FILE_PREFIX = 'lagrange-dispatch-refusal-';
const REFUSAL_FILE_SUFFIX = '.txt';
const UNKNOWN_ADMISSION_REFUSAL = 'admission-refused';
const INVALID_DISPATCH_GATE_INTERVAL_PROBLEM =
  `${DISPATCH_GATE_INTERVAL_MS_ENV} must be a positive integer, not: `;

const GATE_DECISION = Object.freeze({PROCEED: 'proceed', REFUSE: 'refuse'});
const PROCEED_GATE = Object.freeze({decision: GATE_DECISION.PROCEED});
const DISPATCH_REFUSAL_LABELS = Object.freeze([
  THERMAL_REFUSAL,
  CONTROLLER_RESERVATION_REFUSAL,
]);
const THERMAL_ONCE_OUTCOMES = Object.freeze([
  HEADROOM.UNMEASURABLE,
  HEADROOM.SKIPPED,
]);

/**
 * Parse a caller-supplied periodic dispatch-gate interval in milliseconds.
 * Returns null when unset and refuses malformed values rather than substituting
 * a silent default.
 * @param {Object} env
 * @return {number|null}
 */
function parseDispatchGateIntervalMs(env) {
  const raw = env[DISPATCH_GATE_INTERVAL_MS_ENV];
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || !regExpExec(POSITIVE_INTEGER_PATTERN, raw)) {
    throw new Error(`${INVALID_DISPATCH_GATE_INTERVAL_PROBLEM}${raw}`);
  }
  return numberParseInt(raw, DECIMAL_RADIX);
}

/**
 * Format the runner's canonical not-run refusal summary line.
 * @param {string} refusal
 * @param {string[]} notRun
 * @return {string}
 */
function formatNotRunLine(refusal, notRun) {
  return `# ${refusal}: ${notRun.length} file(s) not run: ` +
    `${notRun.join(WORD_SEPARATOR)}${NEWLINE}`;
}

function allocateDispatchRefusalPath() {
  return path.join(
    os.tmpdir(),
    `${REFUSAL_FILE_PREFIX}${process.pid}-${randomUUID()}${REFUSAL_FILE_SUFFIX}`,
  );
}

function writeDispatchRefusal(refusal, env = process.env) {
  const filePath = env[DISPATCH_GATE_REFUSAL_FILE_ENV];
  if (!filePath || !refusal || !stringCollectionHas(DISPATCH_REFUSAL_LABELS, refusal.refusal)) {
    return;
  }
  writeFileSync(filePath, `${refusal.refusal}${NEWLINE}`, UTF8_ENCODING);
}

function consumeDispatchRefusal(filePath) {
  if (!filePath) return null;
  try {
    const label = readFileSync(filePath, UTF8_ENCODING).trim();
    return stringCollectionHas(DISPATCH_REFUSAL_LABELS, label) ? label : null;
  } catch {
    return null;
  } finally {
    rmSync(filePath, {force: true});
  }
}

function reservationRefusal() {
  return {
    decision: GATE_DECISION.REFUSE,
    refusal: CONTROLLER_RESERVATION_REFUSAL,
    status: CONTROLLER_RESERVATION_REFUSAL_EXIT,
  };
}

function thermalRefusal() {
  return {
    decision: GATE_DECISION.REFUSE,
    refusal: THERMAL_REFUSAL,
    status: THERMAL_REFUSAL_EXIT,
  };
}

function supervisedWorker(env) {
  return env[DISPATCH_GATE_THERMAL_ENV] === DISPATCH_GATE_WORKER &&
    env[WORKER_STOP_PIPE_ENV] === String(WORKER_STOP_PIPE);
}

// The classified runner blocks in spawnSync. Its lane must be able to
// notify namespace init directly, even while other files are still active.
function workerLaneStdio(env) {
  return supervisedWorker(env) ? [INHERIT, INHERIT, INHERIT, WORKER_STOP_PIPE] : INHERIT;
}

function syncSleepMs(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(SLEEP_BUFFER_BYTES)),
    SLEEP_INDEX, SLEEP_EXPECTED, ms);
}

function asyncSleepMs(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveWorkerThermalMode(env) {
  const raw = env?.[WORKER_THERMAL_MODE_ENV];
  if (raw === undefined || raw === '') {
    return {ok: true, mode: WORKER_THERMAL_MODE.STRICT_NATIVE};
  }
  if (raw === WORKER_THERMAL_MODE.STRICT_NATIVE ||
      raw === WORKER_THERMAL_MODE.PACED_UNMEASURABLE) {
    return {ok: true, mode: raw};
  }
  return {ok: false, reason: `${INVALID_WORKER_THERMAL_MODE}${String(raw)}`};
}

function resolveWorkerMaxHoldMs(env, override) {
  const raw = env?.[WORKER_THERMAL_MAX_HOLD_MS_ENV];
  if (override !== undefined) {
    return typeof override === 'number' && Number.isFinite(override) && override >= 0 ?
      {ok: true, value: override} :
      {ok: false, reason: `${INVALID_WORKER_MAX_HOLD}${String(override)}`};
  } else if (raw === undefined || raw === '') {
    return {ok: true, value: DEFAULT_WORKER_THERMAL_MAX_HOLD_MS};
  } else if (typeof raw !== 'string' || !regExpExec(POSITIVE_INTEGER_PATTERN, raw)) {
    return {ok: false, reason: `${INVALID_WORKER_MAX_HOLD}${String(raw)}`};
  }
  return {ok: true, value: numberParseInt(raw, DECIMAL_RADIX)};
}

function classifyWorkerReading(reading, mode, holding) {
  let verdict;
  if (!reading || reading.state === THERMAL_STATE.UNMEASURABLE) {
    verdict = !holding && mode === WORKER_THERMAL_MODE.PACED_UNMEASURABLE ?
      {action: WORKER_ACTION.PROCEED} :
      {action: WORKER_ACTION.REFUSE, reason: reading?.reason || WORKER_MISSING_SENSORS};
  } else if (isThermalCriticalAbort(reading)) {
    verdict = {action: WORKER_ACTION.REFUSE, reason: criticalAbortReason(reading)};
  } else if (holding) {
    verdict = reading.state === THERMAL_STATE.OK && isThermalCooled(reading) ?
      {action: WORKER_ACTION.PROCEED} :
      {action: WORKER_ACTION.WAIT, reason: reading.reason};
  } else {
    verdict = reading.state === THERMAL_STATE.OK ?
      {action: WORKER_ACTION.PROCEED} :
      {action: WORKER_ACTION.WAIT, reason: reading.reason};
  }
  return verdict;
}

function refuseWorkerAdmission(env, write, stop, reason) {
  if (supervisedWorker(env)) writeSync(WORKER_STOP_PIPE, reason);
  else write(WORKER_REFUSAL + reason + NEWLINE);
  const refusal = thermalRefusal();
  stop?.abort(refusal);
  return refusal;
}

function resolveWorkerAdmissionConfig(env, options) {
  const modeCheck = resolveWorkerThermalMode(env);
  const holdCheck = modeCheck.ok ? resolveWorkerMaxHoldMs(env, options.maxHoldMs) : null;
  let config;
  if (!modeCheck.ok) {
    config = {ok: false, reason: modeCheck.reason};
  } else if (!holdCheck.ok) {
    config = {ok: false, reason: holdCheck.reason};
  } else {
    config = {
      ok: true,
      mode: modeCheck.mode,
      maxHoldMs: holdCheck.value,
      pollMs: options.pollMs ?? DEFAULT_WORKER_THERMAL_POLL_MS,
      now: options.now || Date.now,
    };
  }
  return config;
}

function workerAdmission(env, write, sources, stop, options = {}) {
  if (env[DISPATCH_GATE_THERMAL_ENV] !== DISPATCH_GATE_WORKER) return NO_WORKER_GATE;
  const config = resolveWorkerAdmissionConfig(env, options);
  if (!config.ok) return () => refuseWorkerAdmission(env, write, stop, config.reason);
  const read = createWorkerThermalReader(sources);
  const sleep = options.sleep || syncSleepMs;
  return () => {
    let holding = false;
    let startedAt = 0;
    while (true) {
      if (stop?.signal.aborted) return stop.signal.reason;
      const verdict = classifyWorkerReading(read(), config.mode, holding);
      if (verdict.action === WORKER_ACTION.PROCEED) {
        if (holding) write(`${WORKER_COOLED_LINE}${NEWLINE}`);
        return PROCEED_GATE;
      }
      if (verdict.action === WORKER_ACTION.REFUSE) {
        return refuseWorkerAdmission(env, write, stop, verdict.reason);
      }
      if (!holding) {
        holding = true;
        startedAt = config.now();
        write(`${WORKER_HOLD_PREFIX}${verdict.reason}${WORKER_HOLD_SUFFIX}${NEWLINE}`);
      }
      const remaining = config.maxHoldMs - (config.now() - startedAt);
      if (remaining <= 0) {
        return refuseWorkerAdmission(
          env, write, stop, `${WORKER_MAX_HOLD_PREFIX}${verdict.reason}${WORKER_MAX_HOLD_SUFFIX}`,
        );
      }
      sleep(Math.min(config.pollMs, remaining));
    }
  };
}

function workerAdmissionAsync(env, write, sources, stop, options = {}) {
  if (env[DISPATCH_GATE_THERMAL_ENV] !== DISPATCH_GATE_WORKER) return NO_WORKER_GATE;
  const config = resolveWorkerAdmissionConfig(env, options);
  if (!config.ok) return async () => refuseWorkerAdmission(env, write, stop, config.reason);
  const read = createWorkerThermalReader(sources);
  const sleep = options.sleep || asyncSleepMs;
  return async () => {
    let holding = false;
    let startedAt = 0;
    while (true) {
      if (stop?.signal.aborted) return stop.signal.reason;
      const verdict = classifyWorkerReading(read(), config.mode, holding);
      if (verdict.action === WORKER_ACTION.PROCEED) {
        if (holding) write(`${WORKER_COOLED_LINE}${NEWLINE}`);
        return PROCEED_GATE;
      }
      if (verdict.action === WORKER_ACTION.REFUSE) {
        return refuseWorkerAdmission(env, write, stop, verdict.reason);
      }
      if (!holding) {
        holding = true;
        startedAt = config.now();
        write(`${WORKER_HOLD_PREFIX}${verdict.reason}${WORKER_HOLD_SUFFIX}${NEWLINE}`);
      }
      const remaining = config.maxHoldMs - (config.now() - startedAt);
      if (remaining <= 0) {
        return refuseWorkerAdmission(
          env, write, stop, `${WORKER_MAX_HOLD_PREFIX}${verdict.reason}${WORKER_MAX_HOLD_SUFFIX}`,
        );
      }
      await sleep(Math.min(config.pollMs, remaining));
    }
  };
}

function unskippedThermalEnv(env) {
  const next = {...env};
  delete next[THERMAL_SKIP_ENV];
  return next;
}

/**
 * Create a periodic async admission gate for continuous worker dispatch.
 * Calls both single owners (controller-reservation and wait-for-thermal-headroom)
 * only once `intervalMs` has elapsed since initialization or the previous check.
 * @param {{env?: Object, write?: Function, thermalSources?: Object,
 *   thermalSleep?: Function, reservationOptions?: Object, now?: Function,
 *   intervalMs?: number, checkThermal?: boolean,
 *   initialLastGateAt?: number}} [options]
 * @return {{isDue: Function, admit: Function}}
 */
function createPeriodicDispatchGate({
  env = process.env,
  write = (text) => process.stdout.write(text),
  thermalSources = {},
  thermalSleep,
  workerPollMs,
  workerMaxHoldMs,
  reservationOptions = {},
  now = Date.now,
  intervalMs = DEFAULT_DISPATCH_GATE_INTERVAL_MS,
  checkThermal = true,
  initialLastGateAt = now(),
} = {}) {
  let lastGateAt = initialLastGateAt;
  let announcedOnce = false;
  const log = (line) => write(`${line}${NEWLINE}`);
  const thermalEnv = unskippedThermalEnv(env);
  const stop = new AbortController();
  const admitFile = workerAdmissionAsync(env, write, thermalSources, stop, {
    sleep: thermalSleep,
    pollMs: workerPollMs,
    maxHoldMs: workerMaxHoldMs,
    now,
  });

  async function admit() {
    const window = await waitForControllerReservationClearAsync({
      ...reservationOptions,
      env,
      log,
    });
    if (window.outcome === CONTROLLER_RESERVATION_OUTCOME.REFUSED) {
      lastGateAt = now();
      return reservationRefusal();
    }
    if (admitFile || !checkThermal) {
      lastGateAt = now();
      return PROCEED_GATE;
    }
    const result = await waitForThermalHeadroomAsync({
      env: thermalEnv,
      ...(thermalSleep ? {sleep: thermalSleep} : {}),
      read: () => readThermalHeadroom(thermalSources),
      log,
    });
    const once = stringCollectionHas(THERMAL_ONCE_OUTCOMES, result.outcome);
    if (!once || !announcedOnce) write(`${formatThermalOutcome(result)}${NEWLINE}`);
    if (once) announcedOnce = true;
    lastGateAt = now();
    return result.outcome === HEADROOM.EXHAUSTED ? thermalRefusal() : PROCEED_GATE;
  }

  return {
    admitFile,
    workerSignal: admitFile ? stop.signal : null,
    isDue: () => now() - lastGateAt >= intervalMs,
    admit,
  };
}

/**
 * Build a periodic dispatch gate from the classified runner's environment
 * contract, or null when invoked standalone without a gate interval.
 * @param {Object} [env]
 * @param {{write?: Function, now?: Function}} [options]
 * @return {{isDue: Function, admit: Function}|null}
 */
function dispatchGateFromEnv(env = process.env, options = {}) {
  const intervalMs = parseDispatchGateIntervalMs(env);
  if (intervalMs === null) return null;
  const checkThermal = env[DISPATCH_GATE_THERMAL_ENV] === DISPATCH_GATE_THERMAL_ENABLED;
  return createPeriodicDispatchGate({
    ...options,
    env,
    intervalMs,
    checkThermal,
  });
}

function createIndexClaimer(fileCount, dispatchGate) {
  let nextFileIndex = 0;
  let refusal = null;
  let pendingGate = null;

  async function runSingleFlight(checkPromise) {
    pendingGate = checkPromise;
    let admission;
    try {
      admission = await checkPromise;
    } finally {
      if (pendingGate === checkPromise) pendingGate = null;
    }
    if (admission?.decision === GATE_DECISION.REFUSE) refusal = admission;
    return admission;
  }

  async function claim() {
    while (refusal === null && nextFileIndex < fileCount) {
      if (!dispatchGate) return nextFileIndex++;
      if (pendingGate !== null) {
        await pendingGate;
        continue;
      }
      if (dispatchGate.isDue()) {
        await runSingleFlight(dispatchGate.admit());
        continue;
      }
      // Each actual worker claim requires a fresh native sample even
      // between reservation checks. A refusal stops the shared queue.
      if (dispatchGate.admitFile) {
        const admission = await runSingleFlight(Promise.resolve(dispatchGate.admitFile()));
        if (refusal !== null || admission?.decision === GATE_DECISION.REFUSE) {
          return NO_INDEX;
        }
      }
      return nextFileIndex++;
    }
    return NO_INDEX;
  }

  return {
    claim,
    state: () => ({nextFileIndex, refusal}),
  };
}

/**
 * Execute `files` through a continuous `jobs`-wide worker pool in exact input
 * order, consulting `dispatchGate` single-flight whenever its interval elapses
 * before starting new files. An SSH worker thermal stop invalidates active
 * files immediately. Other gates allow in-flight files to settle.
 * @param {string[]} files
 * @param {{jobs: number, runFile: Function, onSettled?: Function,
 *   dispatchGate?: {isDue: Function, admit: Function}|null}} options
 * @return {Promise<{results: Object[], notRun: string[], refusal: Object|null}>}
 */
async function runContinuousQueue(files, {jobs, runFile, onSettled = null,
  dispatchGate = null}) {
  const workerCount = Math.min(jobs, files.length);
  const settledByIndex = new Array(files.length);
  const claimer = createIndexClaimer(files.length, dispatchGate);
  const signal = dispatchGate?.workerSignal;

  const worker = async () => {
    for (;;) {
      const index = await claimer.claim();
      if (index === NO_INDEX || signal?.aborted) return;
      const result = signal ? await runFile(files[index], signal) : await runFile(files[index]);
      if (signal?.aborted) return;
      settledByIndex[index] = result;
      if (onSettled) onSettled(result);
    }
  };

  const running = Promise.all(Array.from({length: workerCount}, worker));
  if (signal) {
    const stopped = new Promise((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener(STOP_EVENT, resolve, {once: true});
    });
    await Promise.race([running, stopped]);
  } else await running;
  const results = [];
  const notRun = [];
  for (let index = 0; index < settledByIndex.length; index += 1) {
    if (settledByIndex[index] === undefined) notRun.push(files[index]);
    else results.push(settledByIndex[index]);
  }
  const {nextFileIndex, refusal} = claimer.state();
  return {results, notRun: signal?.aborted ? notRun : files.slice(nextFileIndex),
    refusal: signal?.reason ?? refusal};
}

export {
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
  createPeriodicDispatchGate,
  dispatchGateFromEnv,
  formatNotRunLine,
  parseDispatchGateIntervalMs,
  runContinuousQueue,
  WORKER_STOP_PIPE, WORKER_STOP_PIPE_ENV,
  WORKER_THERMAL_MODE, WORKER_THERMAL_MODE_ENV,
  resolveWorkerMaxHoldMs, resolveWorkerThermalMode,
  workerAdmission, workerLaneStdio,
  writeDispatchRefusal,
};
