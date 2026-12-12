// Controller heavy-job reservation owner: protects exclusive heavy windows on
// the controller (publication, benchmarks, landing, static audits, local tests)
// without a separate scheduler daemon.
// Leases live under `${LAB_LOCK_DIR:-$HOME/.lab}/controller-reservations/`.
// Exclusive admission uses an atomic `exclusive.lock` (`O_CREAT | O_EXCL`) plus
// PID-scoped `.json` leases so all readers observe active ownership immediately.
// Stale/dead PID leases auto-prune via `isLockStale` (`../solve/landing-lock.js`);
// holders pass `LAGRANGE_CONTROLLER_WINDOW_TOKEN` so own children never self-block.

import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {inspectPidIdentity, isLockStale} from '../solve/landing-lock.js';

const objectFreeze = Object.freeze;
const objectValues = Object.values;
const atomicsWait = Atomics.wait;
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arraySort = Function.call.bind(Array.prototype.sort);
const regExpExec = Function.call.bind(RegExp.prototype.exec);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const mathMin = Math.min;
const numberIsFinite = Number.isFinite;
const numberIsInteger = Number.isInteger;
const numberParseInt = Number.parseInt;

const LAB_LOCK_DIR_ENV = 'LAB_LOCK_DIR';
const WORKER_HOST_RESERVATIONS = 'LAGRANGE_WORKER_HOST_RESERVATIONS';
const HOST_LEASE_READ_ONLY = 'controller reservation outside worker PID namespace';
const HOME_ENV = 'HOME';
const DEFAULT_LAB_DIR = '.lab';
const RESERVATION_SUBDIR = 'controller-reservations';
const EXCLUSIVE_LOCK_FILENAME = 'exclusive.lock';
const CONTROLLER_WINDOW_TOKEN_ENV = 'LAGRANGE_CONTROLLER_WINDOW_TOKEN';
const RESERVATION_MAX_WAIT_ENV = 'LAGRANGE_CONTROLLER_RESERVATION_MAX_WAIT_MS';
const CONTROLLER_RESERVATION_REFUSAL = 'controller-reservation-active';
const CONTROLLER_RESERVATION_REFUSAL_LINE =
  /^(?:controller-reservation: |# )controller-reservation-active\b/mu;
const CONTROLLER_RESERVATION_REFUSAL_EXIT = 75;
const CONTROLLER_RESERVATION_KIND = objectFreeze({
  PUBLICATION: 'publication',
  BENCHMARK: 'benchmark',
  LANDING: 'landing',
  STATIC_AUDITS: 'static-audits',
  LOCAL_TESTS: 'local-tests',
});
const VALID_RESERVATION_KINDS = objectFreeze(objectValues(CONTROLLER_RESERVATION_KIND));
const CONTROLLER_RESERVATION_OUTCOME = objectFreeze({
  CLEAR: 'reservation-clear', REFUSED: 'reservation-refused',
});
const RESERVATION_PRIORITY = 'high';
const TEXT_ENCODING = 'utf8';
const HEX_ENCODING = 'hex';
const TOKEN_BYTES = 12;
const INT32_BYTES = 4;
const DECIMAL_RADIX = 10;
const DEFAULT_MAX_WAIT_MS = 120000;
const DEFAULT_POLL_MS = 5000;
const EMPTY_LOCK_GRACE_MS = 2000;
const IN_FLIGHT_POLL_MS = 25;
const MAX_REAP_PASSES = 8;
const LOCK_OPEN_MODE = 'wx';
const LOCK_EXIST_ERROR = 'EEXIST';
const NON_NEGATIVE_INT_PATTERN = /^(?:0|[1-9]\d*)$/u;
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
const ACQUIRED_REASON = 'exclusive controller lease acquired';
const INHERITED_REASON = 're-entrant controller window token matched active lease';
const UNKNOWN_BLOCKER_PURPOSE = 'exclusive controller lease held by another process';
const IN_FLIGHT_PURPOSE = 'exclusive controller lease acquisition in progress';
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
const INVALID_MAX_WAIT_PREFIX =
  `controller-reservation: ${RESERVATION_MAX_WAIT_ENV} must be a non-negative integer, not: `;
const SIGNAL_EXIT = 'exit';
const RELEASE_SIGNALS = objectFreeze(['SIGINT', 'SIGTERM', 'SIGHUP']);
const IN_FLIGHT_LOCK = objectFreeze({inFlight: true});
const IN_FLIGHT_RESERVATION = objectFreeze({
  kind: CONTROLLER_RESERVATION_KIND.PUBLICATION,
  purpose: IN_FLIGHT_PURPOSE,
  pid: 0,
  token: '',
});
const UNKNOWN_BLOCKER = objectFreeze({
  kind: CONTROLLER_RESERVATION_KIND.PUBLICATION,
  purpose: UNKNOWN_BLOCKER_PURPOSE,
  pid: 0,
  token: '',
});
const NOOP = () => {};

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
  ...DEFAULT_QUERY, pollMs: DEFAULT_POLL_MS, sleep: sleepSync, log: NOOP,
});
const DEFAULT_EXCLUSIVE = objectFreeze({
  ...DEFAULT_ACQUIRE, pollMs: DEFAULT_POLL_MS, sleep: sleepSync, log: NOOP,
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

function resolveMaxWaitMs(options) {
  if (options.maxWaitMs !== undefined) return options.maxWaitMs;
  const raw = options.env?.[RESERVATION_MAX_WAIT_ENV];
  if (raw === undefined) return DEFAULT_MAX_WAIT_MS;
  if (typeof raw !== 'string' || !regExpExec(NON_NEGATIVE_INT_PATTERN, raw)) {
    throw new Error(`${INVALID_MAX_WAIT_PREFIX}${String(raw)}`);
  }
  return numberParseInt(raw, DECIMAL_RADIX);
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
  return arrayIncludes(VALID_RESERVATION_KINDS, kind);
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

function isRecentEmptyLock(lockPath, nowMs) {
  try {
    const stat = fs.statSync(lockPath);
    return nowMs - stat.mtimeMs < EMPTY_LOCK_GRACE_MS;
  } catch (error) {
    if (error?.code === NO_ENTRY_ERROR) return false;
    throw error;
  }
}

function readExclusiveLockRecord(lockPath, nowMs, inspectPid) {
  let content;
  try {
    content = fs.readFileSync(lockPath, TEXT_ENCODING);
  } catch (error) {
    if (error?.code === NO_ENTRY_ERROR) return null;
    throw error;
  }
  if (content.length === 0) {
    if (isRecentEmptyLock(lockPath, nowMs)) return IN_FLIGHT_LOCK;
    unlinkQuietly(lockPath);
    return null;
  }
  const record = parseLeaseContent(content);
  if (!isValidLeaseRecord(record) || isLockStale(record, nowMs, inspectPid)) {
    unlinkQuietly(lockPath);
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

// Private worker PIDs say nothing about host liveness. Protect only
// the actual host directory, including in descendants. Tests in their
// own reservation directories still own their own PID checks.
function workerReservationEnvironment(env) {
  return {...env, [WORKER_HOST_RESERVATIONS]: path.resolve(resolveReservationDir({env}))};
}

function sameDirectory(left, right) {
  const options = {bigint: true, throwIfNoEntry: false};
  const a = fs.statSync(left, options);
  const b = fs.statSync(right, options);
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

function namesHostDirectory(current, host) {
  if (!host) return false;
  if (current === host || sameDirectory(current, host)) return true;
  // The host may first acquire a lease after worker launch. Also
  // recognize aliases of its parent before that directory exists.
  return path.basename(current) === path.basename(host) &&
    sameDirectory(path.dirname(current), path.dirname(host));
}

function hostReservationsReadOnly(opts) {
  const current = path.resolve(resolveReservationDir(opts));
  return namesHostDirectory(current, process.env[WORKER_HOST_RESERVATIONS]) ||
    namesHostDirectory(current, opts.env[WORKER_HOST_RESERVATIONS]);
}

const HOST_BLOCKER = objectFreeze({kind: 'host', purpose: HOST_LEASE_READ_ONLY});

function activeForeignReservation(options = {}) {
  const opts = {...DEFAULT_QUERY, env: process.env, ...options};
  const leaseDir = resolveReservationDir(opts);
  const entries = readReservationEntries(leaseDir);
  if (hostReservationsReadOnly(opts)) {
    for (const name of entries) {
      if (isLeaseFilename(name) || name === EXCLUSIVE_LOCK_FILENAME) return HOST_BLOCKER;
    }
    return null;
  }
  const callerToken = opts.env[CONTROLLER_WINDOW_TOKEN_ENV];
  const nowMs = opts.now();
  let foreign = null;
  for (let index = 0; index < entries.length; index += 1) {
    if (!isLeaseFilename(entries[index])) continue;
    const record = readAndPruneLease(path.join(leaseDir, entries[index]), nowMs, opts.inspectPid);
    if (foreign === null && isForeignRecord(record, callerToken)) foreign = record;
  }
  const lockPath = path.join(leaseDir, EXCLUSIVE_LOCK_FILENAME);
  const exclusive = readExclusiveLockRecord(lockPath, nowMs, opts.inspectPid);
  if (foreign === null && exclusive !== null && exclusive !== IN_FLIGHT_LOCK &&
      isForeignRecord(exclusive, callerToken)) {
    foreign = exclusive;
  }
  return foreign;
}

function findLiveLeaseByToken(leaseDir, callerToken, nowMs, inspectPid) {
  if (!nonEmptyString(callerToken)) return null;
  const lockPath = path.join(leaseDir, EXCLUSIVE_LOCK_FILENAME);
  const exclusive = readExclusiveLockRecord(lockPath, nowMs, inspectPid);
  if (exclusive !== null && exclusive !== IN_FLIGHT_LOCK && exclusive.token === callerToken) {
    return exclusive;
  }
  const entries = readReservationEntries(leaseDir);
  for (let index = 0; index < entries.length; index += 1) {
    if (!isLeaseFilename(entries[index])) continue;
    const record = readAndPruneLease(path.join(leaseDir, entries[index]), nowMs, inspectPid);
    if (record !== null && record.token === callerToken) return record;
  }
  return null;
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

function validateLeaseInputs(opts) {
  if (!isValidKind(opts.kind)) throw new Error(`${INVALID_KIND_PREFIX}${String(opts.kind)}`);
  if (!nonEmptyString(opts.purpose)) throw new Error(INVALID_PURPOSE_PROBLEM);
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

function tryCreateExclusiveLock(lockPath, record) {
  let fd = null;
  let created = false;
  try {
    fd = fs.openSync(lockPath, LOCK_OPEN_MODE);
    created = true;
    fs.writeFileSync(fd, `${JSON.stringify(record)}${NEWLINE}`, TEXT_ENCODING);
    return true;
  } catch (error) {
    if (error?.code === LOCK_EXIST_ERROR) return false;
    if (created) unlinkQuietly(lockPath);
    throw error;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function unlinkOwnedExclusiveLock(lockPath, token) {
  let content;
  try {
    content = fs.readFileSync(lockPath, TEXT_ENCODING);
  } catch (error) {
    if (error?.code === NO_ENTRY_ERROR) return;
    throw error;
  }
  const current = parseLeaseContent(content);
  if (current !== null && current.token === token) unlinkQuietly(lockPath);
}

function registerManagedRelease(opts, cleanup) {
  let released = false;
  const entry = {
    release: () => {
      if (released) return;
      released = true;
      if (opts.registerSignalHandlers) unregisterActiveLease(entry);
      cleanup();
    },
  };
  if (opts.registerSignalHandlers) registerActiveLease(entry);
  return entry.release;
}

function acquireControllerReservation(options = {}) {
  const opts = {...DEFAULT_ACQUIRE, env: process.env, ...options};
  validateLeaseInputs(opts);
  if (hostReservationsReadOnly(opts)) throw new Error(HOST_LEASE_READ_ONLY);
  const token = randomBytes(TOKEN_BYTES).toString(HEX_ENCODING);
  const record = buildLeaseRecord(opts, opts.now(), token);
  const leasePath = writeLeaseAtomically(resolveReservationDir(opts), record);
  const release = registerManagedRelease(opts, () => unlinkQuietly(leasePath));
  return {token, leasePath, record, env: {[CONTROLLER_WINDOW_TOKEN_ENV]: token}, release};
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

function buildInheritedLeaseResult(token, record) {
  return {
    outcome: CONTROLLER_RESERVATION_OUTCOME.CLEAR,
    inherited: true,
    token,
    env: {[CONTROLLER_WINDOW_TOKEN_ENV]: token},
    leasePath: null,
    lockPath: null,
    record,
    waitedMs: 0,
    reservation: null,
    reason: INHERITED_REASON,
    release: NOOP,
  };
}

function buildAcquiredLeaseResult(token, acquired, waitedMs) {
  return {
    outcome: CONTROLLER_RESERVATION_OUTCOME.CLEAR,
    inherited: false,
    token,
    env: {[CONTROLLER_WINDOW_TOKEN_ENV]: token},
    leasePath: acquired.leasePath,
    lockPath: acquired.lockPath,
    record: acquired.record,
    waitedMs,
    reservation: null,
    reason: ACQUIRED_REASON,
    release: acquired.release,
  };
}

function buildRefusedLeaseResult(blocker, waitedMs, log) {
  const active = blocker ?? UNKNOWN_BLOCKER;
  const refused = {
    outcome: CONTROLLER_RESERVATION_OUTCOME.REFUSED,
    inherited: false,
    token: null,
    env: {},
    leasePath: null,
    lockPath: null,
    record: null,
    waitedMs,
    reservation: active,
    reason: formatReservationReason(active),
    release: NOOP,
  };
  log(formatReservationOutcome(refused));
  return refused;
}

function tryAcquireExclusiveOnce(opts, leaseDir, lockPath, token) {
  const nowMs = opts.now();
  const foreign = activeForeignReservation({...opts, now: () => nowMs});
  if (foreign !== null) return {acquired: false, blocker: foreign, reaped: false};
  fs.mkdirSync(leaseDir, {recursive: true});
  const record = buildLeaseRecord(opts, nowMs, token);
  if (!tryCreateExclusiveLock(lockPath, record)) {
    const holder = readExclusiveLockRecord(lockPath, opts.now(), opts.inspectPid);
    return {acquired: false, blocker: holder, reaped: holder === null};
  }
  const ownEnv = {...opts.env, [CONTROLLER_WINDOW_TOKEN_ENV]: token};
  const raced = activeForeignReservation({...opts, env: ownEnv});
  if (raced !== null) {
    unlinkOwnedExclusiveLock(lockPath, token);
    return {acquired: false, blocker: raced, reaped: false};
  }
  let leasePath;
  try {
    leasePath = writeLeaseAtomically(leaseDir, record);
  } catch (error) {
    unlinkOwnedExclusiveLock(lockPath, token);
    throw error;
  }
  const release = registerManagedRelease(opts, () => {
    unlinkQuietly(leasePath);
    unlinkOwnedExclusiveLock(lockPath, token);
  });
  return {acquired: true, leasePath, lockPath, record, release};
}

function resolveBlockerRecord(blocker) {
  if (blocker === IN_FLIGHT_LOCK) return IN_FLIGHT_RESERVATION;
  return blocker ?? UNKNOWN_BLOCKER;
}

function nextExclusiveStepMs(blocker, pollMs, remainingMs) {
  const baseStep = blocker === IN_FLIGHT_LOCK ? IN_FLIGHT_POLL_MS : pollMs;
  return mathMin(baseStep, remainingMs);
}

function prepareExclusiveAcquisition(opts) {
  validateLeaseInputs(opts);
  if (hostReservationsReadOnly(opts)) {
    return {done: true, result: buildRefusedLeaseResult(HOST_BLOCKER, 0, opts.log)};
  }
  const leaseDir = resolveReservationDir(opts);
  const maxWaitMs = resolveMaxWaitMs(opts);
  const callerToken = opts.env[CONTROLLER_WINDOW_TOKEN_ENV];
  const inherited = findLiveLeaseByToken(leaseDir, callerToken, opts.now(), opts.inspectPid);
  if (inherited !== null) {
    return {done: true, result: buildInheritedLeaseResult(callerToken, inherited)};
  }
  return {
    done: false,
    leaseDir,
    maxWaitMs,
    lockPath: path.join(leaseDir, EXCLUSIVE_LOCK_FILENAME),
    token: randomBytes(TOKEN_BYTES).toString(HEX_ENCODING),
    waitedMs: 0,
    reapPasses: 0,
  };
}

function advanceExclusiveAcquisition(ctx, opts) {
  const attempt = tryAcquireExclusiveOnce(opts, ctx.leaseDir, ctx.lockPath, ctx.token);
  if (attempt.acquired) {
    return {done: true, result: buildAcquiredLeaseResult(ctx.token, attempt, ctx.waitedMs)};
  }
  if (attempt.reaped && ctx.reapPasses < MAX_REAP_PASSES) {
    ctx.reapPasses += 1;
    return {done: false, sleepMs: 0};
  }
  const blocker = resolveBlockerRecord(attempt.blocker);
  const remaining = ctx.maxWaitMs - ctx.waitedMs;
  const step = nextExclusiveStepMs(attempt.blocker, opts.pollMs, remaining);
  if (ctx.waitedMs >= ctx.maxWaitMs || step <= 0) {
    return {done: true, result: buildRefusedLeaseResult(blocker, ctx.waitedMs, opts.log)};
  }
  opts.log(formatWaitHoldLine(blocker, ctx.waitedMs, ctx.maxWaitMs));
  ctx.waitedMs += step;
  return {done: false, sleepMs: step};
}

function acquireExclusiveControllerLease(options = {}) {
  const opts = {...DEFAULT_EXCLUSIVE, env: process.env, ...options};
  const ctx = prepareExclusiveAcquisition(opts);
  if (ctx.done) return ctx.result;
  for (;;) {
    const step = advanceExclusiveAcquisition(ctx, opts);
    if (step.done) return step.result;
    if (step.sleepMs > 0) opts.sleep(step.sleepMs);
  }
}

async function acquireExclusiveControllerLeaseAsync(options = {}) {
  const opts = {...DEFAULT_EXCLUSIVE, sleep: sleepAsync, env: process.env, ...options};
  const ctx = prepareExclusiveAcquisition(opts);
  if (ctx.done) return ctx.result;
  for (;;) {
    const step = advanceExclusiveAcquisition(ctx, opts);
    if (step.done) return step.result;
    if (step.sleepMs > 0) await opts.sleep(step.sleepMs);
  }
}

function waitForControllerReservationClear(options = {}) {
  const opts = {...DEFAULT_WAIT, env: process.env, ...options};
  const maxWaitMs = resolveMaxWaitMs(opts);
  let waitedMs = 0;
  let active = activeForeignReservation(opts);
  while (active !== null && waitedMs < maxWaitMs) {
    opts.log(formatWaitHoldLine(active, waitedMs, maxWaitMs));
    const step = mathMin(opts.pollMs, maxWaitMs - waitedMs);
    if (step <= 0) break;
    opts.sleep(step);
    waitedMs += step;
    active = activeForeignReservation(opts);
  }
  return finishReservationWait(active, waitedMs, opts.log);
}

async function waitForControllerReservationClearAsync(options = {}) {
  const opts = {...DEFAULT_WAIT, sleep: sleepAsync, env: process.env, ...options};
  const maxWaitMs = resolveMaxWaitMs(opts);
  let waitedMs = 0;
  let active = activeForeignReservation(opts);
  while (active !== null && waitedMs < maxWaitMs) {
    opts.log(formatWaitHoldLine(active, waitedMs, maxWaitMs));
    const step = mathMin(opts.pollMs, maxWaitMs - waitedMs);
    if (step <= 0) break;
    await opts.sleep(step);
    waitedMs += step;
    active = activeForeignReservation(opts);
  }
  return finishReservationWait(active, waitedMs, opts.log);
}

export {
  CONTROLLER_RESERVATION_KIND, CONTROLLER_RESERVATION_OUTCOME, CONTROLLER_RESERVATION_REFUSAL,
  CONTROLLER_RESERVATION_REFUSAL_EXIT, CONTROLLER_RESERVATION_REFUSAL_LINE,
  CONTROLLER_WINDOW_TOKEN_ENV, EXCLUSIVE_LOCK_FILENAME, RESERVATION_MAX_WAIT_ENV,
  acquireControllerReservation, acquireExclusiveControllerLease,
  acquireExclusiveControllerLeaseAsync, activeForeignReservation,
  formatReservationOutcome, formatReservationReason, resolveReservationDir,
  waitForControllerReservationClear, waitForControllerReservationClearAsync,
  workerReservationEnvironment,
};
