import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {spawnGit} from './checks/git-invocation.js';

const DIRECTORY = '/var/lib/lagrange-local-corpus/nightly-admissions';
const APPROVAL = '/etc/lagrange-nightly/reviewed-main-sha';
const TIME_ZONE = 'Europe/Stockholm';
const SCHEMA = 'nightly-lab-admission/1';
const CANONICAL = 'https://github.com/psvensson/lagrange.git';
const SHA = /^[a-f0-9]{40}$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const DATE_LOCALE = 'sv-SE';
const HOUR_LOCALE = 'en-GB';
const DATE_OPTIONS = Object.freeze({timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'});
const HOUR_OPTIONS = Object.freeze({timeZone: TIME_ZONE, hour: '2-digit', hourCycle: 'h23'});
const DATE_FORMAT = new Intl.DateTimeFormat(DATE_LOCALE, DATE_OPTIONS);
const HOUR_FORMAT = new Intl.DateTimeFormat(HOUR_LOCALE, HOUR_OPTIONS);
const GIT = '/usr/bin/git';
const MAIN_QUERY = Object.freeze(['-c', 'http.followRedirects=false', '-c', 'credential.helper=',
  'ls-remote', '--exit-code', '--refs', CANONICAL, 'refs/heads/main']);
const MAIN_ENV = Object.freeze({PATH: '/usr/bin:/bin', HOME: '/nonexistent',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOW_PROTOCOL: 'https'});
const MAIN_QUERY_OPTIONS = Object.freeze({cwd: '/', encoding: 'utf8', timeout: 30000,
  maxBuffer: 4096, env: MAIN_ENV});
const GROUP_OR_OTHER_WRITE = 0o022;
const STICKY = 0o1000;
const READ_ONLY_OWNER_AND_GROUP = 0o440;
const RECORD_SUFFIX = '.json';
const PENDING_PREFIX = '.pending-';
const EXCLUSIVE_CREATE = 'wx';
const UTF8 = 'utf8';
const NEWLINE = '\n';
const SHA_LENGTH = 40;
const DATE_LENGTH = 10;
const RECORD_FIELDS = 4;
const LINUX = 'linux';
const NO_ENTRY = 'ENOENT';
const ALREADY_EXISTS = 'EEXIST';
const REFUSAL = Object.freeze({
  CLOSED: 'nightly-admission-window-closed', DIRECTORY: 'nightly-admission-directory-untrusted',
  PARENT: 'nightly-admission-parent-untrusted', FILE: 'nightly-admission-file-untrusted',
  APPROVAL: 'nightly-admission-invalid-approval', MAIN: 'nightly-admission-canonical-main-unavailable',
  DATE: 'nightly-admission-invalid-date', RECORD: 'nightly-admission-invalid-record',
  LINUX: 'nightly-admission-linux-controller-required', UNAPPROVED: 'nightly-admission-main-not-approved',
  CHANGED: 'nightly-admission-input-changed', ARGUMENTS: 'nightly-admission-unexpected-arguments',
});
const DISPATCH_FLAG = '--dispatch';
const SYSTEMCTL = '/usr/bin/systemctl';
const ACCOUNT_ID = '/usr/bin/id';
const QUEUE_UNITS = ['start', '--no-block'];
const QUEUE_STDIO = 'inherit';
const QUEUE_REFUSED = 'nightly-dispatch-unavailable';
const DISPATCH_ARGC = 3;
const ADMISSION_UID = Object.freeze(['-u', 'lagrange-admission']);
const MIRROR = '/var/lib/lagrange-nightly-mirror/repo.git';
const LOCAL_FETCH_REF = 'refs/lagrange-nightly/frozen';
const FORCE_FETCH = '+';
const REF_SEPARATOR = ':';
const REFRESH = ['-c', 'core.hooksPath=/dev/null', '-c', 'http.followRedirects=false',
  '-c', 'credential.helper=', '-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags',
  '--no-auto-maintenance', '--refmap=', '--'];
const MIRROR_TIMEOUT = 180000;
const MIRROR_ERROR = 'nightly-source-object-fetch-incomplete';
const CLOSE_HOUR = 6;
const MAX_RECORD_BYTES = 512;

export {DIRECTORY as NIGHTLY_ADMISSIONS_DIRECTORY};

export function stockholmDate(date = new Date()) {
  return DATE_FORMAT.format(date);
}

function admissionDay(date) {
  if (Number(HOUR_FORMAT.format(date)) >= CLOSE_HOUR) {
    throw new Error(REFUSAL.CLOSED);
  }
  return stockholmDate(date);
}

// The system service pins the paths and UID. The protected parent prevents
// replacement between the directory check and opening a child relative to it.
export function assertNightlyDirectory(dir, uid) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || fs.realpathSync(dir) !== dir ||
      stat.uid !== uid || (stat.mode & GROUP_OR_OTHER_WRITE) !== 0) {
    throw new Error(REFUSAL.DIRECTORY);
  }
  let parent = path.dirname(dir);
  while (parent !== path.dirname(parent)) {
    const ancestor = fs.lstatSync(parent);
    const protectedSticky = ancestor.uid === 0 && (ancestor.mode & STICKY) !== 0;
    if ((ancestor.uid !== 0 && ancestor.uid !== uid) ||
        ((ancestor.mode & GROUP_OR_OTHER_WRITE) !== 0 && !protectedSticky)) {
      throw new Error(REFUSAL.PARENT);
    }
    parent = path.dirname(parent);
  }
}

function readProtectedFile(file, uid, maxBytes = MAX_RECORD_BYTES) {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(file, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & GROUP_OR_OTHER_WRITE) !== 0 ||
        stat.size === 0 || stat.size > maxBytes) {
      throw new Error(REFUSAL.FILE);
    }
    return fs.readFileSync(fd, UTF8);
  } finally {
    fs.closeSync(fd);
  }
}

// Directory and filename checks must precede reading credential-bearing inputs.
export function readNightlyFile(directory, basename, ownerUid, maxBytes = MAX_RECORD_BYTES) {
  if (!basename || path.basename(basename) !== basename) throw new Error(REFUSAL.FILE);
  assertNightlyDirectory(directory, ownerUid);
  return readProtectedFile(path.join(directory, basename), ownerUid, maxBytes);
}

function validSha(sha) {
  return typeof sha === 'string' && sha.length === SHA_LENGTH && SHA.test(sha);
}

function approvedSha(file, uid) {
  assertNightlyDirectory(path.dirname(file), uid);
  const bytes = readProtectedFile(file, uid);
  const sha = bytes.endsWith(NEWLINE) ? bytes.slice(0, -1) : bytes;
  if (!validSha(sha)) throw new Error(REFUSAL.APPROVAL);
  return sha;
}

// ls-remote reads the advertised branch without checking out or executing any
// candidate bytes. A fixed cwd and environment exclude local URL rewrites,
// credential helpers, hooks, proxy credentials and Git/SSH configuration.
export function canonicalMainSha(run = spawnSync) {
  const result = run(GIT, MAIN_QUERY, MAIN_QUERY_OPTIONS);
  const match = /^([a-f0-9]{40})\trefs\/heads\/main\n$/u.exec(result.stdout);
  if (result.status !== 0 || !match || match[0] !== result.stdout) {
    throw new Error(REFUSAL.MAIN);
  }
  return match[1];
}

export function readNightlyAdmission(directory, date, ownerUid) {
  if (!DAY.test(date) || date.length !== DATE_LENGTH) throw new Error(REFUSAL.DATE);
  const record = JSON.parse(readNightlyFile(directory, date + RECORD_SUFFIX, ownerUid));
  if (record?.schema !== SCHEMA) throw new Error(REFUSAL.RECORD);
  const instant = new Date(record.admittedAt);
  if (record.date !== date || !validSha(record.sha) || !Number.isFinite(instant.getTime()) ||
      instant.toISOString() !== record.admittedAt || admissionDay(instant) !== date ||
      Object.keys(record).length !== RECORD_FIELDS) {
    throw new Error(REFUSAL.RECORD);
  }
  return record;
}

function readExisting(directory, date, uid) {
  try {
    return readNightlyAdmission(directory, date, uid);
  } catch (error) {
    if (error.code !== NO_ENTRY) throw error;
    return null;
  }
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function persistNightlyRecord(directory, record, stillAdmitted) {
  const staging = path.join(directory, PENDING_PREFIX + randomUUID());
  const fd = fs.openSync(staging, EXCLUSIVE_CREATE, READ_ONLY_OWNER_AND_GROUP);
  try {
    fs.writeFileSync(fd, JSON.stringify(record) + NEWLINE);
    fs.fsyncSync(fd);
    if (!stillAdmitted()) {
      throw new Error(REFUSAL.CHANGED);
    }
    // Atomic no-clobber publication. Another successful observer or a
    // restart keeps the same original SHA. A partial write is never visible.
    try {
      fs.linkSync(staging, path.join(directory, record.date + RECORD_SUFFIX));
    } catch (error) {
      if (error.code !== ALREADY_EXISTS) throw error;
    }
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(staging);
  }
  syncDirectory(directory);
}

export function freezeNightlyAdmission(options = {}) {
  if (process.platform !== LINUX) throw new Error(REFUSAL.LINUX);
  const {directory = DIRECTORY, approval = APPROVAL, ownerUid = process.getuid(), approvalUid = 0,
    now = () => new Date(), mainSha = canonicalMainSha} = options;
  const date = admissionDay(now());
  assertNightlyDirectory(directory, ownerUid);
  const existing = readExisting(directory, date, ownerUid);
  if (existing) return existing;
  const sha = approvedSha(approval, approvalUid);
  if (mainSha() !== sha) throw new Error(REFUSAL.UNAPPROVED);

  const instant = now();
  const record = {schema: SCHEMA, date, sha, admittedAt: instant.toISOString()};
  persistNightlyRecord(directory, record, () => admissionDay(instant) === date &&
    admissionDay(now()) === date && approvedSha(approval, approvalUid) === sha);
  return readNightlyAdmission(directory, date, ownerUid);
}

// Update the single local object mirror after admission. Each precise source
// remains reachable for the night even when canonical main advances.
export function fetchNightlySource(sha, {mirror = MIRROR, uid = process.getuid(),
  remote = CANONICAL, env = MAIN_ENV, deadline = Date.now() + MIRROR_TIMEOUT} = {}) {
  if (!validSha(sha)) throw new Error(REFUSAL.RECORD);
  assertNightlyDirectory(mirror, uid);
  const remaining = Math.min(MIRROR_TIMEOUT, deadline - Date.now());
  if (!Number.isFinite(remaining) || remaining <= 0) throw new Error(REFUSAL.CLOSED);
  const localRef = FORCE_FETCH + sha + REF_SEPARATOR + LOCAL_FETCH_REF;
  const fetched = spawnGit([...REFRESH, remote, localRef],
    {cwd: mirror, env, encoding: UTF8, timeout: remaining});
  if (fetched.status !== 0) throw new Error(MIRROR_ERROR);
}

// This fixed system service only enqueues dated units. The admission account
// cannot control systemd, and no candidate-supplied arguments reach the bus.
function dispatchNight() {
  const identity = spawnSync(ACCOUNT_ID, ADMISSION_UID, {encoding: UTF8});
  const uid = Number(identity.stdout?.trim());
  if (identity.status !== 0 || !Number.isSafeInteger(uid) || uid <= 0) {
    throw new Error(REFUSAL.FILE);
  }
  const {date} = readNightlyAdmission(DIRECTORY, admissionDay(new Date()), uid);
  const queued = spawnSync(SYSTEMCTL, [...QUEUE_UNITS,
    `lagrange-nightly-report@pending-${date}.service`,
    `lagrange-nightly-observe@${date}.service`], {stdio: QUEUE_STDIO});
  if (queued.status !== 0) throw new Error(QUEUE_REFUSED);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length === 2) {
      const record = freezeNightlyAdmission();
      process.stdout.write(`Frozen nightly candidate ${record.sha} for ${record.date}${NEWLINE}`);
    } else if (process.argv.length === DISPATCH_ARGC && process.argv[2] === DISPATCH_FLAG) {
      dispatchNight();
    } else {
      throw new Error(REFUSAL.ARGUMENTS);
    }
  } catch (error) {
    process.stderr.write(`Nightly admission refused: ${error.message}${NEWLINE}`);
    process.exitCode = 1;
  }
}
