import net from 'node:net';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {assertNightlyDirectory, persistNightlyRecord, readCurrentNightlyAdmission}
  from '../nightly-lab-admission.js';

const SOCKET = '/run/harnessd-nightly/dispatch.sock';
const DELIVERIES = '/var/lib/lagrange-nightly-dispatches';
const TIMEOUT_MS = 90000;
const MAX_REPLY = 64;
const REFUSED = 'nightly-management-handoff-unconfirmed';

const WIRE_ENCODING = 'latin1';
const EVENT = Object.freeze({CONNECT: 'connect', DATA: 'data', ERROR: 'error', CLOSE: 'close'});
const NEWLINE = '\n';
const ACCEPTED = '{"accepted":true}\n';
const SYSTEMCTL = '/usr/bin/systemctl';
const QUEUE_UNITS = ['start', '--no-block'];
const SYSTEMCTL_OPTIONS = {stdio: 'inherit', timeout: 5000, env: {PATH: '/usr/bin:/bin'}};
const MISMATCH = 'nightly-dispatch-admission-mismatch';
const DUPLICATE = 'nightly-dispatch-already-claimed';
const ARGUMENTS = 'nightly-dispatch-unexpected-arguments';
const DELIVER = '--deliver';
const DELIVER_ARGC = 3;

export function requestNightlyDispatch({date, sha}, socketPath = SOCKET, timeout = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let response = '';
    const refuse = () => socket.destroy(new Error(REFUSED));
    const deadline = setTimeout(refuse, timeout);
    socket.setEncoding(WIRE_ENCODING);
    socket.once(EVENT.CONNECT, () => socket.end(JSON.stringify({date, sha}) + NEWLINE));
    socket.on(EVENT.DATA, (chunk) => {
      response += chunk;
      if (response.length > MAX_REPLY) refuse();
    });
    socket.once(EVENT.ERROR, reject);
    socket.once(EVENT.CLOSE, () => {
      clearTimeout(deadline);
      if (response === ACCEPTED) resolve();
      else reject(new Error(REFUSED));
    });
  });
}

function enqueue(date) {
  const result = spawnSync(SYSTEMCTL, [...QUEUE_UNITS,
    `lagrange-nightly-report@pending-${date}.service`, `lagrange-nightly-observe@${date}.service`],
  SYSTEMCTL_OPTIONS);
  if (result.status !== 0) throw new Error(REFUSED);
}

// Claim before contacting PID 1. An interrupted or refused enqueue keeps its
// claim for reconciliation with the dated units. Replays cannot restart them.
export function deliverNightlyDispatch(date, sha, {directory = DELIVERIES, uid = 0,
  current = readCurrentNightlyAdmission, start = enqueue} = {}) {
  const matches = () => {
    const record = current();
    return record.date === date && record.sha === sha;
  };
  if (!matches()) throw new Error(MISMATCH);
  assertNightlyDirectory(directory, uid);
  if (!persistNightlyRecord(directory, {date, sha}, matches)) {
    throw new Error(DUPLICATE);
  }
  if (!matches()) throw new Error(MISMATCH);
  start(date);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (!args.length) {
      await requestNightlyDispatch(readCurrentNightlyAdmission());
    } else if (args.length === DELIVER_ARGC && args[0] === DELIVER) {
      deliverNightlyDispatch(args[1], args[2]);
    } else {
      throw new Error(ARGUMENTS);
    }
  } catch (error) {
    process.stderr.write(`Nightly dispatch refused: ${error.message}\n`);
    process.exitCode = 1;
  }
}
