// The SSH launch makes this process PID 1 of a private Linux PID namespace.
// Its exit closes that entire namespace, including detached descendants.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {
  CONTROLLER_RESERVATION_OUTCOME, CONTROLLER_RESERVATION_REFUSAL_EXIT,
  waitForControllerReservationClear, workerReservationEnvironment,
} from './controller-reservation.js';
import {startThermalWatchdog} from '../checks/thermal-watchdog.js';
import {
  createWorkerThermalReader, THERMAL_REFUSAL, THERMAL_REFUSAL_EXIT, THERMAL_SKIP_ENV,
} from '../checks/wait-for-thermal-headroom.js';
import {
  DISPATCH_GATE_THERMAL_ENV, DISPATCH_GATE_WORKER, WORKER_STOP_PIPE, WORKER_STOP_PIPE_ENV,
} from '../test-dispatch-gate.js';
import {readHostThermalPolicyFromEnv} from './fleet-host-policy.js';

const INIT_PID = 1;
const SIGNAL_EXIT_BASE = 128;
const SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);
const REFUSED = `thermal: ${THERMAL_REFUSAL} - `;
const UNMEASURABLE_AUTHORIZED =
  'thermal: unmeasurable (authorized by host policy; no native thermal sensor)';
const UNCONTAINED = 'worker PID namespace unavailable';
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
const arraySlice = Function.call.bind(Array.prototype.slice);
const ARGV_START = 2;

function refuse({reason}) {
  fs.writeSync(STDOUT, NEWLINE + REFUSED + reason + NEWLINE);
  process.exit(THERMAL_REFUSAL_EXIT);
}

function interrupted(signal) {
  process.exit(SIGNAL_EXIT_BASE + os.constants.signals[signal]);
}

// Admission and live sampling share the same inventory for the stage.
// A hold ends this worker. Only the placement owner may move the remainder.
export function supervisePlacement(args, {read = createWorkerThermalReader(), intervalMs} = {}) {
  if (process.pid !== INIT_PID) refuse({reason: UNCONTAINED});
  for (const signal of SIGNALS) process.on(signal, () => interrupted(signal));
  const env = workerReservationEnvironment(process.env);
  const hostThermalPolicy = readHostThermalPolicyFromEnv(env);
  const window = waitForControllerReservationClear({env, maxWaitMs: 0,
    log: (line) => fs.writeSync(STDOUT, line + NEWLINE)});
  if (window.outcome === CONTROLLER_RESERVATION_OUTCOME.REFUSED) {
    process.exit(CONTROLLER_RESERVATION_REFUSAL_EXIT);
  }
  let announcedUnmeasurable = false;
  const onUnavailable = (reading) => {
    if (!hostThermalPolicy.allowUnmeasuredThermal) return refuse(reading);
    if (!announcedUnmeasurable) {
      announcedUnmeasurable = true;
      fs.writeSync(STDOUT, NEWLINE + UNMEASURABLE_AUTHORIZED + NEWLINE);
    }
  };
  const watchdog = startThermalWatchdog({
    env: {}, read, intervalMs, onUnavailable, onHold: refuse, onAbort: refuse,
  });
  watchdog.pollOnce();
  env[DISPATCH_GATE_THERMAL_ENV] = DISPATCH_GATE_WORKER;
  env[WORKER_STOP_PIPE_ENV] = String(WORKER_STOP_PIPE);
  delete env[THERMAL_SKIP_ENV];
  const prepare = args[0] === QUIET;
  const child = spawn(process.execPath, prepare ? arraySlice(args, 1) : args, {
    env, stdio: prepare ? PREPARE_STDIO : WORKER_STDIO,
  });
  // A lane or retry can encounter heat between ticks. Consume the pipe
  // before accepting a normal close, even if the worker has already exited.
  child.stdio[WORKER_STOP_PIPE].once(NOTICE, (data) => refuse({reason: String(data)}));
  child.once(CHILD_ERROR, (error) => {
    process.stderr.write(String(error) + NEWLINE);
    process.exit(1);
  });
  child.once(CHILD_CLOSE, (code, signal) => {
    if (signal) interrupted(signal);
    process.exit(code ?? 1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  supervisePlacement(arraySlice(process.argv, ARGV_START));
}
