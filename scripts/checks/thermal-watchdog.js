#!/usr/bin/env node
// Continuous 5s thermal watchdog and POSIX process-group terminator for heavy
// controller jobs (sysfs-first polling, hysteresis cooldown, critical abort).
import {spawn, spawnSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';
import {
  THERMAL_REFUSAL, THERMAL_REFUSAL_EXIT, THERMAL_SKIP_ENV, THERMAL_STATE,
  criticalAbortReason, isThermalCooled, isThermalCriticalAbort, readThermalHeadroom,
} from './wait-for-thermal-headroom.js';

const objectFreeze = Object.freeze;
const mathMin = Math.min;
const numberParseInt = Number.parseInt;
const arrayPop = Function.call.bind(Array.prototype.pop);
const arrayPush = Function.call.bind(Array.prototype.push);
const arraySlice = Function.call.bind(Array.prototype.slice);
const regExpExec = Function.call.bind(RegExp.prototype.exec);
const WATCHDOG_STATE = objectFreeze({
  READY: 'ready', HOLD: 'hold', ABORTED: 'aborted', STOPPED: 'stopped',
});
const WATCHDOG_ABORT_REASON = objectFreeze({
  CRITICAL_TEMPERATURE: 'critical-temperature', MAX_HOLD_EXCEEDED: 'max-hold-exceeded',
});
const DEFAULT_WATCHDOG_INTERVAL_MS = 5000;
const DEFAULT_WATCHDOG_MAX_HOLD_MS = 600_000;
// Exceeds run-test-files.js's 10s stop drain so settled sections flush cleanly
// before escalating to SIGKILL on thermal abort or operator cancellation.
const DEFAULT_TERMINATE_GRACE_MS = 15000;
const CFG = objectFreeze({
  WIN: 'win32', TERM: 'SIGTERM', KILL: 'SIGKILL', ESRCH: 'ESRCH', CLOSE: 'close', EXIT: 'exit',
  ERROR: 'error', ABORT: 'abort', INHERIT: 'inherit', NL: '\n', FLAG: '--supervise',
  ARGS_OFFSET: 3, RADIX: 10, SIG_BASE: 128, USAGE_EXIT: 2,
  SIGNALS: objectFreeze(['SIGINT', 'SIGTERM', 'SIGHUP']),
  INTERVAL_ENV: 'LAGRANGE_THERMAL_WATCHDOG_INTERVAL_MS',
  MAX_HOLD_ENV: 'LAGRANGE_THERMAL_WATCHDOG_MAX_HOLD_MS',
  TERMINATE_GRACE_ENV: 'LAGRANGE_THERMAL_WATCHDOG_TERMINATE_GRACE_MS',
  SYS_ROOT_ENV: 'LAGRANGE_THERMAL_WATCHDOG_SYS_ROOT',
  HOLD_PREFIX: 'thermal: watchdog hold - ', COOL_LINE: 'thermal: watchdog cooled - resuming',
  ABORT_PREFIX: `thermal: ${THERMAL_REFUSAL} - watchdog abort (`, ABORT_INFIX: '): ',
  USAGE: 'usage: node scripts/checks/thermal-watchdog.js --supervise <command> [...args]\n',
  BAD_ENV: 'thermal-watchdog: invalid positive integer for ',
});
const POSITIVE_INT = /^[1-9]\d*$/u;
const WATCHDOG_SELF_PATH = fileURLToPath(import.meta.url);
const NOOP = () => {};
const isUnmeasured = (r) => !r || r.state === THERMAL_STATE.UNMEASURABLE ||
  r.state === THERMAL_STATE.SKIPPED;
const resolveThermalConcurrency = ({reading, defaultMax, measuredMax}) =>
  (isUnmeasured(reading) ? defaultMax : mathMin(defaultMax, measuredMax));
const isLiveChild = (c) => Boolean(c?.pid) && c.exitCode === null && c.signalCode === null;
function tryKill(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error?.code === CFG.ESRCH) return false;
    throw error;
  }
}
function signalGroup(child, signal) {
  if (!isLiveChild(child)) return;
  if (process.platform === CFG.WIN) child.kill(signal);
  else if (!tryKill(-child.pid, signal)) tryKill(child.pid, signal);
}
function terminateChildProcessGroup(child, {graceMs = DEFAULT_TERMINATE_GRACE_MS} = {}) {
  if (!isLiveChild(child)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      child.off(CFG.EXIT, finish);
      child.off(CFG.CLOSE, finish);
      resolve();
    };
    child.once(CFG.EXIT, finish);
    child.once(CFG.CLOSE, finish);
    signalGroup(child, CFG.TERM);
    timer = setTimeout(() => {
      if (!settled) signalGroup(child, CFG.KILL);
      finish();
    }, graceMs);
  });
}
function startThermalWatchdog({
  intervalMs = DEFAULT_WATCHDOG_INTERVAL_MS, maxHoldMs = DEFAULT_WATCHDOG_MAX_HOLD_MS,
  read = () => readThermalHeadroom({preferSysfs: true, publisher: true}),
  env = process.env, now = Date.now,
  log = NOOP, onHold = NOOP, onCool = NOOP, onAbort = NOOP, onUnavailable = NOOP,
} = {}) {
  const st = {current: WATCHDOG_STATE.READY, holdAt: null, sample: null, timer: null, waiters: 0};
  const waiters = [];
  const syncRef = () => (st.waiters > 0 ? st.timer?.ref?.() : st.timer?.unref?.());
  const wake = () => {
    while (waiters.length > 0) arrayPop(waiters)(st.current);
  };
  const clearTimer = () => {
    if (st.timer !== null) clearInterval(st.timer);
    st.timer = null;
  };
  const abort = (reading, code) => {
    if (st.current === WATCHDOG_STATE.ABORTED || st.current === WATCHDOG_STATE.STOPPED) return;
    st.current = WATCHDOG_STATE.ABORTED;
    clearTimer();
    const detail = code === WATCHDOG_ABORT_REASON.CRITICAL_TEMPERATURE ?
      criticalAbortReason(reading) : reading.reason;
    log(`${CFG.ABORT_PREFIX}${code}${CFG.ABORT_INFIX}${detail}`);
    wake();
    onAbort(reading, code);
  };
  const resume = (reading) => {
    st.current = WATCHDOG_STATE.READY;
    st.holdAt = null;
    log(CFG.COOL_LINE);
    wake();
    onCool(reading);
  };
  const pollOnce = () => {
    if (st.current === WATCHDOG_STATE.ABORTED || st.current === WATCHDOG_STATE.STOPPED ||
        env[THERMAL_SKIP_ENV]) return;
    const s = read();
    st.sample = s;
    const abortHold = () => abort(s, WATCHDOG_ABORT_REASON.MAX_HOLD_EXCEEDED);
    if (isUnmeasured(s)) {
      onUnavailable(s);
      if (st.current === WATCHDOG_STATE.HOLD && now() - st.holdAt >= maxHoldMs) abortHold();
    } else if (isThermalCriticalAbort(s)) {
      abort(s, WATCHDOG_ABORT_REASON.CRITICAL_TEMPERATURE);
    } else if (st.current === WATCHDOG_STATE.READY && s.state === THERMAL_STATE.HOLD) {
      st.current = WATCHDOG_STATE.HOLD;
      st.holdAt = now();
      log(`${CFG.HOLD_PREFIX}${s.reason}`);
      onHold(s);
      if (maxHoldMs <= 0) abortHold();
    } else if (st.current === WATCHDOG_STATE.HOLD) {
      if (s.state === THERMAL_STATE.OK && isThermalCooled(s)) resume(s);
      else if (now() - st.holdAt >= maxHoldMs) abortHold();
    }
  };
  if (!env[THERMAL_SKIP_ENV]) {
    st.timer = setInterval(pollOnce, intervalMs);
    st.timer.unref?.();
  }
  const waitUntilReady = (signal) => {
    if (st.current !== WATCHDOG_STATE.HOLD || signal?.aborted) return Promise.resolve(st.current);
    return new Promise((resolve) => {
      let settled = false;
      function onAbortSignal() {
        done(st.current);
      }
      function done(next) {
        if (settled) return;
        settled = true;
        signal?.removeEventListener(CFG.ABORT, onAbortSignal);
        if (st.waiters > 0) st.waiters -= 1;
        syncRef();
        resolve(next);
      }
      signal?.addEventListener(CFG.ABORT, onAbortSignal, {once: true});
      st.waiters += 1;
      syncRef();
      arrayPush(waiters, done);
    });
  };
  const stop = () => {
    clearTimer();
    if (st.current !== WATCHDOG_STATE.ABORTED) st.current = WATCHDOG_STATE.STOPPED;
    wake();
  };
  return {stop, state: () => st.current, lastReading: () => st.sample, pollOnce, waitUntilReady};
}
function parseEnvInt(env, key, defaultValue) {
  const raw = env[key];
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'string' || !regExpExec(POSITIVE_INT, raw)) {
    throw new Error(`${CFG.BAD_ENV}${key}: ${String(raw)}`);
  }
  return numberParseInt(raw, CFG.RADIX);
}
const runSupervisedSync = (command, args, spawnOptions = {}, watchdogOptions = {}) => {
  const env = {...(spawnOptions.env || process.env)};
  const {intervalMs, maxHoldMs, sysRoot} = watchdogOptions;
  if (intervalMs !== undefined) env[CFG.INTERVAL_ENV] = `${intervalMs}`;
  if (maxHoldMs !== undefined) env[CFG.MAX_HOLD_ENV] = `${maxHoldMs}`;
  if (sysRoot !== undefined) env[CFG.SYS_ROOT_ENV] = sysRoot;
  return spawnSync(process.execPath, [WATCHDOG_SELF_PATH, CFG.FLAG, command, ...args],
    {...spawnOptions, env});
};
const signalExitCode = (signal) => CFG.SIG_BASE + (os.constants.signals[signal] || 0);
async function runSuperviseCli(argv) {
  if (!argv[0]) {
    process.stderr.write(CFG.USAGE);
    return CFG.USAGE_EXIT;
  }
  const {
    [CFG.INTERVAL_ENV]: _i, [CFG.MAX_HOLD_ENV]: _m,
    [CFG.TERMINATE_GRACE_ENV]: _g, [CFG.SYS_ROOT_ENV]: sysRoot, ...childEnv
  } = process.env;
  const intervalMs = parseEnvInt(process.env, CFG.INTERVAL_ENV, DEFAULT_WATCHDOG_INTERVAL_MS);
  const maxHoldMs = parseEnvInt(process.env, CFG.MAX_HOLD_ENV, DEFAULT_WATCHDOG_MAX_HOLD_MS);
  const terminateGraceMs = parseEnvInt(
    process.env, CFG.TERMINATE_GRACE_ENV, DEFAULT_TERMINATE_GRACE_MS,
  );
  const child = spawn(argv[0], arraySlice(argv, 1), {
    stdio: CFG.INHERIT, detached: process.platform !== CFG.WIN, env: childEnv,
  });
  let thermalAborted = false;
  let abortWait = Promise.resolve();
  const read = sysRoot ?
    () => readThermalHeadroom({sysRoot, preferSysfs: true, sensors: () => null}) : undefined;
  const watchdog = startThermalWatchdog({
    intervalMs, maxHoldMs, ...(read ? {read} : {}),
    log: (line) => process.stderr.write(`${line}${CFG.NL}`),
    onAbort: () => {
      thermalAborted = true;
      abortWait = terminateChildProcessGroup(child, {graceMs: terminateGraceMs});
    },
  });
  const handlers = [];
  for (let i = 0; i < CFG.SIGNALS.length; i += 1) {
    const sig = CFG.SIGNALS[i];
    const fn = () => {
      watchdog.stop();
      terminateChildProcessGroup(child, {graceMs: terminateGraceMs})
        .finally(() => process.exit(signalExitCode(sig)));
    };
    process.on(sig, fn);
    arrayPush(handlers, [sig, fn]);
  }
  try {
    const exit = await new Promise((resolve) => {
      child.once(CFG.ERROR, (err) => {
        process.stderr.write(`${String(err)}${CFG.NL}`);
        resolve({code: 1, signal: null});
      });
      child.once(CFG.CLOSE, (code, signal) => resolve({code, signal}));
    });
    await abortWait;
    return thermalAborted ? THERMAL_REFUSAL_EXIT :
      (exit.signal ? signalExitCode(exit.signal) : (exit.code ?? 1));
  } finally {
    watchdog.stop();
    for (let i = 0; i < handlers.length; i += 1) process.off(handlers[i][0], handlers[i][1]);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === WATCHDOG_SELF_PATH &&
    process.argv[2] === CFG.FLAG) {
  process.exit(await runSuperviseCli(arraySlice(process.argv, CFG.ARGS_OFFSET)));
}
export {
  DEFAULT_TERMINATE_GRACE_MS, DEFAULT_WATCHDOG_INTERVAL_MS, DEFAULT_WATCHDOG_MAX_HOLD_MS,
  WATCHDOG_ABORT_REASON, WATCHDOG_STATE,
  resolveThermalConcurrency, runSupervisedSync, startThermalWatchdog, terminateChildProcessGroup,
};
