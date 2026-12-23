import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import os from 'node:os';
import {
  THERMAL_REFUSAL, THERMAL_REFUSAL_EXIT, THERMAL_SOURCE,
} from '../checks/wait-for-thermal-headroom.js';
import {WORKER_THERMAL_MODE, WORKER_THERMAL_MODE_ENV} from '../test-dispatch-gate.js';

const CHILD_EVENT = Object.freeze({CLOSE: 'close', ERROR: 'error', EXIT: 'exit', DATA: 'data'});
const BROKEN_PIPE_ERRORS = Object.freeze(['EPIPE', 'ERR_STREAM_DESTROYED']);
const STDIO_INHERIT = 'inherit';
const STDIO_PIPE = 'pipe';
const STDIO_WITH_INPUT = Object.freeze([STDIO_PIPE, STDIO_INHERIT, STDIO_INHERIT]);
const STDIO_CAPTURE = Object.freeze([STDIO_PIPE, STDIO_PIPE, STDIO_PIPE]);
const PLATFORM_WINDOWS = 'win32';
const WINDOWS_LOOKUP = 'where';
const POSIX_SHELL = 'sh';
const POSIX_SHELL_LOGIN_COMMAND = '-lc';
const LOOPBACK_HOST = '127.0.0.1';
const EPHEMERAL_PORT = 0;
const OBJECT_TYPE = 'object';
const PORT_RESERVATION_FAILED = 'Could not reserve a local port';
const DOCKER_PING_TIMEOUT_MS = 10000;
const DOCKER_PING_POLL_MS = 150;
const DOCKER_PING_OK = 'OK';
const DOCKER_PING_TIMEOUT_TEXT = 'timeout';
const EMPTY = '';
const KILL_SIGNAL = 'SIGKILL';
const TIMED_OUT_TEXT = 'timed out after';
const PLACEMENT_NICE_LEVEL = 15;
const PLACEMENT_IONICE_CLASS = 2;
const PLACEMENT_IONICE_PRIORITY = 7;
const PLACEMENT_CPU_DIVISOR = 2;
const PLACEMENT_MIN_LANE_JOBS = 1;
const PLACEMENT_MAX_REMOTE_LANE_JOBS = 2;
const PLACEMENT_LOW_CORE_THRESHOLD = 4;
const PLACEMENT_UNMEASURABLE_LANE_JOBS_CAP = 1;
const PLACEMENT_MEM_RESERVE_KIB = 4 * 1024 * 1024;
const PLACEMENT_MEM_PER_JOB_KIB = 4 * 1024 * 1024;
const PLACEMENT_PRIORITY_IGNORED_ERRORS = Object.freeze(['ESRCH', 'EPERM', 'EACCES']);
const PLACEMENT_NICE_PREFIX = `nice -n ${PLACEMENT_NICE_LEVEL}`;
const PLACEMENT_LANE_CAP_BODY = Object.freeze([
  'cores="$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null)"',
  'mem_kib="$(awk \'/^MemTotal:/{print $2}\' /proc/meminfo 2>/dev/null)"',
  'cap=""',
  'case "$cores" in ""|*[!0-9]*|0) ;; *) ' +
    `if [ "$cores" -le ${PLACEMENT_LOW_CORE_THRESHOLD} ]; then cap=${PLACEMENT_MIN_LANE_JOBS}; ` +
    `else cap=$((cores / ${PLACEMENT_CPU_DIVISOR})); ` +
    `[ "$cap" -lt ${PLACEMENT_MIN_LANE_JOBS} ] && cap=${PLACEMENT_MIN_LANE_JOBS}; ` +
    `[ "$cap" -gt ${PLACEMENT_MAX_REMOTE_LANE_JOBS} ] && cap=${PLACEMENT_MAX_REMOTE_LANE_JOBS}; fi;; esac`,
  'case "$mem_kib" in ""|*[!0-9]*|0) ;; *) ' +
    `mem_cap=$(((mem_kib - ${PLACEMENT_MEM_RESERVE_KIB}) / ${PLACEMENT_MEM_PER_JOB_KIB})); ` +
    `[ "$mem_cap" -lt ${PLACEMENT_MIN_LANE_JOBS} ] && mem_cap=${PLACEMENT_MIN_LANE_JOBS}; ` +
    `[ "$mem_cap" -gt ${PLACEMENT_MAX_REMOTE_LANE_JOBS} ] && mem_cap=${PLACEMENT_MAX_REMOTE_LANE_JOBS}; ` +
    'if [ -z "$cap" ] || [ "$mem_cap" -lt "$cap" ]; then cap="$mem_cap"; fi;; esac',
]);
const PLACEMENT_IONICE_PROBE =
  `if command -v ionice >/dev/null 2>&1 && ionice -c ${PLACEMENT_IONICE_CLASS} ` +
  `-n ${PLACEMENT_IONICE_PRIORITY} true 2>/dev/null; then`;
const PLACEMENT_IONICE_LAUNCH_PREFIX =
  `  setsid ${PLACEMENT_NICE_PREFIX} ionice -c ${PLACEMENT_IONICE_CLASS} ` +
  `-n ${PLACEMENT_IONICE_PRIORITY} `;
const PLACEMENT_NICE_LAUNCH_PREFIX = `  setsid ${PLACEMENT_NICE_PREFIX} `;
const PLACEMENT_SHELL_ELSE = 'else';
const PLACEMENT_SHELL_FI = 'fi';
const SSH_CONTROL_ISOLATION_ARGS = Object.freeze([
  '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no',
]);

export function run(command, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hasInput = options.stdin !== undefined;
    const stdio = options.stdio || (hasInput ? [...STDIO_WITH_INPUT] : STDIO_INHERIT);
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      stdio,
      shell: false,
    });
    child.on(CHILD_EVENT.ERROR, rejectPromise);
    child.on(CHILD_EVENT.EXIT, (code, signal) => {
      if (code === 0) return resolvePromise({code, signal});
      const suffix = signal ? ` signal=${signal}` : ` exit=${code}`;
      const error = new Error(`${command} failed:${suffix}`);
      // The exit status itself, for callers whose child has more than one
      // non-zero outcome (the distributed runner's REFUSED is not FAIL).
      error.exitCode = code;
      error.signal = signal;
      rejectPromise(error);
    });
    if (hasInput && child.stdin) writeChildStdin(child.stdin, options.stdin, rejectPromise);
  });
}

function writeChildStdin(stream, input, onError) {
  stream.on(CHILD_EVENT.ERROR, (error) => {
    if (!BROKEN_PIPE_ERRORS.includes(error?.code)) onError(error);
  });
  if (input !== undefined) stream.end(input);
  else stream.end();
}

export function capture(command, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const bounded = options.timeoutMs > 0;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      stdio: [...STDIO_CAPTURE],
      shell: false,
      // Its own process group, so the deadline reaches everything it started.
      detached: bounded,
    });
    let stdout = EMPTY;
    let stderr = EMPTY;
    let settled = false;
    let deadline = null;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      fn(value);
    };
    // An optional deadline: past it the child's whole process group is killed
    // - a shell's hung grandchild would otherwise outlive it and hold the
    // pipes open (verifier round 3) - and the capture fails.
    deadline = bounded ? setTimeout(() => {
      killGroup(child);
      settle(rejectPromise, new Error(`${command} ${TIMED_OUT_TEXT} ${options.timeoutMs} ms`));
    }, options.timeoutMs) : null;
    child.stdout.on(CHILD_EVENT.DATA, (chunk) => {
      stdout += chunk;
    });
    child.stderr.on(CHILD_EVENT.DATA, (chunk) => {
      stderr += chunk;
    });
    child.on(CHILD_EVENT.ERROR, (error) => settle(rejectPromise, error));
    // Wait for `close`, not `exit`: Node emits `exit` before buffered stdout
    // and stderr chunks finish draining, which can silently truncate short
    // probe replies to empty strings under concurrency.
    child.on(CHILD_EVENT.CLOSE, (code, signal) => {
      if (code === 0) return settle(resolvePromise, stdout.trim());
      settle(rejectPromise, new Error(`${command} failed (${code ?? signal}): ${stderr.trim()}`));
    });
    writeChildStdin(child.stdin, options.stdin, (error) => settle(rejectPromise, error));
  });
}

/**
 * Kill a child started in its own process group, and everything in that
 * group; the child alone when it has no group of its own.
 * @param {import('node:child_process').ChildProcess} child
 */
export function killGroup(child) {
  try {
    process.kill(-child.pid, KILL_SIGNAL);
  } catch {
    child.kill(KILL_SIGNAL);
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

export async function commandExists(command) {
  const probe = process.platform === PLATFORM_WINDOWS ?
    [WINDOWS_LOOKUP, command] :
    [POSIX_SHELL, POSIX_SHELL_LOGIN_COMMAND, `command -v ${command}`];
  try {
    await capture(probe[0], probe.slice(1));
    return true;
  } catch {
    return false;
  }
}

export function reserveLocalPort() {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.unref();
    server.on(CHILD_EVENT.ERROR, rejectPromise);
    server.listen(EPHEMERAL_PORT, LOOPBACK_HOST, () => {
      const address = server.address();
      const port = typeof address === OBJECT_TYPE && address ? address.port : null;
      server.close((error) => {
        if (error) return rejectPromise(error);
        if (!port) return rejectPromise(new Error(PORT_RESERVATION_FAILED));
        resolvePromise(port);
      });
    });
  });
}

export async function waitForDockerPing(port, timeoutMs = DOCKER_PING_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://${LOOPBACK_HOST}:${port}/_ping`);
      if (response.ok && (await response.text()).trim() === DOCKER_PING_OK) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, DOCKER_PING_POLL_MS));
  }
  throw new Error(
    `Docker tunnel on port ${port} did not become ready: ${lastError || DOCKER_PING_TIMEOUT_TEXT}`,
  );
}

/**
 * Interactive-host lane worker ceiling from measured host facts: pace remote
 * hosts conservatively (at most 2 concurrent workers, and 1 on <= 4-thread or
 * low-RAM hosts) while budgeting 4 GiB OS headroom + 4 GiB per worker.
 * Returns null when neither fact is positive (matching unset shell cap).
 * @param {number|null|undefined} cores
 * @param {number|null|undefined} memKiB
 * @return {number|null}
 */
export function remoteLaneJobsCap(cores, memKiB) {
  let cpuCap = null;
  if (cores > 0) {
    cpuCap = cores <= PLACEMENT_LOW_CORE_THRESHOLD ?
      PLACEMENT_MIN_LANE_JOBS :
      Math.min(
        PLACEMENT_MAX_REMOTE_LANE_JOBS,
        Math.max(PLACEMENT_MIN_LANE_JOBS, Math.floor(cores / PLACEMENT_CPU_DIVISOR)),
      );
  }
  const memCap = memKiB > 0 ?
    Math.min(
      PLACEMENT_MAX_REMOTE_LANE_JOBS,
      Math.max(
        PLACEMENT_MIN_LANE_JOBS,
        Math.floor((memKiB - PLACEMENT_MEM_RESERVE_KIB) / PLACEMENT_MEM_PER_JOB_KIB),
      ),
    ) :
    null;
  if (cpuCap === null) return memCap;
  return memCap === null ? cpuCap : Math.min(cpuCap, memCap);
}

/**
 * Lower a newly spawned test runner child's OS scheduling priority so
 * interactive desktops stay responsive without failing on exited/stricter PIDs.
 * @param {import('node:child_process').ChildProcess} child
 */
export function applyPlacementNiceLevel(child) {
  if (!(child?.pid > 0) || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (os.getPriority(child.pid) < PLACEMENT_NICE_LEVEL) {
      os.setPriority(child.pid, PLACEMENT_NICE_LEVEL);
    }
  } catch (error) {
    const errnoCode = error?.info?.code ?? error?.code;
    if (!PLACEMENT_PRIORITY_IGNORED_ERRORS.includes(errnoCode)) throw error;
  }
}

const PID_NAMESPACE = '/usr/bin/unshare --user --map-current-user --pid --fork ' +
  '--mount-proc --kill-child=KILL';
const SUPERVISOR = 'scripts/lab/placement-worker.js';
const SUBREAPER = 'scripts/lab/placement-subreaper.py';
const PYTHON_BIN = 'python3';
const REMOTE_NODE = `${PID_NAMESPACE} node ${SUPERVISOR}`;
const LOCAL_NODE = 'node';
const CONTAINED = 'contained=1';
const METADATA = ' --metadata';
const DISCARD_OUTPUT = ' >/dev/null';
const REDIRECT = ' 8>&- 9>&- &';
const RUNNER = ' scripts/run-classified-test-files.js --stdin < "$list"';
const WAIT_FOR_PREPARATION = '  wait "$pid"; status=$?; pid=""';
const HOLD_INTERRUPT = 'cancelled=""; trap "cancelled=1" HUP INT TERM';
const OWN_PID = 'pid=$!; trap stop HUP INT TERM; if [ -n "$cancelled" ]; then stop; fi';
const CHECK_PREPARATION = '  if [ "$status" != 0 ]; then ' +
  'echo "placement: the import graph could not be generated" >&2; ';

// SSH placement requires an explicit, usable PID namespace at the exact
// checkout. Local loopback fixtures use the ordinary controller contract.
export function placementPreparationLines(remote, graph, setupExit) {
  const preflight = remote ? [
    `if [ ! -r ${SUPERVISOR} ] || [ ! -r ${SUBREAPER} ] || ` +
      `! command -v ${PYTHON_BIN} >/dev/null 2>&1 || ! ${PID_NAMESPACE} /usr/bin/true; then`,
    `  echo "thermal: ${THERMAL_REFUSAL} - worker containment unavailable"`,
    `  exit ${THERMAL_REFUSAL_EXIT}`,
    PLACEMENT_SHELL_FI, CONTAINED,
  ] : [];
  const node = remote ? REMOTE_NODE + METADATA : LOCAL_NODE;
  const quiet = remote ? '' : DISCARD_OUTPUT;
  return [
    ...placementThermalModeScriptLines(),
    ...preflight,
    `if [ -f ${graph.PRODUCER} ]; then`,
    ...placementRunnerLaunchLines(`${node} ${graph.PRODUCER} ${graph.FLAG}${quiet}${REDIRECT}`),
    WAIT_FOR_PREPARATION,
    `  if [ "$status" = ${THERMAL_REFUSAL_EXIT} ]; then exit "$status"; fi`,
    CHECK_PREPARATION + `exit ${setupExit}; fi`,
  ];
}

export function classifiedWorkerLaunchLines(remote) {
  return placementRunnerLaunchLines((remote ? REMOTE_NODE : LOCAL_NODE) + RUNNER + REDIRECT);
}

export function workerThermalModeFor(machine) {
  return machine?.capability?.thermal === THERMAL_SOURCE.UNMEASURABLE ?
    WORKER_THERMAL_MODE.PACED_UNMEASURABLE :
    EMPTY;
}

const SLOW_WORKER_SERIAL_FACTOR = 4;

export function remoteWorkerJobsCap(machine) {
  if (workerThermalModeFor(machine) === WORKER_THERMAL_MODE.PACED_UNMEASURABLE) {
    return PLACEMENT_UNMEASURABLE_LANE_JOBS_CAP;
  }
  if (Number.isFinite(machine?.factor) && machine.factor >= SLOW_WORKER_SERIAL_FACTOR) {
    return PLACEMENT_UNMEASURABLE_LANE_JOBS_CAP;
  }
  return remoteLaneJobsCap(machine.cores, machine.memKiB);
}

function placementThermalModeScriptLines() {
  return [
    `if [ "$thermal_mode" = "${WORKER_THERMAL_MODE.PACED_UNMEASURABLE}" ]; then ` +
      `export ${WORKER_THERMAL_MODE_ENV}="$thermal_mode"; ` +
      `else unset ${WORKER_THERMAL_MODE_ENV}; fi`,
  ];
}

export function placementLaneCapScriptLines(laneJobsCapEnv) {
  return [
    `unset ${laneJobsCapEnv}`,
    ...PLACEMENT_LANE_CAP_BODY,
    `if [ -n "$cap" ]; then export ${laneJobsCapEnv}="$cap"; fi`,
    `if [ "$thermal_mode" = "${WORKER_THERMAL_MODE.PACED_UNMEASURABLE}" ]; then ` +
      `export ${laneJobsCapEnv}=${PLACEMENT_UNMEASURABLE_LANE_JOBS_CAP}; fi`,
  ];
}

export function sshControlIsolationArgs() {
  return SSH_CONTROL_ISOLATION_ARGS;
}

export function placementRunnerLaunchLines(runnerCommand) {
  // Defer a cancellation between fork and the assignment of $!.
  return [
    HOLD_INTERRUPT,
    PLACEMENT_IONICE_PROBE,
    `${PLACEMENT_IONICE_LAUNCH_PREFIX}${runnerCommand}`,
    PLACEMENT_SHELL_ELSE,
    `${PLACEMENT_NICE_LAUNCH_PREFIX}${runnerCommand}`,
    PLACEMENT_SHELL_FI,
    OWN_PID,
  ];
}
