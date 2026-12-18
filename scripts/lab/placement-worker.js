// The SSH launch makes this process PID 1 of a private Linux PID namespace.
// Its exit closes that entire namespace, including detached descendants.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {isDirectExecution} from '../entrypoint-identity.js';
import {
  CONTROLLER_RESERVATION_OUTCOME, CONTROLLER_RESERVATION_REFUSAL_EXIT,
  waitForControllerReservationClear, workerReservationEnvironment,
} from './controller-reservation.js';
import {
  startThermalWatchdog, WATCHDOG_ABORT_REASON, WATCHDOG_STATE,
} from '../checks/thermal-watchdog.js';
import {
  createWorkerThermalReader, criticalAbortReason, THERMAL_REFUSAL, THERMAL_REFUSAL_EXIT,
  THERMAL_SKIP_ENV, THERMAL_THRESHOLDS,
} from '../checks/wait-for-thermal-headroom.js';
import {
  DISPATCH_GATE_THERMAL_ENV, DISPATCH_GATE_WORKER, resolveWorkerMaxHoldMs,
  resolveWorkerThermalMode, WORKER_STOP_PIPE, WORKER_STOP_PIPE_ENV, WORKER_THERMAL_MODE,
} from '../test-dispatch-gate.js';

const INIT_PID = 1;
const SIGNAL_EXIT_BASE = 128;
const SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);
const REFUSED = `thermal: ${THERMAL_REFUSAL} - `;
const HOLD_PREFIX = 'thermal: watchdog hold - ';
const HOLD_SUFFIX = ` (pausing until <= ${THERMAL_THRESHOLDS.CPU_RESUME_C}C)`;
const COOLED_LINE = 'thermal: watchdog cooled - resuming';
const MAX_HOLD_PREFIX = 'max thermal hold exceeded (';
const MAX_HOLD_SUFFIX = ')';
const UNCONTAINED = 'worker PID namespace unavailable';
const MISSING_CHILD_COMMAND = 'placement worker requires a child script argument';
const WATCHDOG_NOT_READY = 'thermal watchdog ended before worker became ready';
const CHILD_ERROR = 'error';
const CHILD_CLOSE = 'close';
const QUIET = '--metadata';
const INHERIT = 'inherit';
const PIPE = 'pipe';
const NOTICE = 'data';
const PREPARE_STDIO = Object.freeze(['ignore', 'ignore', INHERIT, PIPE]);
const WORKER_STDIO = Object.freeze([INHERIT, INHERIT, INHERIT, PIPE]);
const NEWLINE = '\n';
const STDOUT = 1;
const PROC_DIR = '/proc';
const PID_PATTERN = /^[1-9]\d*$/u;
const DECIMAL_RADIX = 10;
const SIGSTOP = 'SIGSTOP';
const SIGCONT = 'SIGCONT';
const IGNORED_SIGNAL_ERRORS = Object.freeze(['ESRCH']);
const SIGNAL_PASSES = 2;
const NOOP = () => {};
const arraySlice = Function.call.bind(Array.prototype.slice);
const ARGV_START = 2;
const SUBREAPER_BINARY = 'python3';
const SUBREAPER_NO_BYTECODE_FLAG = '-B';
const SUBREAPER_SCRIPT_PATH = fileURLToPath(new URL('./placement-subreaper.py', import.meta.url));
const SUBREAPER_SEPARATOR = '--';

function writeLine(line) {
  fs.writeSync(STDOUT, line + NEWLINE);
}

function refuse({reason}) {
  fs.writeSync(STDOUT, NEWLINE + REFUSED + reason + NEWLINE);
  process.exit(THERMAL_REFUSAL_EXIT);
}

function interrupted(signal) {
  process.exit(SIGNAL_EXIT_BASE + os.constants.signals[signal]);
}

function listNamespaceDescendantPids() {
  const pids = [];
  for (const entry of fs.readdirSync(PROC_DIR)) {
    if (!PID_PATTERN.test(entry)) continue;
    const pid = Number.parseInt(entry, DECIMAL_RADIX);
    if (pid > INIT_PID) pids.push(pid);
  }
  return pids;
}

function signalNamespaceDescendants(signal) {
  const signalled = new Set();
  for (let pass = 0; pass < SIGNAL_PASSES; pass += 1) {
    let newlySignalled = 0;
    for (const pid of listNamespaceDescendantPids()) {
      if (signalled.has(pid)) continue;
      signalled.add(pid);
      newlySignalled += 1;
      try {
        process.kill(pid, signal);
      } catch (error) {
        if (!IGNORED_SIGNAL_ERRORS.includes(error?.code)) throw error;
      }
    }
    if (newlySignalled === 0) break;
  }
}

function formatAbortReason(reading, code) {
  if (code === WATCHDOG_ABORT_REASON.CRITICAL_TEMPERATURE) {
    return criticalAbortReason(reading);
  }
  return `${MAX_HOLD_PREFIX}${reading.reason}${MAX_HOLD_SUFFIX}`;
}

// Admission and live sampling share the same inventory for the stage.
// Non-critical heat (75..84C) pauses namespace descendants until cooled (<= 68C)
// within bounded maxHoldMs; critical heat, hold timeout, or sensor loss in
// strict-native mode exits 75 and closes the entire private PID namespace.
export function supervisePlacement(args, {
  read = createWorkerThermalReader(), intervalMs, maxHoldMs,
} = {}) {
  if (process.pid !== INIT_PID) refuse({reason: UNCONTAINED});
  for (const signal of SIGNALS) process.on(signal, () => interrupted(signal));
  const env = workerReservationEnvironment(process.env);
  const modeCheck = resolveWorkerThermalMode(env);
  if (!modeCheck.ok) refuse({reason: modeCheck.reason});
  const holdCheck = resolveWorkerMaxHoldMs(env, maxHoldMs);
  if (!holdCheck.ok) refuse({reason: holdCheck.reason});
  const window = waitForControllerReservationClear({env, maxWaitMs: 0, log: writeLine});
  if (window.outcome === CONTROLLER_RESERVATION_OUTCOME.REFUSED) {
    process.exit(CONTROLLER_RESERVATION_REFUSAL_EXIT);
  }
  let child = null;
  const watchdog = startThermalWatchdog({
    env: {},
    read,
    intervalMs,
    maxHoldMs: holdCheck.value,
    onUnavailable: modeCheck.mode === WORKER_THERMAL_MODE.PACED_UNMEASURABLE ? NOOP : refuse,
    onHold: (reading) => {
      if (child) signalNamespaceDescendants(SIGSTOP);
      writeLine(`${HOLD_PREFIX}${reading.reason}${HOLD_SUFFIX}`);
    },
    onCool: () => {
      if (child) signalNamespaceDescendants(SIGCONT);
      writeLine(COOLED_LINE);
    },
    onAbort: (reading, code) => refuse({reason: formatAbortReason(reading, code)}),
  });
  const launchChild = () => {
    const prepare = args[0] === QUIET;
    const childArgs = prepare ? arraySlice(args, 1) : args;
    if (childArgs.length === 0) {
      watchdog.stop();
      process.stderr.write(MISSING_CHILD_COMMAND + NEWLINE);
      process.exit(1);
    }
    env[DISPATCH_GATE_THERMAL_ENV] = DISPATCH_GATE_WORKER;
    env[WORKER_STOP_PIPE_ENV] = String(WORKER_STOP_PIPE);
    delete env[THERMAL_SKIP_ENV];
    child = spawn(
      SUBREAPER_BINARY,
      [
        SUBREAPER_NO_BYTECODE_FLAG,
        SUBREAPER_SCRIPT_PATH,
        SUBREAPER_SEPARATOR,
        process.execPath,
        ...childArgs,
      ],
      {env, stdio: prepare ? PREPARE_STDIO : WORKER_STDIO},
    );
    // A lane or retry can encounter heat between ticks. Consume the pipe
    // before accepting a normal close, even if the worker has already exited.
    child.stdio[WORKER_STOP_PIPE].once(NOTICE, (data) => refuse({reason: String(data)}));
    child.once(CHILD_ERROR, (error) => {
      watchdog.stop();
      process.stderr.write(String(error) + NEWLINE);
      process.exit(1);
    });
    child.once(CHILD_CLOSE, (code, signal) => {
      watchdog.stop();
      if (signal) interrupted(signal);
      process.exit(code ?? 1);
    });
  };
  watchdog.pollOnce();
  if (watchdog.state() === WATCHDOG_STATE.HOLD) {
    watchdog.waitUntilReady().then((state) => {
      if (state === WATCHDOG_STATE.READY) {
        launchChild();
      } else {
        refuse({reason: WATCHDOG_NOT_READY});
      }
    });
    return;
  }
  if (watchdog.state() === WATCHDOG_STATE.READY) {
    launchChild();
    return;
  }
  refuse({reason: WATCHDOG_NOT_READY});
}

if (isDirectExecution(import.meta.url)) {
  supervisePlacement(arraySlice(process.argv, ARGV_START));
}
