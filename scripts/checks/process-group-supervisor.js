#!/usr/bin/env node
// Synchronous process-group execution with deterministic timeout cancellation
// and full descendant draining (SIGTERM -> wait for PGID ESRCH up to graceMs ->
// SIGKILL) so manifest timeouts and interrupts never orphan detached runners.

import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

const SUPERVISOR_PATH = fileURLToPath(import.meta.url);
const SUPERVISE_FLAG = '--supervise';
const WIN_PLATFORM = 'win32';
const UTF8 = 'utf8';
const EMPTY = '';
const TERM_SIGNAL = 'SIGTERM';
const KILL_SIGNAL = 'SIGKILL';
const ESRCH = 'ESRCH';
const ETIMEDOUT = 'ETIMEDOUT';
const ENOBUFS = 'ENOBUFS';
const EPIPE = 'EPIPE';
const STREAM_DESTROYED = 'ERR_STREAM_DESTROYED';
const DEFAULT_GRACE_MS = 15000;
const PGID_POLL_MS = 50;
const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;
const FORWARDED_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);
const MODE = Object.freeze({CAPTURE: 'capture', INHERIT: 'inherit'});
const EVENT = Object.freeze({DATA: 'data', CLOSE: 'close', ERROR: 'error'});
const TEMP_PREFIX = 'lagrange-pgsup-';
const SPEC_FILE = 'spec.json';
const RESULT_FILE = 'result.json';
const INPUT_FILE = 'input.txt';
const STDIO = Object.freeze({IGNORE: 'ignore', PIPE: 'pipe', INHERIT: 'inherit'});
const READ_FLAG = 'r';
const EXECUTION_FAILED_MESSAGE = 'execution failed';
const CLI_SPEC_INDEX = 3;
const ZERO_SIGNAL = 0;

function isProcessGroupAlive(pid) {
  if (!(pid > 0) || process.platform === WIN_PLATFORM) return false;
  try {
    process.kill(-pid, ZERO_SIGNAL);
    return true;
  } catch (error) {
    return error?.code !== ESRCH;
  }
}

function signalProcessGroup(child, signal) {
  if (!(child?.pid > 0)) return;
  if (process.platform === WIN_PLATFORM) {
    try {
      child.kill(signal);
    } catch {
      // Ignore already-exited child.
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code === ESRCH) return;
    try {
      child.kill(signal);
    } catch {
      // Ignore already-exited child.
    }
  }
}

function waitForGroupDrain(child, graceMs) {
  return new Promise((resolve) => {
    if (!isProcessGroupAlive(child.pid)) return resolve();
    let finished = false;
    let poller = null;
    let escalator = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearInterval(poller);
      clearTimeout(escalator);
      resolve();
    };
    const checkDone = () => {
      if (!isProcessGroupAlive(child.pid)) finish();
    };
    poller = setInterval(checkDone, PGID_POLL_MS);
    escalator = setTimeout(() => {
      signalProcessGroup(child, KILL_SIGNAL);
      setTimeout(finish, PGID_POLL_MS);
    }, graceMs);
  });
}

function createBufferAccumulator(maxBuffer, onOverflow) {
  const chunks = [];
  let bytes = 0;
  let overflowed = false;
  return {
    push: (chunk) => {
      if (overflowed) return;
      bytes += chunk.length;
      if (bytes > maxBuffer) {
        overflowed = true;
        onOverflow();
        return;
      }
      chunks.push(chunk);
    },
    text: () => Buffer.concat(chunks).toString(UTF8),
  };
}

function buildError(code, executable) {
  const message = code === ETIMEDOUT ?
    `spawnSync ${executable} ${ETIMEDOUT}` :
    `spawnSync ${executable} ${code}`;
  return {code, message};
}

function superviseChild(spec) {
  return new Promise((resolve) => {
    const captureMode = spec.mode === MODE.CAPTURE;
    const hasInput = typeof spec.inputFile === 'string';
    const inputFd = hasInput ? fs.openSync(spec.inputFile, READ_FLAG) : null;
    const stdio = captureMode ?
      [hasInput ? inputFd : STDIO.IGNORE, STDIO.PIPE, STDIO.PIPE] :
      [hasInput ? inputFd : STDIO.INHERIT, STDIO.INHERIT, STDIO.INHERIT];
    const child = spawn(spec.executable, spec.argv, {
      cwd: spec.cwd,
      env: process.env,
      stdio,
      detached: process.platform !== WIN_PLATFORM,
    });
    if (inputFd !== null) fs.closeSync(inputFd);

    let timedOut = false;
    let bufferExceeded = false;
    let terminating = false;
    let termStartedAt = 0;
    let termEscalator = null;
    let exitSignal = null;
    let spawnError = null;
    let closeResolve;
    const closedPromise = new Promise((done) => {
      closeResolve = done;
    });

    const beginTermination = (signal) => {
      if (terminating) return;
      terminating = true;
      termStartedAt = Date.now();
      signalProcessGroup(child, signal);
      termEscalator = setTimeout(() => {
        signalProcessGroup(child, KILL_SIGNAL);
      }, spec.graceMs);
    };
    const onBufferOverflow = () => {
      bufferExceeded = true;
      beginTermination(TERM_SIGNAL);
    };
    const stdoutAcc = captureMode ?
      createBufferAccumulator(spec.maxBuffer, onBufferOverflow) : null;
    const stderrAcc = captureMode ?
      createBufferAccumulator(spec.maxBuffer, onBufferOverflow) : null;
    if (captureMode) {
      child.stdout.on(EVENT.DATA, stdoutAcc.push);
      child.stderr.on(EVENT.DATA, stderrAcc.push);
    }
    const timer = spec.timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      beginTermination(TERM_SIGNAL);
    }, spec.timeoutMs) : null;
    const signalHandlers = [];
    for (let index = 0; index < FORWARDED_SIGNALS.length; index += 1) {
      const sig = FORWARDED_SIGNALS[index];
      const handler = () => {
        exitSignal = exitSignal ?? sig;
        beginTermination(sig);
      };
      process.on(sig, handler);
      signalHandlers[signalHandlers.length] = [sig, handler];
    }

    child.on(EVENT.ERROR, (error) => {
      spawnError = {code: error?.code ?? null, message: error?.message ?? String(error)};
      closeResolve({code: null, signal: null});
    });
    child.on(EVENT.CLOSE, (code, signal) => {
      closeResolve({code, signal});
    });

    closedPromise.then(async ({code, signal}) => {
      if (timer) clearTimeout(timer);
      if (terminating || isProcessGroupAlive(child.pid)) {
        if (!terminating) beginTermination(TERM_SIGNAL);
        const elapsed = Date.now() - termStartedAt;
        const remainingGraceMs = Math.max(0, spec.graceMs - elapsed);
        await waitForGroupDrain(child, remainingGraceMs);
      }
      if (termEscalator) clearTimeout(termEscalator);
      for (const [sig, handler] of signalHandlers) process.off(sig, handler);
      const error = timedOut ? buildError(ETIMEDOUT, spec.executable) :
        bufferExceeded ? buildError(ENOBUFS, spec.executable) : spawnError;
      const reportedSignal = signal ?? (timedOut ? TERM_SIGNAL : exitSignal);
      resolve({
        status: timedOut || bufferExceeded ? null : code,
        signal: reportedSignal,
        stdout: captureMode ? stdoutAcc.text() : EMPTY,
        stderr: captureMode ? stderrAcc.text() : EMPTY,
        error,
      });
    });
  });
}

function hydrateError(raw) {
  if (!raw) return undefined;
  const error = new Error(raw.message || String(raw.code || EXECUTION_FAILED_MESSAGE));
  if (raw.code) error.code = raw.code;
  return error;
}

/**
 * Synchronously run `executable` in its own detached process group with
 * deterministic timeout cancellation and full PGID draining before return.
 * @param {string} executable
 * @param {string[]} argv
 * @param {{cwd?: string, env?: Object, timeoutMs?: number, graceMs?: number,
 *   maxBuffer?: number, input?: string, capture?: boolean,
 *   stdio?: Array<string|number>|string}} [options]
 * @return {{status: number|null, signal: string|null, stdout: string,
 *   stderr: string, error?: Error}}
 */
export function runProcessGroupSync(executable, argv, {
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = 0,
  graceMs = DEFAULT_GRACE_MS,
  maxBuffer = DEFAULT_MAX_BUFFER,
  input = undefined,
  capture = true,
  stdio = undefined,
} = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  const specFile = path.join(tempDir, SPEC_FILE);
  const resultFile = path.join(tempDir, RESULT_FILE);
  const inputFile = input !== undefined ? path.join(tempDir, INPUT_FILE) : undefined;
  try {
    if (inputFile !== undefined) fs.writeFileSync(inputFile, String(input), UTF8);
    fs.writeFileSync(specFile, JSON.stringify({
      executable,
      argv,
      cwd,
      timeoutMs,
      graceMs,
      maxBuffer,
      mode: capture ? MODE.CAPTURE : MODE.INHERIT,
      inputFile,
      resultFile,
    }), UTF8);
    const parentStdio = capture ?
      [STDIO.IGNORE, STDIO.IGNORE, STDIO.IGNORE] :
      (stdio ?? STDIO.INHERIT);
    const sup = spawnSync(process.execPath, [SUPERVISOR_PATH, SUPERVISE_FLAG, specFile], {
      cwd,
      env,
      stdio: parentStdio,
    });
    if (fs.existsSync(resultFile)) {
      const parsed = JSON.parse(fs.readFileSync(resultFile, UTF8));
      return {
        status: parsed.status ?? null,
        signal: parsed.signal ?? null,
        stdout: parsed.stdout ?? EMPTY,
        stderr: parsed.stderr ?? EMPTY,
        ...(parsed.error ? {error: hydrateError(parsed.error)} : {}),
      };
    }
    return {
      status: sup.status ?? null,
      signal: sup.signal ?? null,
      stdout: EMPTY,
      stderr: EMPTY,
      ...(sup.error ? {error: sup.error} : {}),
    };
  } finally {
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
}

async function runCli(specFile) {
  const spec = JSON.parse(fs.readFileSync(specFile, UTF8));
  const outcome = await superviseChild(spec);
  fs.writeFileSync(spec.resultFile, JSON.stringify(outcome), UTF8);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SUPERVISOR_PATH &&
    process.argv[2] === SUPERVISE_FLAG && process.argv[CLI_SPEC_INDEX]) {
  process.stdout.on(EVENT.ERROR, (error) => {
    if (error?.code !== EPIPE && error?.code !== STREAM_DESTROYED) throw error;
  });
  await runCli(process.argv[CLI_SPEC_INDEX]);
}
