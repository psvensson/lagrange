// Controller heavy-job reservation owner: protects publication and benchmark
// windows on the controller without a separate scheduler daemon.
// Leases live under `${LAB_LOCK_DIR:-$HOME/.lab}/controller-reservations/`.
// Stale/dead PID leases auto-prune via `isLockStale` (`../solve/landing-lock.js`);
// holders pass `LAGRANGE_CONTROLLER_WINDOW_TOKEN` so own children never self-block.

import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {inspectPidIdentity, isLockStale} from '../solve/landing-lock.js';

const objectFreeze = Object.freeze;
const atomicsWait = Atomics.wait;
const arraySort = Function.call.bind(Array.prototype.sort);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const mathMin = Math.min;
const numberIsFinite = Number.isFinite;
const numberIsInteger = Number.isInteger;

const LAB_LOCK_DIR_ENV = 'LAB_LOCK_DIR';
const HOME_ENV = 'HOME';
const DEFAULT_LAB_DIR = '.lab';
const RESERVATION_SUBDIR = 'controller-reservations';
const CONTROLLER_WINDOW_TOKEN_ENV = 'LAGRANGE_CONTROLLER_WINDOW_TOKEN';
const CONTROLLER_RESERVATION_REFUSAL = 'controller-reservation-active';
const CONTROLLER_RESERVATION_REFUSAL_LINE =
  /^(?:controller-reservation: |# )controller-reservation-active\b/mu;
const CONTROLLER_RESERVATION_REFUSAL_EXIT = 75;
const CONTROLLER_RESERVATION_KIND = objectFreeze({PUBLICATION: 'publication', BENCHMARK: 'benchmark'});
const CONTROLLER_RESERVATION_OUTCOME = objectFreeze({
  CLEAR: 'reservation-clear', REFUSED: 'reservation-refused',
});
const RESERVATION_PRIORITY = 'high';
const TEXT_ENCODING = 'utf8';
const HEX_ENCODING = 'hex';
const TOKEN_BYTES = 12;
const INT32_BYTES = 4;
const DEFAULT_MAX_WAIT_MS = 120000;
const DEFAULT_POLL_MS = 5000;
const LEASE_PREFIX = 'pid-';
const LEASE_SEPARATOR = '-';
const LEASE_SUFFIX = '.json';
const TEMP_PREFIX = '.';
const TEMP_SUFFIX = '.tmp';
const NEWLINE = '\n';
const NO_ENTRY_ERROR = 'ENOENT';
const RESERVED_BY_PREFIX = 'reserved by ';
const PURPOSE_SEPARATOR = ': ';
const CLEAR_REASON = 'no active foreign controller reservation';
const LINE_PREFIX = 'controller-reservation: ';
const HOLD_LABEL = 'waiting while ';
const OPEN_PAREN = ' (';
const BUDGET_SEPARATOR = ' ms / ';
const MS_CLOSE = ' ms)';
const REFUSED_INFIX = ' - still ';
const AFTER_INFIX = ' after ';
const MS_SUFFIX = ' ms';
const INVALID_KIND_PREFIX = 'controller-reservation: invalid kind: ';
const INVALID_PURPOSE_PROBLEM = 'controller-reservation: purpose must be a non-empty string';
const SIGNAL_EXIT = 'exit';
const RELEASE_SIGNALS = objectFreeze(['SIGINT', 'SIGTERM', 'SIGHUP']);

function sleepSync(ms) {
  atomicsWait(new Int32Array(new SharedArrayBuffer(INT32_BYTES)), 0, 0, ms);
}

function sleepAsync(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const DEFAULT_QUERY = objectFreeze({dir: null, now: Date.now, inspectPid: inspectPidIdentity});
const DEFAULT_ACQUIRE = objectFreeze({
  ...DEFAULT_QUERY, sha: null, expectedMinutes: null, registerSignalHandlers: true,
});
const DEFAULT_WAIT = objectFreeze({
  ...DEFAULT_QUERY, maxWaitMs: DEFAULT_MAX_WAIT_MS, pollMs: DEFAULT_POLL_MS,
  sleep: sleepSync, log: () => {},
});

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function resolveReservationDir(options = {}) {
  const env = options.env || process.env;
  if (nonEmptyString(options.dir)) return options.dir;
  const labDir = env[LAB_LOCK_DIR_ENV];
  const homeDir = nonEmptyString(env[HOME_ENV]) ? env[HOME_ENV] : os.homedir();
  const baseDir = nonEmptyString(labDir) ? labDir : path.join(homeDir, DEFAULT_LAB_DIR);
  return path.join(baseDir, RESERVATION_SUBDIR);
}

function unlinkQuietly(filePath) {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (error) {
    return error?.code === NO_ENTRY_ERROR;
  }
}

function isValidKind(kind) {
  return kind === CONTROLLER_RESERVATION_KIND.PUBLICATION ||
    kind === CONTROLLER_RESERVATION_KIND.BENCHMARK;
}

function isValidLeaseRecord(record) {
  return Boolean(record) && typeof record === 'object' && nonEmptyString(record.token) &&
    isValidKind(record.kind) && numberIsInteger(record.pid) && record.pid > 0 &&
    numberIsFinite(record.createdAt) && nonEmptyString(record.purpose);
}

function parseLeaseContent(content) {
  try {
    return JSON.parse(content);
  } catch (_error) {
    return null;
  }
}

function readAndPruneLease(filePath, nowMs, inspectPid) {
  let content;
  try {
    content = fs.readFileSync(filePath, TEXT_ENCODING);
  } catch (error) {
    if (error?.code === NO_ENTRY_ERROR) return null;
    throw error;
  }
  const record = parseLeaseContent(content);
  if (!isValidLeaseRecord(record) || isLockStale(record, nowMs, inspectPid)) {
    unlinkQuietly(filePath);
    return null;
  }
  return record;
}

function readReservationEntries(leaseDir) {
  try {
    return arraySort(fs.readdirSync(leaseDir));
  } catch (error) {
    if (error?.code === NO_ENTRY_ERROR) return [];
    throw error;
  }
}

function isLeaseFilename(name) {
  return !stringStartsWith(name, TEMP_PREFIX) && stringEndsWith(name, LEASE_SUFFIX);
}

function isForeignRecord(record, callerToken) {
  return Boolean(record) && !(nonEmptyString(callerToken) && record.token === callerToken);
}

function activeForeignReservation(options = {}) {
  const opts = {...DEFAULT_QUERY, env: process.env, ...options};
  const leaseDir = resolveReservationDir(opts);
  const entries = readReservationEntries(leaseDir);
  const callerToken = opts.env[CONTROLLER_WINDOW_TOKEN_ENV];
  const nowMs = opts.now();
  let foreign = null;
  for (let index = 0; index < entries.length; index += 1) {
    if (!isLeaseFilename(entries[index])) continue;
    const record = readAndPruneLease(path.join(leaseDir, entries[index]), nowMs, opts.inspectPid);
    if (foreign === null && isForeignRecord(record, callerToken)) foreign = record;
  }
  return foreign;
}

function formatReservationReason(reservation) {
  return `${RESERVED_BY_PREFIX}${reservation.kind}${PURPOSE_SEPARATOR}${reservation.purpose}`;
}

function formatReservationOutcome(result) {
  if (result.outcome === CONTROLLER_RESERVATION_OUTCOME.REFUSED) {
    return `${LINE_PREFIX}${CONTROLLER_RESERVATION_REFUSAL}${REFUSED_INFIX}${result.reason}` +
      `${AFTER_INFIX}${result.waitedMs}${MS_SUFFIX}`;
  }
  return `${LINE_PREFIX}${result.outcome}`;
}

const activeLeases = [];
const sharedSignalHandlers = [];
let signalHandlersAttached = false;
let sharedExitHandler = null;

function releaseAllActiveLeases() {
  while (activeLeases.length > 0) {
    activeLeases[activeLeases.length - 1].release();
  }
}

function detachSharedHandlers() {
  if (!signalHandlersAttached) return;
  signalHandlersAttached = false;
  if (sharedExitHandler) {
    process.off(SIGNAL_EXIT, sharedExitHandler);
    sharedExitHandler = null;
  }
  for (let index = 0; index < sharedSignalHandlers.length; index += 1) {
    process.off(sharedSignalHandlers[index][0], sharedSignalHandlers[index][1]);
  }
  sharedSignalHandlers.length = 0;
}

function attachSharedHandlers() {
  if (signalHandlersAttached) return;
  signalHandlersAttached = true;
  sharedExitHandler = () => releaseAllActiveLeases();
  process.once(SIGNAL_EXIT, sharedExitHandler);
  for (let index = 0; index < RELEASE_SIGNALS.length; index += 1) {
    const signal = RELEASE_SIGNALS[index];
    const onSignal = () => {
      if (process.listenerCount(signal) > 1) return;
      releaseAllActiveLeases();
      process.kill(process.pid, signal);
    };
    process.on(signal, onSignal);
    sharedSignalHandlers[sharedSignalHandlers.length] = [signal, onSignal];
  }
}

function registerActiveLease(entry) {
  activeLeases[activeLeases.length] = entry;
  attachSharedHandlers();
}

function unregisterActiveLease(entry) {
  for (let index = 0; index < activeLeases.length; index += 1) {
    if (activeLeases[index] !== entry) continue;
    for (let shift = index; shift < activeLeases.length - 1; shift += 1) {
      activeLeases[shift] = activeLeases[shift + 1];
    }
    activeLeases.length -= 1;
    break;
  }
  if (activeLeases.length === 0) detachSharedHandlers();
}

function buildLeaseRecord(opts, nowMs, token) {
  const identity = opts.inspectPid(process.pid) || {};
  return {
    token, kind: opts.kind, priority: RESERVATION_PRIORITY, pid: process.pid,
    pidStartTime: identity.pidStartTime ?? null, pidNamespace: identity.pidNamespace ?? null,
    purpose: opts.purpose, sha: nonEmptyString(opts.sha) ? opts.sha : null,
    startedAt: new Date(nowMs).toISOString(), createdAt: nowMs,
    expectedMinutes: numberIsFinite(opts.expectedMinutes) ? opts.expectedMinutes : null,
  };
}

function writeLeaseAtomically(leaseDir, record) {
  fs.mkdirSync(leaseDir, {recursive: true});
  const fileName = `${LEASE_PREFIX}${record.pid}${LEASE_SEPARATOR}${record.token}${LEASE_SUFFIX}`;
  const leasePath = path.join(leaseDir, fileName);
  const tempPath = path.join(leaseDir, `${TEMP_PREFIX}${fileName}${TEMP_SUFFIX}`);
  fs.writeFileSync(tempPath, `${JSON.stringify(record)}${NEWLINE}`, TEXT_ENCODING);
  fs.renameSync(tempPath, leasePath);
  return leasePath;
}

function acquireControllerReservation(options = {}) {
  const opts = {...DEFAULT_ACQUIRE, env: process.env, ...options};
  if (!isValidKind(opts.kind)) throw new Error(`${INVALID_KIND_PREFIX}${String(opts.kind)}`);
  if (!nonEmptyString(opts.purpose)) throw new Error(INVALID_PURPOSE_PROBLEM);
  const token = randomBytes(TOKEN_BYTES).toString(HEX_ENCODING);
  const record = buildLeaseRecord(opts, opts.now(), token);
  const leasePath = writeLeaseAtomically(resolveReservationDir(opts), record);
  let released = false;
  const entry = {
    release: () => {
      if (released) return;
      released = true;
      if (opts.registerSignalHandlers) unregisterActiveLease(entry);
      unlinkQuietly(leasePath);
    },
  };
  if (opts.registerSignalHandlers) registerActiveLease(entry);
  return {token, leasePath, record, env: {[CONTROLLER_WINDOW_TOKEN_ENV]: token},
    release: entry.release};
}

function formatWaitHoldLine(active, waitedMs, maxWaitMs) {
  return `${LINE_PREFIX}${HOLD_LABEL}${formatReservationReason(active)}` +
    `${OPEN_PAREN}${waitedMs}${BUDGET_SEPARATOR}${maxWaitMs}${MS_CLOSE}`;
}

function finishReservationWait(active, waitedMs, log) {
  if (active === null) {
    return {outcome: CONTROLLER_RESERVATION_OUTCOME.CLEAR, waitedMs,
      reservation: null, reason: CLEAR_REASON};
  }
  const refused = {outcome: CONTROLLER_RESERVATION_OUTCOME.REFUSED, waitedMs,
    reservation: active, reason: formatReservationReason(active)};
  log(formatReservationOutcome(refused));
  return refused;
}

function waitForControllerReservationClear(options = {}) {
  const opts = {...DEFAULT_WAIT, env: process.env, ...options};
  let waitedMs = 0;
  let active = activeForeignReservation(opts);
  while (active !== null && waitedMs < opts.maxWaitMs) {
    opts.log(formatWaitHoldLine(active, waitedMs, opts.maxWaitMs));
    const step = mathMin(opts.pollMs, opts.maxWaitMs - waitedMs);
    opts.sleep(step);
    waitedMs += step;
    active = activeForeignReservation(opts);
  }
  return finishReservationWait(active, waitedMs, opts.log);
}

async function waitForControllerReservationClearAsync(options = {}) {
  const opts = {...DEFAULT_WAIT, sleep: sleepAsync, env: process.env, ...options};
  let waitedMs = 0;
  let active = activeForeignReservation(opts);
  while (active !== null && waitedMs < opts.maxWaitMs) {
    opts.log(formatWaitHoldLine(active, waitedMs, opts.maxWaitMs));
    const step = mathMin(opts.pollMs, opts.maxWaitMs - waitedMs);
    await opts.sleep(step);
    waitedMs += step;
    active = activeForeignReservation(opts);
  }
  return finishReservationWait(active, waitedMs, opts.log);
}

export {
  CONTROLLER_RESERVATION_KIND, CONTROLLER_RESERVATION_OUTCOME, CONTROLLER_RESERVATION_REFUSAL,
  CONTROLLER_RESERVATION_REFUSAL_EXIT, CONTROLLER_RESERVATION_REFUSAL_LINE,
  CONTROLLER_WINDOW_TOKEN_ENV, acquireControllerReservation, activeForeignReservation,
  formatReservationOutcome, formatReservationReason, resolveReservationDir,
  waitForControllerReservationClear, waitForControllerReservationClearAsync,
};
