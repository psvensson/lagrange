import fs from 'node:fs';
import {isIP} from 'node:net';
import path from 'node:path';
import {readNightlyFile, stockholmDate} from '../nightly-lab-admission.js';

const CONFIG_DIRECTORY = '/etc/lagrange-nightly';
const FLEET = 'workers.json';
const CONFIG_LIMIT = 16384;
const MIRROR = '/var/lib/lagrange-nightly/source.git';
const RUNTIME = '/usr/local/lib/lagrange-nightly/runtime';
const ROOTFS = '/var/lib/lagrange-nightly/worker-root';
const MUTEX_DIRECTORY = '/var/lock/lagrange-lab';
const LABEL = /^[a-z][a-z0-9-]{0,62}$/u;
const LOCAL_NET = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/u;
const ROLES = new Set(['corpus', 'static', 'models', 'physical']);
const IP_V4 = 4;
const INVALID = 'invalid-nightly-worker-configuration';
const NO_WORKERS = 'Commissioning requires at least one worker in workers.json.';
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const SHA = /^[a-f0-9]{40}$/u;
const HOUR = new Intl.DateTimeFormat('en-GB', {timeZone: 'Europe/Stockholm',
  hour: '2-digit', hourCycle: 'h23'});
const CLOSE = 6;
const MS_PER_HOUR = 3600000;
const UTC_CLOSE = 'T06:00:00Z';
const NO_ENTRY = 'ENOENT';

const SSH_ARGUMENTS = ['-F', '/dev/null', '-T', '-o', 'IdentitiesOnly=yes',
  '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no',
  '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=20',
  '-o', 'ServerAliveCountMax=2', '-o', 'GlobalKnownHostsFile=/dev/null',
  '-o', 'UserKnownHostsFile=/etc/lagrange-nightly/known_hosts',
  '-i', '/etc/lagrange-nightly/worker-identity'];

const OBSERVER_LOGIN = 'lagrange-observer@';
const PHYSICAL = 'physical';
const IDENTITIES = ['name', 'address'];
const HOST_KEYS = [...IDENTITIES, 'roles'];
const PHYSICAL_KEYS = [...HOST_KEYS, 'guestAddress'];

export function nightlySshArgs(worker) {
  return [...SSH_ARGUMENTS, OBSERVER_LOGIN + worker.address];
}

function privateAddress(address) {
  return typeof address === 'string' && isIP(address) === IP_V4 && LOCAL_NET.test(address);
}

function malformedHost(worker) {
  return !worker || typeof worker.name !== 'string' || !LABEL.test(worker.name) ||
    !privateAddress(worker.address) || !Array.isArray(worker.roles);
}

function validHostRoles(roles) {
  return roles.length > 0 &&
    new Set(roles).size === roles.length && roles.every((r) => ROLES.has(r));
}

function validHost(worker) {
  if (malformedHost(worker)) return false;
  const physical = worker.roles.includes(PHYSICAL);
  const keys = physical ? PHYSICAL_KEYS : HOST_KEYS;
  return Object.keys(worker).length === keys.length &&
    keys.every((key) => Object.hasOwn(worker, key)) &&
    (!physical || privateAddress(worker.guestAddress)) && validHostRoles(worker.roles);
}

function readNightlyWorkers() {
  let raw;
  try {
    raw = readNightlyFile(CONFIG_DIRECTORY, FLEET, 0, CONFIG_LIMIT);
  } catch (error) {
    if (error.code === NO_ENTRY) return [];
    throw error;
  }
  return parseNightlyWorkers(raw);
}

export function parseNightlyWorkers(raw) {
  const document = JSON.parse(raw);
  if (!document || Object.keys(document).length !== 1 || !Array.isArray(document.workers) ||
      !document.workers.every(validHost)) throw new Error(INVALID);
  for (const key of IDENTITIES) {
    if (new Set(document.workers.map((worker) => worker[key])).size !== document.workers.length) {
      throw new Error(INVALID);
    }
  }
  const addresses = document.workers.flatMap((w) => w.guestAddress ?
    [w.address, w.guestAddress] : [w.address]);
  if (new Set(addresses).size !== addresses.length) throw new Error(INVALID);
  return document.workers;
}

// Commissioning needs at least one worker and nothing else about counts or
// roles: a phase without a worker of its role is observed as outstanding at
// run time, and the physical scenario enforces its own topology size.
export function nightlyCommissioningInventory(raw) {
  const workers = parseNightlyWorkers(raw);
  if (!workers.length) throw new Error(NO_WORKERS);
  return {workers, workerAddresses: workers.map((worker) => worker.address),
    guestAddresses: workers.filter((worker) => worker.roles.includes(PHYSICAL))
      .map((worker) => worker.guestAddress)};
}

// The installed inventory as commissioned: absence or an empty fleet is refused.
export function readNightlyCommissionedInventory(directory = CONFIG_DIRECTORY, ownerUid = 0) {
  return nightlyCommissioningInventory(readNightlyFile(directory, FLEET, ownerUid, CONFIG_LIMIT));
}

const PHYSICAL_SCENARIO_CONFIG = 'test/distributed/config/local.json';
const TEXT = 'utf8';

// The physical formation scenario owns its topology; `size` independent
// machines are required and fewer end the physical phase as outstanding.
export function nightlyPhysicalScenarioConfig(root = RUNTIME) {
  const config = JSON.parse(fs.readFileSync(path.join(root, PHYSICAL_SCENARIO_CONFIG), TEXT));
  if (!Number.isSafeInteger(config?.size) || config.size < 1) throw new Error(INVALID);
  return config;
}

function nightlyDeadline(date) {
  if (typeof date !== 'string' || !DATE.test(date)) throw new Error(INVALID);
  const sixUtc = Date.parse(date + UTC_CLOSE);
  if (!Number.isFinite(sixUtc)) throw new Error(INVALID);
  const at = sixUtc + (CLOSE - Number(HOUR.format(sixUtc))) * MS_PER_HOUR;
  if (stockholmDate(at) !== date || Number(HOUR.format(at)) !== CLOSE) throw new Error(INVALID);
  return at;
}

function assertNightlySha(sha) {
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error(INVALID);
}

export {MIRROR as NIGHTLY_SOURCE_MIRROR, MUTEX_DIRECTORY, ROOTFS, RUNTIME,
  assertNightlySha, nightlyDeadline, readNightlyWorkers};
