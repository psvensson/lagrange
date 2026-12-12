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
  createWorkerThermalReader,
  formatThermalOutcome,
  readThermalHeadroom,
  waitForThermalHeadroomAsync,
} from './checks/wait-for-thermal-headroom.js';
import {
  CONTROLLER_RESERVATION_OUTCOME,
  CONTROLLER_RESERVATION_REFUSAL,
  CONTROLLER_RESERVATION_REFUSAL_EXIT,
  waitForControllerReservationClearAsync,
} from './lab/controller-reservation.js';
import {readHostThermalPolicyFromEnv} from './lab/fleet-host-policy.js';

const numberParseInt = Number.parseInt;
const regExpExec = Function.call.bind(RegExp.prototype.exec);

const DISPATCH_GATE_INTERVAL_MS_ENV = 'LAGRANGE_DISPATCH_GATE_INTERVAL_MS';
const DISPATCH_GATE_THERMAL_ENV = 'LAGRANGE_DISPATCH_GATE_THERMAL';
const DISPATCH_GATE_REFUSAL_FILE_ENV = 'LAGRANGE_DISPATCH_REFUSAL_FILE';
const DISPATCH_GATE_THERMAL_ENABLED = '1';
const DISPATCH_GATE_WORKER = 'worker-native';
const WORKER_STOP_PIPE_ENV = 'LAGRANGE_WORKER_REFUSAL_PIPE';
const WORKER_STOP_PIPE = 3;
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

function workerAdmission(env, write, sources, stop) {
  if (env[DISPATCH_GATE_THERMAL_ENV] !== DISPATCH_GATE_WORKER) return NO_WORKER_GATE;
  const hostPolicy = readHostThermalPolicyFromEnv(env);
  const read = createWorkerThermalReader({...sources, env});
  return () => {
    if (stop?.signal.aborted) return stop.signal.reason;
    const reading = read();
    if (reading.state === THERMAL_STATE.OK) return PROCEED_GATE;
    if (reading.state === THERMAL_STATE.UNMEASURABLE && hostPolicy.allowUnmeasuredThermal) {
      return PROCEED_GATE;
    }
    if (supervisedWorker(env)) writeSync(WORKER_STOP_PIPE, reading.reason);
    else write(WORKER_REFUSAL + reading.reason + NEWLINE);
    const refusal = thermalRefusal();
    stop?.abort(refusal);
    return refusal;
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
  const admitFile = workerAdmission(env, write, thermalSources, stop);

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

  async function runSingleFlightGate() {
    const check = dispatchGate.admit();
    pendingGate = check;
    let admission;
    try {
      admission = await check;
    } finally {
      if (pendingGate === check) pendingGate = null;
    }
    if (admission.decision === GATE_DECISION.REFUSE) refusal = admission;
  }

  async function claim() {
    while (refusal === null && nextFileIndex < fileCount) {
      if (!dispatchGate) return nextFileIndex++;
      if (pendingGate !== null) {
        await pendingGate;
        continue;
      }
      if (dispatchGate.isDue()) {
        await runSingleFlightGate();
        continue;
      }
      // Each actual worker claim requires a fresh native sample even
      // between reservation checks. A refusal stops the shared queue.
      const admission = dispatchGate.admitFile?.();
      if (admission?.decision === GATE_DECISION.REFUSE) {
        refusal = admission;
        return NO_INDEX;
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
  workerAdmission, workerLaneStdio,
  writeDispatchRefusal,
};
