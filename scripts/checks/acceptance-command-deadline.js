// Process-group deadline enforcement and canonical diagnostic classification
// for acceptance manifest commands.
//
// Guarantees:
// 1. Detached POSIX child process groups always receive SIGTERM -> bounded
//    grace -> SIGKILL on `-child.pid`, even if the group leader exits while a
//    grandchild ignores SIGTERM and holds stdout/stderr open.
// 2. Parent SIGINT/SIGTERM/SIGHUP signals are forwarded to the active child
//    process group so cancelling the runner never orphans descendants.
// 3. Diagnostic classification aligns with real Lagrange exit codes and
//    structured refusal markers (controller-reservation exit 75, thermal exit
//    75, machine-lock busy exit 98) without letting arbitrary test failure
//    stdout hijack TEST_FAILURE.

import {spawn} from 'node:child_process';
import process from 'node:process';

import {
  CONTROLLER_RESERVATION_REFUSAL_EXIT,
  CONTROLLER_RESERVATION_REFUSAL_LINE,
} from '../lab/controller-reservation.js';
import {
  PLACEMENT_BUSY_EXIT,
} from '../predecessor-progress-constants.js';
import {ACCEPTANCE_PROOF} from './acceptance-proof-manifest-constants.js';
import {
  HEADROOM,
  THERMAL_REFUSAL_EXIT,
  THERMAL_REFUSAL_LINE,
} from './wait-for-thermal-headroom.js';

const regExpTest = Function.call.bind(RegExp.prototype.test);

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u;
const DECIMAL_RADIX = 10;
const SHORT_TIMEOUT_RESERVE_DIVISOR = 2;
const MIN_EFFECTIVE_TIMEOUT_MS = 1;
const MIN_GRACE_MS = 10;
const POSIX_KILL = 'SIGKILL';
const POSIX_WIN = 'win32';
const ESRCH_CODE = 'ESRCH';
const STDIO_DETACHED = Object.freeze(['ignore', 'pipe', 'pipe']);
const STREAM_EVENT = Object.freeze({DATA: 'data', ERROR: 'error', CLOSE: 'close'});
const FORWARDED_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);

const MACHINE_LOCK_BUSY_LINE = /^machine-lock-busy=/mu;
const THERMAL_WATCHDOG_ABORT_LINE = /^thermal:\s*(?:refus|watchdog abort)/imu;
const LOST_TELEMETRY_LINE =
  /(?:^|\n)(?:Harnessd\s+\S+\s+unavailable:|Harnessd response unavailable|lost telemetry|telemetry unavailable|ECONNRESET|socket hang up)/iu;
const TAP_ASSERTION_FAILURE_LINE = /^# TAP assertions failed|^not ok /mu;

export function parsePositiveIntEnv(env, key) {
  const raw = env?.[key];
  if (typeof raw !== 'string' || !regExpTest(POSITIVE_INT_PATTERN, raw)) return null;
  return Number.parseInt(raw, DECIMAL_RADIX);
}

export function effectiveDrainReserve(timeoutMs, requestedReserveMs) {
  if (!Number.isFinite(requestedReserveMs) || requestedReserveMs <= 0) return 0;
  if (timeoutMs <= requestedReserveMs) {
    return Math.floor(timeoutMs / SHORT_TIMEOUT_RESERVE_DIVISOR);
  }
  return requestedReserveMs;
}

/**
 * Classify a manifest command failure using real Lagrange exit codes and
 * structured refusal lines so reservation/lock waits, thermal holds, lost
 * telemetry, deadline drains, and genuine test failures stay strictly distinct.
 * @param {Object} execution
 * @param {Object|null} [thermalResult]
 * @return {string}
 */
export function classifyCommandDiagnostic(execution, thermalResult = null) {
  const D = ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS;
  if (thermalResult?.outcome === HEADROOM.EXHAUSTED) return D.THERMAL_HOLD;
  const combined = `${execution?.stdout ?? ''}\n${execution?.stderr ?? ''}`;
  if (execution?.status === PLACEMENT_BUSY_EXIT ||
      regExpTest(MACHINE_LOCK_BUSY_LINE, combined) ||
      regExpTest(CONTROLLER_RESERVATION_REFUSAL_LINE, combined)) {
    return D.LOCK_WAIT;
  }
  if (execution?.status === THERMAL_REFUSAL_EXIT ||
      execution?.status === CONTROLLER_RESERVATION_REFUSAL_EXIT ||
      regExpTest(THERMAL_REFUSAL_LINE, combined) ||
      regExpTest(THERMAL_WATCHDOG_ABORT_LINE, combined)) {
    return D.THERMAL_HOLD;
  }
  if (execution?.deadlineDrained === true ||
      execution?.error?.code === ACCEPTANCE_PROOF.TIMEOUT_ERROR_CODE ||
      execution?.signal === ACCEPTANCE_PROOF.TERMINATION_SIGNAL ||
      execution?.signal === POSIX_KILL) {
    return D.DEADLINE_DRAIN;
  }
  if (regExpTest(LOST_TELEMETRY_LINE, combined) &&
      !regExpTest(TAP_ASSERTION_FAILURE_LINE, combined)) {
    return D.LOST_TELEMETRY;
  }
  if (typeof execution?.status === 'number' && execution.status !== 0) {
    return D.TEST_FAILURE;
  }
  return D.UNKNOWN;
}

/**
 * Signal an entire detached POSIX process group even after the group leader has
 * exited (a grandchild ignoring SIGTERM may still be alive holding stdio open).
 * @param {import('node:child_process').ChildProcess} child
 * @param {NodeJS.Signals} signal
 */
export function signalProcessGroup(child, signal) {
  if (!child?.pid) return;
  if (process.platform === POSIX_WIN) {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code !== ESRCH_CODE && child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  }
}

export function executeCommandWithAlignedDeadline(command, options) {
  const {
    root,
    env,
    timeoutMs = command.timeoutMs,
    terminateGraceMs = ACCEPTANCE_PROOF.DEFAULT_TERMINATE_GRACE_MS,
  } = options;
  return new Promise((resolve) => {
    const child = spawn(command.executable, command.argv, {
      cwd: root,
      env,
      detached: process.platform !== POSIX_WIN,
      stdio: [...STDIO_DETACHED],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let deadlineDrained = false;
    let parentSignal = null;
    let killTimer = null;
    const halfTimeout = Math.floor(timeoutMs / SHORT_TIMEOUT_RESERVE_DIVISOR);
    const grace = Math.min(terminateGraceMs, Math.max(MIN_GRACE_MS, halfTimeout));
    const softWait = Math.max(MIN_EFFECTIVE_TIMEOUT_MS, timeoutMs - grace);

    const beginTermination = (signal) => {
      if (killTimer !== null) return;
      deadlineDrained = true;
      signalProcessGroup(child, signal);
      killTimer = setTimeout(() => {
        signalProcessGroup(child, POSIX_KILL);
      }, grace);
      killTimer.unref?.();
    };

    const softTimer = setTimeout(() => {
      beginTermination(ACCEPTANCE_PROOF.TERMINATION_SIGNAL);
    }, softWait);

    const signalHandlers = [];
    for (let index = 0; index < FORWARDED_SIGNALS.length; index += 1) {
      const sig = FORWARDED_SIGNALS[index];
      const handler = () => {
        parentSignal = parentSignal ?? sig;
        clearTimeout(softTimer);
        beginTermination(sig);
      };
      process.on(sig, handler);
      signalHandlers.push([sig, handler]);
    }

    const cleanup = () => {
      clearTimeout(softTimer);
      if (killTimer !== null) clearTimeout(killTimer);
      for (let index = 0; index < signalHandlers.length; index += 1) {
        process.off(signalHandlers[index][0], signalHandlers[index][1]);
      }
    };

    child.stdout?.on(STREAM_EVENT.DATA, (chunk) => {
      if (stdoutBytes < MAX_BUFFER_BYTES) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr?.on(STREAM_EVENT.DATA, (chunk) => {
      if (stderrBytes < MAX_BUFFER_BYTES) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });
    child.once(STREAM_EVENT.ERROR, (error) => {
      cleanup();
      resolve({
        status: null,
        signal: parentSignal,
        stdout: Buffer.concat(stdoutChunks).toString(ACCEPTANCE_PROOF.TEXT_ENCODING),
        stderr: Buffer.concat(stderrChunks).toString(ACCEPTANCE_PROOF.TEXT_ENCODING),
        error,
        deadlineDrained,
        parentSignal,
      });
    });
    child.once(STREAM_EVENT.CLOSE, (status, signal) => {
      cleanup();
      resolve({
        status,
        signal: parentSignal ?? signal,
        stdout: Buffer.concat(stdoutChunks).toString(ACCEPTANCE_PROOF.TEXT_ENCODING),
        stderr: Buffer.concat(stderrChunks).toString(ACCEPTANCE_PROOF.TEXT_ENCODING),
        error: deadlineDrained && parentSignal === null ?
          Object.assign(new Error(`timed out after ${timeoutMs}ms`), {
            code: ACCEPTANCE_PROOF.TIMEOUT_ERROR_CODE,
          }) : null,
        deadlineDrained,
        parentSignal,
      });
    });
  });
}
