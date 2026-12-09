import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {readNightlyFile, assertNightlyDirectory, stockholmDate} from '../nightly-lab-admission.js';
import {RUNNER_KIND, buildTimedFileResultRecord} from '../test-execution-sections.js';
import {wholeCorpusFiles} from '../plan-test-lane.js';
import {runTestFileSync} from '../run-test-files.js';
import {startNightlyGuest} from './nightly-guest.js';
import {stageNightlySource} from './nightly-source.js';
import {sampleNightlyThermal as thermal} from './nightly-thermal.js';
import {MOVIELENS_FILE, MOVIELENS_SHA256, READINESS, startHeldLabCommand} from './probe.js';
import {MUTEX_DIRECTORY, ROOTFS, RUNTIME, NIGHTLY_SOURCE_MIRROR, assertNightlySha, nightlyDeadline}
  from './nightly-worker-config.js';

const INPUT_LIMIT = 1024 * 1024;
const REQUEST_KEYS = ['date', 'files', 'operation', 'phase', 'sha', 'worker'];
const HOST_CONFIGURATION = '/etc/lagrange-nightly';
const WORKER_STATE = '/var/lib/lagrange-local-corpus/nightly-worker';
const HOLD = '--held';
const SELF = fileURLToPath(import.meta.url);
const MUTEX = 'machine.lock';
const BUSY_STATUS = 98;
const HELD_FD = 9;
const TEXT = 'utf8';
const ERROR = 'error';
const REFUSED = 'worker-refused';
const UNAVAILABLE = 'worker-unavailable';
const INTERRUPTED = 'execution-interrupted';
const THERMAL = 'worker-thermal';
const INVALID = 'invalid-evidence';
const WORKER_PHASES = new Set(['corpus', 'static', 'models']);
const RESULT = 'nightly-lab-worker/1';
const PRIVATE = 0o700;
const SANDBOX_TAP_ENV = ['TAP_TIMEOUT', 'TAP_ALLOW_INCOMPLETE_COVERAGE',
  'TAP_FAIL_SKIP', 'TAP_FAIL_TODO', '_TAPJS_PROCESSINFO_COVERAGE_'];
const OS_ENV = {PATH: '/usr/bin:/bin', HOME: '/nonexistent', LAB_LOCK_DIR: MUTEX_DIRECTORY,
  GIT_CONFIG_GLOBAL: '/etc/lagrange-nightly/gitconfig', GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0'};
const RUN_ENV = ['--setenv', 'PATH', '/runtime:/usr/bin:/bin', '--setenv', 'HOME', '/tmp'];
const NODE_IN_JAIL = '/runtime/node';
// The checkout is supervisor-owned and mounted read-only. Only that specific
// path is an additional safe repository for the subordinate test UID.
const SAFE_CHECKOUT = ['--setenv', 'GIT_CONFIG_NOSYSTEM', '1',
  '--setenv', 'GIT_CONFIG_GLOBAL', '/dev/null', '--setenv', 'GIT_CONFIG_COUNT', '1',
  '--setenv', 'GIT_CONFIG_KEY_0', 'safe.directory', '--setenv', 'GIT_CONFIG_VALUE_0'];
const ISOLATE = ['/usr/bin/bwrap', '--info-fd', '3', '--unshare-pid', '--unshare-net', '--unshare-ipc',
  '--unshare-uts', '--new-session', '--die-with-parent', '--clearenv',
  '--ro-bind', path.join(ROOTFS, 'usr'), '/usr', '--symlink', 'usr/lib', '/lib',
  '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/bin', '/bin',
  '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/var', '--tmpfs', '/runtime', '--perms',
  '01777', '--tmpfs', '/tmp', '--ro-bind', RUNTIME, RUNTIME];
const UNPRIVILEGED = ['--', '/usr/bin/setpriv', '--reuid=65532', '--regid=65532',
  '--clear-groups', '--no-new-privs', '--'];
const UNMAP = ['--map-auto', '--map-root-user'];
const CAPTURE_LIMIT = 16 * 1024 * 1024;
const CLEANUP = {outcome: 'complete', reason: 'resources-released'};
const NO_WORK = {outcome: 'complete', reason: 'nothing-admitted'};
const UNKNOWN_CLEANUP = {outcome: ERROR, reason: 'cleanup-unconfirmed'};
const KNOWN_REFUSALS = new Set([REFUSED, THERMAL, INTERRUPTED, INVALID, READINESS.NO_DATASET]);

const CORPUS = 'corpus';
const INSPECT = 'inspect';
const EXECUTE = 'execute';
const LEDGER = 'test-results.ndjson';
const PHYSICAL = 'physical';
const CONFIG_FILE = 'worker.json';
const TOOLS = 'usr';
const SYSTEM_CONFIG = 'etc';
const JDK_CONFIG = /^(?:alternatives|java-[1-9]\d*-openjdk)$/u;
const CHILD_PID = 'child-pid';
const PID_PREFIX = 'pid-';
const NO_PROCESS = 'ESRCH';
const WATCHDOG = fileURLToPath(new URL('./nightly-thermal.js', import.meta.url));
const WATCHDOG_EXTENSION = 5000;
const CAPTURE = '.capture';
const CHECKOUT = 'source';
const MODULES = 'node_modules';
const SHARED_OBJECTS = path.join(NIGHTLY_SOURCE_MIRROR, 'objects');
const LOCKFILE = 'package-lock.json';
const FIXTURE_ROOT = path.dirname(RUNTIME);
const FIXTURE_LIMIT = 2 * 1024 * 1024;
const DIGEST = 'sha256';
const HEX = 'hex';
const NO_FILE = 'ENOENT';
const READ_ONLY = 0o444;
const SOURCE_DIRECTORY = 0o755;
const JAIL = {env: '--setenv', read: '--ro-bind', write: '--bind', chdir: '--chdir'};
const OUTPUT = 'output';
const TEST_OUTPUT = 'test-output';
const TAP = 'tap';
const TAP_HOME = '.tap';
const JSON_SUFFIX = '.json';
const CREATE = 'wx';
const UNSHARE = '/usr/bin/unshare';
const SYSTEM_ROOT = '/';
const IGNORE = 'ignore';
const COMMAND_STDIO = [IGNORE, 'pipe', 'pipe'];
const FORCE_KILL = 'SIGKILL';
const SEPARATOR = '-';
const NIGHTLY_CORPUS = 'nightly-corpus';
const RESULTS = 'results.ndjson';
const NEWLINE = '\n';
const SCRATCH = 'scratch-';
const JAIL_WRITE = 0o777;
const REMOVE_SCRATCH = ['/bin/rm', '-rf', '--'];
const MAPPING_PROBE = ['/bin/true'];
const MOUNTINFO = '/proc/self/mountinfo';
const MOUNT_ESCAPE = /\\([0-7]{3})/gu;
const OCTAL = 8;
const FIELD = ' ';
const PURPOSE = 'nightly-';
const CLOSED = 'close';
const HELD = 'held';
const THERMAL_QUERY = 'thermal';
const PHYSICAL_SAMPLE_MS = 5000;
const JSON_START = '{';
const RELEASED = 'released';
const BUSY = 'busy';
const FAILED = 'failed';
const WORKER_BUSY = 'worker-busy';

function failure(reason, cleanup = UNKNOWN_CLEANUP) {
  return {schema: RESULT, verdict: {outcome: ERROR, reason}, cleanup};
}

function isolated(request) {
  assertNightlySha(request.sha);
  const close = nightlyDeadline(request.date);
  if (stockholmDate() !== request.date || Date.now() >= close) throw new Error(INTERRUPTED);
  return {close};
}

function parseWorkerRequest(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > INPUT_LIMIT) throw new Error(REFUSED);
  const request = JSON.parse(text);
  if (!request || !isDeepStrictEqual(Object.keys(request).sort(), REQUEST_KEYS) ||
      !WORKER_PHASES.has(request.phase) ||
      ![INSPECT, EXECUTE].includes(request.operation) ||
      !Array.isArray(request.files) ||
      !request.files.every((file) => typeof file === 'string') ||
      new Set(request.files).size !== request.files.length ||
      (request.operation === EXECUTE && request.phase === CORPUS) !== (request.files.length > 0)) {
    throw new Error(REFUSED);
  }
  return request;
}

function mountField(field) {
  return field.replace(MOUNT_ESCAPE,
    (escape, code) => String.fromCharCode(Number.parseInt(code, OCTAL)));
}

const MOUNTINFO_ID_FIELD = 0;
const MOUNTINFO_PARENT_FIELD = 1;
const MOUNTINFO_ROOT_FIELD = 3;
const MOUNTINFO_POINT_FIELD = 4;

// The root of the effective mount at a mount point: of its entries, the one no
// other entry is stacked on. Absent or ambiguous is null.
function effectiveMountRoot(mountinfo, mountPoint) {
  const entries = mountinfo.split(NEWLINE).map((line) => line.split(FIELD))
    .filter((fields) => fields.length > MOUNTINFO_POINT_FIELD &&
      mountField(fields[MOUNTINFO_POINT_FIELD]) === mountPoint);
  const top = entries.filter((entry) =>
    !entries.some((other) => other[MOUNTINFO_PARENT_FIELD] === entry[MOUNTINFO_ID_FIELD]));
  return top.length === 1 ? mountField(top[0][MOUNTINFO_ROOT_FIELD]) : null;
}

// The view reaches the canonical lock through a file bind, so the lock is the
// commissioned inode only while that inode is singly linked under the name the
// bind was made from. Removed and recreated, the bind keeps an unlinked inode
// (its root gains //deleted); renamed and recreated, it keeps the old inode
// under the new name. Either is a second lock.
function assertCommissionedLock(local, lock, mountinfo, mountPoint) {
  if (!lock.isFile() || lock.nlink !== 1n ||
      String(lock.dev) !== local.lockDev || String(lock.ino) !== local.lockIno ||
      typeof local.lockRoot !== 'string' || effectiveMountRoot(mountinfo, mountPoint) !== local.lockRoot) {
    throw new Error(REFUSED);
  }
}

function observeCommissionedLock(local, view = path.join(MUTEX_DIRECTORY, MUTEX)) {
  const lock = fs.lstatSync(view, {bigint: true});
  assertCommissionedLock(local, lock, fs.readFileSync(MOUNTINFO, TEXT), fs.realpathSync(view));
  return lock;
}

function readLocalCommission(request, held) {
  const local = JSON.parse(readNightlyFile(HOST_CONFIGURATION, CONFIG_FILE, 0));
  if (local.name !== request.worker || !Array.isArray(local.roles) ||
      !local.roles.includes(request.phase)) throw new Error(REFUSED);
  const lock = observeCommissionedLock(local);
  if (held) {
    const inherited = fs.fstatSync(HELD_FD, {bigint: true});
    if (inherited.dev !== lock.dev || inherited.ino !== lock.ino) throw new Error(REFUSED);
  }
}

// bwrap's info-fd is written by the host launcher before the candidate starts.
// The PID namespace init's disappearance is the external cleanup observation.
function sandboxFinished(infoPath) {
  try {
    const pid = JSON.parse(fs.readFileSync(infoPath, TEXT))[CHILD_PID];
    if (!Number.isSafeInteger(pid) || pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      // hidepid or a different subordinate UID is not evidence of termination.
      return error.code === NO_PROCESS;
    }
  } catch {
    return false;
  }
}

function javaConfiguration() {
  const etc = path.join(ROOTFS, SYSTEM_CONFIG);
  assertNightlyDirectory(etc, 0);
  const mounts = [];
  for (const name of fs.readdirSync(etc)) {
    if (!JDK_CONFIG.test(name)) continue;
    const source = path.join(etc, name);
    assertNightlyDirectory(source, 0);
    mounts.push(JAIL.read, source, path.join(SYSTEM_ROOT, SYSTEM_CONFIG, name));
  }
  return mounts;
}

function isolatedLauncher(sourceRoot, scratch, deadline, observations) {
  const java = javaConfiguration();
  return (command, args, options = {}) => {
    thermal(deadline);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(INTERRUPTED);
    const env = [];
    for (const key of SANDBOX_TAP_ENV) {
      if (options.env?.[key] !== undefined) env.push(JAIL.env, key, options.env[key]);
    }
    const candidateCommand = command === process.execPath ? NODE_IN_JAIL : command;
    const jail = [...UNMAP, ...ISOLATE, ...java, JAIL.read, process.execPath, NODE_IN_JAIL,
      JAIL.read, sourceRoot, sourceRoot, JAIL.read, SHARED_OBJECTS, SHARED_OBJECTS,
      JAIL.read, path.join(RUNTIME, MODULES), path.join(sourceRoot, MODULES),
      JAIL.write, path.join(scratch, OUTPUT),
      path.join(sourceRoot, TEST_OUTPUT), JAIL.write, path.join(scratch, TAP),
      path.join(sourceRoot, TAP_HOME), JAIL.chdir, options.cwd ?? sourceRoot, ...RUN_ENV,
      ...env, ...SAFE_CHECKOUT, sourceRoot, ...UNPRIVILEGED, candidateCommand, ...args];
    const infoName = PID_PREFIX + observations.length + JSON_SUFFIX;
    const infoPath = path.join(path.dirname(scratch), infoName);
    const info = fs.openSync(infoPath, CREATE, PRIVATE);
    const capture = fs.openSync(infoPath + CAPTURE, CREATE, PRIVATE);
    observations.push(infoPath);
    try {
      const limit = Math.min(deadline, Date.now() + (options.timeout ?? remaining));
      const monitored = spawnSync(process.execPath, [WATCHDOG, String(limit), ...jail], {
        env: OS_ENV, cwd: SYSTEM_ROOT, encoding: TEXT,
        stdio: [...(options.stdio ?? COMMAND_STDIO), info, capture],
        timeout: remaining + WATCHDOG_EXTENSION, killSignal: FORCE_KILL, maxBuffer: CAPTURE_LIMIT});
      if (monitored.status !== 0) throw new Error(UNAVAILABLE);
      const observed = JSON.parse(fs.readFileSync(infoPath + CAPTURE, TEXT));
      if (observed.reason) {
        throw Object.assign(new Error(observed.reason), {
          stdout: monitored.stdout, stderr: monitored.stderr,
        });
      }
      return {...monitored, status: observed.status, signal: observed.signal};
    } finally {
      fs.closeSync(capture);
      fs.closeSync(info);
    }
  };
}

// Check the sealed input once per admission or shard. The existing read-only
// source mount exposes this single private copy at its expected relative path.
export function prepareNightlyCorpusFixture(installed, ownerUid, source) {
  const file = path.join(installed, MOVIELENS_FILE);
  let ratings;
  try {
    ratings = readNightlyFile(path.dirname(file), path.basename(file), ownerUid, FIXTURE_LIMIT);
  } catch (error) {
    if (error.code === NO_FILE) throw new Error(READINESS.NO_DATASET);
    throw error;
  }
  if (createHash(DIGEST).update(ratings).digest(HEX) !== MOVIELENS_SHA256) {
    throw new Error(READINESS.NO_DATASET);
  }
  if (source !== undefined) {
    let parent = source;
    assertNightlyDirectory(parent, process.getuid());
    for (const component of path.dirname(MOVIELENS_FILE).split(path.sep)) {
      parent = path.join(parent, component);
      const created = fs.mkdirSync(parent, {recursive: true, mode: SOURCE_DIRECTORY});
      assertNightlyDirectory(parent, process.getuid());
      if (created) fs.chmodSync(parent, SOURCE_DIRECTORY);
    }
    const target = path.join(source, MOVIELENS_FILE);
    fs.writeFileSync(target, ratings, {flag: CREATE, mode: READ_ONLY});
    fs.chmodSync(target, READ_ONLY);
  }
}

function checkedSource(request, provisioned, scratch) {
  assertNightlyDirectory(provisioned, 0);
  assertNightlyDirectory(ROOTFS, 0);
  assertNightlyDirectory(path.join(ROOTFS, TOOLS), 0);
  assertNightlyDirectory(RUNTIME, 0);
  const source = path.join(scratch, CHECKOUT);
  const checkout = stageNightlySource(provisioned, source, request.sha);
  const lock = fs.readFileSync(path.join(source, LOCKFILE));
  if (!lock.equals(fs.readFileSync(path.join(RUNTIME, LOCKFILE)))) {
    throw new Error(REFUSED);
  }
  for (const mount of [TAP_HOME, TEST_OUTPUT, MODULES]) {
    const directory = path.join(source, mount);
    fs.mkdirSync(directory, {recursive: true});
    if (fs.realpathSync(directory) !== directory) throw new Error(REFUSED);
  }
  if (request.phase === CORPUS) prepareNightlyCorpusFixture(FIXTURE_ROOT, 0, source);
  return checkout;
}

function corpus(request, checkout, evidenceDirectory, launch) {
  const manifest = new Set(wholeCorpusFiles(checkout.root));
  if (!request.files.every((file) => manifest.has(file))) throw new Error(REFUSED);
  const runs = [];
  for (const file of request.files) {
    try {
      const observed = runTestFileSync(file, {cwd: checkout.root, print: false,
        resultsDirectory: path.join(evidenceDirectory, TAP),
        ledgerFile: path.join(evidenceDirectory, LEDGER), runProcess: launch});
      const run = {runId: request.worker + SEPARATOR + file, elapsedMs: observed.elapsedMs,
        durationMs: observed.elapsedMs, startedAt: observed.startedAt ?? null,
        finishedAt: observed.finishedAt ?? null, runnerKind: RUNNER_KIND.NIGHTLY_JAIL,
        checkout, argv: [NIGHTLY_CORPUS],
        planned: [file], results: [buildTimedFileResultRecord(file, observed)],
        exitStatus: observed.ok ? 0 : 1, complete: true};
      fs.appendFileSync(path.join(evidenceDirectory, RESULTS), JSON.stringify(run) + NEWLINE);
      runs.push(run);
    } catch (error) {
      return {...failure(KNOWN_REFUSALS.has(error.message) ? error.message : UNAVAILABLE), runs};
    }
  }
  return {runs};
}

// Every launch maps the observer's subordinate range with `unshare --map-auto`
// (util-linux 2.38 or later). Admission makes the same mapping once, so a
// worker that cannot is refused instead of failing each launch.
function assertJailMapping(run = spawnSync) {
  const probe = run(UNSHARE, [...UNMAP, ...MAPPING_PROBE],
    {env: OS_ENV, cwd: SYSTEM_ROOT, stdio: IGNORE});
  if (probe.status !== 0) throw new Error(REFUSED);
}

const INSPECTION = Object.freeze({thermal, directory: assertNightlyDirectory,
  mapping: assertJailMapping, fixture: prepareNightlyCorpusFixture});

// Admission: every check a launch depends on, refused before any work is sent.
function inspectWorker(request, provisioned, deadline, checks = INSPECTION) {
  try {
    checks.thermal(deadline);
    checks.directory(provisioned, 0);
    checks.mapping();
    if (request.phase === CORPUS) checks.fixture(FIXTURE_ROOT, 0);
    return {schema: RESULT, eligible: true, cleanup: CLEANUP};
  } catch (error) {
    return failure(KNOWN_REFUSALS.has(error.message) ? error.message : UNAVAILABLE, CLEANUP);
  }
}

async function heldExecution(request, provisioned, deadline) {
  readLocalCommission(request, true);
  if (request.operation === INSPECT) return inspectWorker(request, provisioned, deadline);
  assertNightlyDirectory(WORKER_STATE, process.getuid());
  const evidenceDirectory = path.join(WORKER_STATE, request.date + SEPARATOR + request.phase);
  fs.mkdirSync(evidenceDirectory, {mode: PRIVATE});
  const scratch = fs.mkdtempSync(path.join(evidenceDirectory, SCRATCH));
  let response;
  const observations = [];
  try {
    thermal(deadline);
    const checkout = checkedSource(request, provisioned, scratch);
    const sourceRoot = checkout.root;
    for (const name of [OUTPUT, TAP]) {
      const writable = path.join(scratch, name);
      fs.mkdirSync(writable);
      fs.chmodSync(writable, JAIL_WRITE);
    }
    const runCommand = isolatedLauncher(sourceRoot, scratch, deadline, observations);
    if (request.phase === CORPUS) {
      response = corpus(request, checkout, evidenceDirectory, runCommand);
    } else {
      const {runNightlyChecks, readNightlyCheckProgress} =
        await import('../checks/nightly-static-models.js');
      const verdict = await runNightlyChecks({phase: request.phase, sha: request.sha,
        sourceRoot, evidenceDirectory, runCommand});
      response = {verdict, progress: readNightlyCheckProgress(evidenceDirectory, request)};
    }
  } catch (error) {
    response = failure(KNOWN_REFUSALS.has(error.message) ? error.message : UNAVAILABLE);
  }
  const removed = spawnSync(UNSHARE, [...UNMAP, ...REMOVE_SCRATCH, scratch],
    {env: OS_ENV, cwd: SYSTEM_ROOT, stdio: IGNORE});
  const clean = removed.status === 0 && !fs.existsSync(scratch) &&
    observations.every(sandboxFinished);
  const cleanup = clean ? CLEANUP : UNKNOWN_CLEANUP;
  return {...response, schema: RESULT, cleanup};
}

const PHYSICAL_COMMAND = /^physical-hold (\d{4}-\d{2}-\d{2}) ([0-9a-f]{40}) ([a-z][a-z0-9-]{0,62})$/u;
const BOOT_ID = '/proc/sys/kernel/random/boot_id';
const KERNEL_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function emit(record) {
  process.stdout.write(JSON.stringify(record) + NEWLINE);
}

function underLock(request, close, args) {
  return startHeldLabCommand({command: process.execPath, args: [SELF, ...args],
    waitMs: 1, expectedMs: close - Date.now(), purpose: PURPOSE + request.phase,
    sha: request.sha, env: OS_ENV});
}

function closeOf(child) {
  return new Promise((resolve, reject) => {
    child.once(ERROR, reject);
    child.once(CLOSED, (status) => resolve(status));
    child.stdin.on(ERROR, () => {}); // A lock refusal closes the peer's input.
    child.stderr.resume();
  });
}

function heldReading(close) {
  const reading = thermal(close);
  const bootId = fs.readFileSync(BOOT_ID, TEXT).trim();
  if (!KERNEL_ID.test(bootId)) throw new Error(REFUSED);
  return {state: HELD, bootId, cpuCelsius: reading.cpuCelsius, nvmeCelsius: reading.nvmeCelsius};
}

function sampleWhileHeld(close, guest) {
  try {
    if (!guest.held()) throw new Error(REFUSED);
    emit(heldReading(close));
  } catch (error) {
    // The guest owner must stop the workload before relinquishing this host.
    emit({state: FAILED, reason: error.message === THERMAL ? THERMAL : REFUSED});
  }
}

async function physicalHold(original, held) {
  const match = PHYSICAL_COMMAND.exec(original);
  if (!match || match[0] !== original) throw new Error(REFUSED);
  const [, date, sha, worker] = match;
  const request = {date, sha, worker, phase: PHYSICAL};
  const {close} = isolated(request);
  readLocalCommission(request, held);
  if (held) {
    thermal(close);
    const guest = await startNightlyGuest(close, WORKER_STATE);
    const input = createInterface({input: process.stdin});
    const end = () => {
      input.close();
      process.stdin.destroy();
    };
    const expiry = setTimeout(end, Math.max(1, close - Date.now()));
    const guardian = setInterval(() => {
      try {
        thermal(close);
        if (!guest.held()) throw new Error(REFUSED);
      } catch (error) {
        emit({state: FAILED, reason: error.message === THERMAL ? THERMAL : REFUSED});
        end();
      }
    }, PHYSICAL_SAMPLE_MS);
    try {
      sampleWhileHeld(close, guest);
      for await (const line of input) {
        if (line !== THERMAL_QUERY) throw new Error(REFUSED);
        sampleWhileHeld(close, guest);
      }
    } finally {
      clearTimeout(expiry);
      clearInterval(guardian);
      await guest.stop();
    }
    return;
  }
  const child = underLock(request, close, [HOLD, original]);
  const ended = closeOf(child);
  process.stdin.pipe(child.stdin);
  const lines = createInterface({input: child.stdout});
  for await (const line of lines) {
    if (line.startsWith(JSON_START)) emit(JSON.parse(line));
  }
  const status = await ended;
  process.stdin.unpipe(child.stdin);
  process.stdin.destroy();
  emit({state: status === 0 ? RELEASED : status === BUSY_STATUS ? BUSY : FAILED});
}

async function workerMain(args, text, request) {
  const {close} = isolated(request);
  if (args.length === 1 && args[0] === HOLD) {
    return heldExecution(request, NIGHTLY_SOURCE_MIRROR, close);
  }
  if (args.length !== 0 || process.env.SSH_ORIGINAL_COMMAND) throw new Error(REFUSED);
  readLocalCommission(request, false);
  const child = underLock(request, close, [HOLD]);
  const ended = closeOf(child);
  child.stdin.end(text);
  const chunks = [];
  let size = 0;
  for await (const chunk of child.stdout) {
    size += chunk.length;
    if (size > CAPTURE_LIMIT) throw new Error(INVALID);
    chunks.push(chunk);
  }
  const status = await ended;
  if (status === BUSY_STATUS) return failure(WORKER_BUSY, NO_WORK);
  if (status !== 0) return failure(UNAVAILABLE);
  const response = JSON.parse(Buffer.concat(chunks).toString(TEXT));
  if (!isDeepStrictEqual(response.request, request)) throw new Error(INVALID);
  return response;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 2 && args[0] === HOLD) await physicalHold(args[1], true);
    else if (process.env.SSH_ORIGINAL_COMMAND) {
      await physicalHold(process.env.SSH_ORIGINAL_COMMAND, false);
    } else {
      const chunks = [];
      let size = 0;
      for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > INPUT_LIMIT) throw new Error(REFUSED);
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString(TEXT);
      const request = parseWorkerRequest(text);
      const result = await workerMain(args, text, request);
      emit({...result, request, observedAt: result.observedAt ?? new Date().toISOString()});
    }
  } catch {
    emit(failure(REFUSED));
    process.exitCode = 1;
  }
}

export {
  INSPECTION, assertCommissionedLock, assertJailMapping, inspectWorker, observeCommissionedLock,
  parseWorkerRequest,
};
