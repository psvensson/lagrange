// Load, reservation, and thermal admission staging gate for controller work
// such as landing import-graph verification and continuation re-runs.
//
// Foreign controller reservations and exhausted thermal headroom ALWAYS fail
// closed with explicit named outcomes and are never bypassed by
// LAGRANGE_SKIP_LOAD_GATE=1. LAGRANGE_SKIP_LOAD_GATE=1 skips only the 1-minute
// CPU load average wait once controller admission and thermal headroom are clear.

import os from 'node:os';
import process from 'node:process';

import {
  CONTROLLER_RESERVATION_OUTCOME,
  activeForeignReservation,
  formatReservationOutcome,
  formatReservationReason,
} from '../lab/controller-reservation.js';
import {
  HEADROOM,
  formatThermalOutcome,
  waitForThermalHeadroom,
} from './wait-for-thermal-headroom.js';

const objectFreeze = Object.freeze;
const atomicsWait = Atomics.wait;
const mathMax = Math.max;
const mathMin = Math.min;
const numberToFixed = Function.call.bind(Number.prototype.toFixed);

const LOAD_HEADROOM_OUTCOME = objectFreeze({
  CLEAR: 'clear',
  RESERVATION_REFUSED: 'reservation-refused',
  THERMAL_REFUSED: 'thermal-refused',
  LOAD_TIMEOUT: 'load-timeout',
  SKIPPED: 'skipped',
});
const SKIP_ENV = 'LAGRANGE_SKIP_LOAD_GATE';
const ENABLED_ENV_VALUE = '1';
const HEADROOM_FRACTION = 0.75;
const DEFAULT_MAX_WAIT_MS = 120_000;
const DEFAULT_POLL_MS = 5_000;
const LOAD_INDEX_ONE_MINUTE = 0;
const LOAD_DIGITS = 2;
const INT32_BYTES = 4;
const NEWLINE = '\n';
const WAIT_MESSAGE_PREFIX = 'load-gate: waiting for load < ';
const WAIT_MESSAGE_NOW = ' (now ';
const WAIT_MESSAGE_SUFFIX = ')\n';
const GAVE_UP_MESSAGE_PREFIX = 'load-gate: load still ';
const GAVE_UP_MESSAGE_INFIX = ' after ';
const GAVE_UP_MESSAGE_SUFFIX = ' ms - running the verify anyway\n';
const RESERVATION_WAIT_PREFIX = 'load-gate: waiting while controller ';
const RESERVATION_WAIT_SUFFIX = '\n';

function defaultLoadThreshold(cpuCount = os.cpus().length) {
  return mathMax(1, cpuCount * HEADROOM_FRACTION);
}

function sampleOneMinuteLoad() {
  return os.loadavg()[LOAD_INDEX_ONE_MINUTE];
}

// Synchronous, allocation-free sleep for the synchronous landing preflight.
function sleepSync(ms) {
  atomicsWait(new Int32Array(new SharedArrayBuffer(INT32_BYTES)), 0, 0, ms);
}

function skipRequested(env) {
  return env[SKIP_ENV] === ENABLED_ENV_VALUE;
}

function logWaitStep(log, reservation, threshold, load) {
  if (reservation !== null) {
    log(`${RESERVATION_WAIT_PREFIX}${formatReservationReason(reservation)}` +
      `${RESERVATION_WAIT_SUFFIX}`);
    return;
  }
  log(`${WAIT_MESSAGE_PREFIX}${numberToFixed(threshold, LOAD_DIGITS)}` +
    `${WAIT_MESSAGE_NOW}${numberToFixed(load, LOAD_DIGITS)}${WAIT_MESSAGE_SUFFIX}`);
}

function logReservationRefusal(log, reservation, waitedMs) {
  const line = formatReservationOutcome({
    outcome: CONTROLLER_RESERVATION_OUTCOME.REFUSED,
    waitedMs,
    reservation,
    reason: formatReservationReason(reservation),
  });
  log(`${line}${NEWLINE}`);
}

function logLoadTimeout(log, load, waitedMs) {
  log(`${GAVE_UP_MESSAGE_PREFIX}${numberToFixed(load, LOAD_DIGITS)}` +
    `${GAVE_UP_MESSAGE_INFIX}${waitedMs}${GAVE_UP_MESSAGE_SUFFIX}`);
}

function buildGateResult(outcome, {
  reserved = false,
  reservation = null,
  thermal = null,
  waitedMs = 0,
  load = null,
  skipped = false,
}) {
  return {outcome, reserved, reservation, thermal, waitedMs, load, skipped};
}

const DEFAULT_OPTIONS = objectFreeze({
  maxWaitMs: DEFAULT_MAX_WAIT_MS,
  pollMs: DEFAULT_POLL_MS,
  sample: sampleOneMinuteLoad,
  sleep: sleepSync,
  log: (line) => process.stderr.write(line),
});

function resolveGateOptions(options) {
  const opts = {...DEFAULT_OPTIONS, env: process.env, ...options};
  const threshold = opts.threshold ?? defaultLoadThreshold();
  const checkReservation = opts.checkReservation ??
    (() => activeForeignReservation({env: opts.env}));
  const checkThermal = opts.checkThermal ??
    (() => waitForThermalHeadroom({attempts: 0, env: opts.env}));
  return {...opts, threshold, checkReservation, checkThermal};
}

function waitForReservationWindow(opts) {
  let waitedMs = 0;
  let reservation = opts.checkReservation();
  while (reservation !== null && waitedMs < opts.maxWaitMs) {
    logWaitStep(opts.log, reservation, opts.threshold, null);
    const step = mathMin(opts.pollMs, opts.maxWaitMs - waitedMs);
    if (step <= 0) break;
    opts.sleep(step);
    waitedMs += step;
    reservation = opts.checkReservation();
  }
  return {reservation, waitedMs};
}

function finalizeLoadWait(opts, {reservation, thermal, load, waitedMs}) {
  if (reservation !== null) {
    logReservationRefusal(opts.log, reservation, waitedMs);
    return buildGateResult(LOAD_HEADROOM_OUTCOME.RESERVATION_REFUSED, {
      reserved: true, reservation, thermal: null, waitedMs, load, skipped: false,
    });
  }
  if (thermal?.outcome === HEADROOM.EXHAUSTED) {
    opts.log(`${formatThermalOutcome(thermal)}${NEWLINE}`);
    return buildGateResult(LOAD_HEADROOM_OUTCOME.THERMAL_REFUSED, {
      reserved: false, reservation: null, thermal, waitedMs, load, skipped: false,
    });
  }
  if (load >= opts.threshold) {
    logLoadTimeout(opts.log, load, waitedMs);
    return buildGateResult(LOAD_HEADROOM_OUTCOME.LOAD_TIMEOUT, {
      reserved: false, reservation: null, thermal, waitedMs, load, skipped: false,
    });
  }
  return buildGateResult(LOAD_HEADROOM_OUTCOME.CLEAR, {
    reserved: false, reservation: null, thermal, waitedMs, load, skipped: false,
  });
}

// Waits boundedly for any foreign controller reservation to clear, verifies
// thermal headroom (both fail closed, never bypassed by LAGRANGE_SKIP_LOAD_GATE),
// and then waits for 1-minute CPU load under threshold unless load-gate skip is set.
function waitForLoadHeadroomSync(options = {}) {
  const opts = resolveGateOptions(options);
  const window = waitForReservationWindow(opts);
  let waitedMs = window.waitedMs;
  let reservation = window.reservation;
  if (reservation !== null) {
    logReservationRefusal(opts.log, reservation, waitedMs);
    return buildGateResult(LOAD_HEADROOM_OUTCOME.RESERVATION_REFUSED, {
      reserved: true, reservation, thermal: null, waitedMs, load: null, skipped: false,
    });
  }
  let thermal = opts.checkThermal();
  if (thermal?.outcome === HEADROOM.EXHAUSTED) {
    opts.log(`${formatThermalOutcome(thermal)}${NEWLINE}`);
    return buildGateResult(LOAD_HEADROOM_OUTCOME.THERMAL_REFUSED, {
      reserved: false, reservation: null, thermal, waitedMs, load: null, skipped: false,
    });
  }
  if (skipRequested(opts.env)) {
    return buildGateResult(LOAD_HEADROOM_OUTCOME.SKIPPED, {
      reserved: false, reservation: null, thermal, waitedMs, load: null, skipped: true,
    });
  }
  let load = opts.sample();
  while ((reservation !== null || load >= opts.threshold) && waitedMs < opts.maxWaitMs) {
    logWaitStep(opts.log, reservation, opts.threshold, load);
    const step = mathMin(opts.pollMs, opts.maxWaitMs - waitedMs);
    if (step <= 0) break;
    opts.sleep(step);
    waitedMs += step;
    reservation = opts.checkReservation();
    if (reservation !== null) continue;
    thermal = opts.checkThermal();
    if (thermal?.outcome === HEADROOM.EXHAUSTED) break;
    load = opts.sample();
  }
  return finalizeLoadWait(opts, {reservation, thermal, load, waitedMs});
}

export {
  LOAD_HEADROOM_OUTCOME,
  defaultLoadThreshold,
  waitForLoadHeadroomSync,
};
