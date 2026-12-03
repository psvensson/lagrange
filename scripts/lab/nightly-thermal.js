import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {readThermalHeadroom} from '../checks/wait-for-thermal-headroom.js';

const PERIOD_MS = 5000;
const OK = 'ok';
const HOT = 'worker-thermal';
const EXPIRED = 'execution-interrupted';
const MISSING = 'worker-unavailable';
const CLOSE = 'close';
const ERROR = 'error';
const KILL = 'SIGKILL';
const GONE = 'ESRCH';
const TELEMETRY_FD = 4;
const CHILD_STDIO = ['inherit', 'inherit', 'inherit', 3];
const UNSHARE = '/usr/bin/unshare';
const OUTPUT = 'utf8';
const NO_STOP_REQUEST = null;
const NOT_STARTED = {status: null, signal: null};

export function sampleNightlyThermal(deadline, read = readThermalHeadroom) {
  if (Date.now() >= deadline) throw new Error(EXPIRED);
  const t = read();
  if (t.state !== OK || !Number.isFinite(t.cpuCelsius) || !Number.isFinite(t.nvmeCelsius)) {
    throw new Error(HOT);
  }
  return t;
}

// The privileged observation descriptor is never passed to the command. Its
// process group and the sandbox's own PID namespace are independently closed.
export async function watchNightlyCommand({launch, deadline, period = PERIOD_MS, read}) {
  let reason = NO_STOP_REQUEST;
  try {
    sampleNightlyThermal(deadline, read);
  } catch (error) {
    return {...NOT_STARTED, reason: error.message};
  }
  const child = launch();
  const exit = new Promise((resolve) => {
    child.once(ERROR, () => resolve({...NOT_STARTED, reason: MISSING}));
    child.once(CLOSE, (status, signal) => resolve({status, signal, reason}));
  });
  const stop = (why) => {
    reason ??= why;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, KILL);
      } catch (error) {
        if (error.code !== GONE) reason = MISSING;
      }
    }
  };
  const poll = setInterval(() => {
    try {
      sampleNightlyThermal(deadline, read);
    } catch (error) {
      stop(error.message);
    }
  }, period);
  const expiry = setTimeout(() => stop(EXPIRED), Math.max(1, deadline - Date.now()));
  try {
    return await exit;
  } finally {
    clearInterval(poll);
    clearTimeout(expiry);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , limit, ...args] = process.argv;
  const deadline = Number(limit);
  if (!Number.isSafeInteger(deadline)) throw new Error(EXPIRED);
  const result = await watchNightlyCommand({deadline,
    launch: () => spawn(UNSHARE, args, {detached: true, stdio: CHILD_STDIO})});
  fs.writeFileSync(TELEMETRY_FD, JSON.stringify(result), OUTPUT);
}
