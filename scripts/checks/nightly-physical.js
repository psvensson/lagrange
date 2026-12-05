/** Run the existing formation and restart witnesses against dedicated guest Docker engines.
 * Physical host leases live in the parent and outlast guest tunnels and both scenario runs. */
import fs from 'node:fs';
import path from 'node:path';
import {spawn, execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {runHarness} from '../lab/harness.js';
import {spawnGit} from './git-invocation.js';
import {dockerfileContextRoots} from '../../test/distributed/harness/docker-build-context.js';
import {requireGroupTermination} from './local-corpus-observation.js';
import {RUNTIME, nightlyPhysicalScenarioConfig, nightlySshArgs} from '../lab/nightly-worker-config.js';
import {NIGHTLY_INSUFFICIENT_HOSTS_REASON} from '../nightly-lab-observation.js';
import {verifyEvidenceDir} from '../../src/utils/certification-evidence-record.js';
import {CERTIFICATION_CONDITION} from '../../test/distributed/harness/scenario-certification.js';
import {SCENARIO_OUTCOME} from '../../test/distributed/harness/scenario-outcome.js';
import {observedPublicPathFailure}
  from '../../test/distributed/scenarios/public-path-baseline-helpers.js';
import {commitIdentityProblem, observeCommitIdentity}
  from '../../test/distributed/harness/certification-image-identity.js';

const FORMATION = 'public-path-multinode-baseline';
const RECOVERY = 'rolling-restart';
const SELF = fileURLToPath(import.meta.url);
const SSH = '/usr/bin/ssh';
const GUEST = 'lagrange-formation@';
const HELD = 'held';
const RELEASED = 'released';
const TIMEOUT = 15_000;
const GUEST_BOOT_MS = 120000;
const INTERVAL = 5_000;
const BOOT = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const TEXT = 'utf8';
const GROUP_REMAINS = 'physical-helpers-unaccounted';
const THERMAL = 'worker-thermal';
const DIRECTORY = 'physical';
const CONFIG = 'physical-config.json';
const CERTS = 'certification';
const FRESH = Object.freeze({flag: 'wx', mode: 0o600});
const COMPLETE = Object.freeze({outcome: 'complete', reason: 'resources-released'});
const EMPTY = Object.freeze({outcome: 'complete', reason: 'nothing-admitted'});
const UNKNOWN = Object.freeze({outcome: 'error', reason: 'cleanup-unconfirmed'});
const INVALID = Object.freeze({outcome: 'error', reason: 'invalid-evidence'});
const UNCLASSIFIED = Object.freeze({outcome: 'error', reason: 'unclassified-physical-failure'});
const INTERRUPTED = Object.freeze({outcome: 'error', reason: 'execution-interrupted'});
const UNAVAILABLE = Object.freeze({outcome: 'error', reason: 'worker-unavailable'});
const INSUFFICIENT = Object.freeze({outcome: 'outstanding', reason: NIGHTLY_INSUFFICIENT_HOSTS_REASON});
const SUCCESS = Object.freeze({outcome: 'complete', reason: 'validated-physical-evidence'});
const FAILURE = Object.freeze({outcome: 'failure', reason: 'observed-physical-failure'});
const SHA = /^[0-9a-f]{40}$/u;
const GUEST_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
  '-o', 'ForwardAgent=no', '-o', 'ConnectTimeout=5'];
// Engines are exclusive to this run. Retained image/build cache is identified
// separately; any container, volume or custom network prevents a cleanup claim.
const CHECK_ENGINE = 'set -eu; docker ps -aq; docker volume ls -q; docker network ls --filter type=custom -q';
const IMAGE_USAGE = 'set -eu; docker image ls --no-trunc --digests; docker system df';
const TRUSTED_ENTRIES = ['architecture', 'docs', 'scripts', 'src', 'test', 'node_modules',
  'package.json', 'package-lock.json'];
const RECOVERY_REPORT = RECOVERY + '.report.json';

const NEWLINE = '\n';
const REFUSED = Object.freeze({outcome: 'outstanding', reason: 'not-admitted'});
const IGNORE = 'ignore';
const CAPTURE = [IGNORE, 'pipe', 'pipe'];
const LEASE_STDIO = ['pipe', 'pipe', IGNORE];
const JSON_SUFFIX = '.json';
const KILL = 'SIGKILL';
const LINE_LIMIT = 1024;
const ERROR = 'error';
const CLOSED = 'close';
const BUSY = 'busy';
const WORKER_BUSY = 'worker-busy';
const FAILED = 'failed';
const READ_THERMAL = 'thermal\n';
const INDEX = ['ls-files', '-z'];
const NUL = '\0';
const PARENT = '..';
const GIT_META = '.git';
const DOCKERFILE = 'Dockerfile';
const PRIVATE_DIR = 0o700;
const OUTPUT = '--output';
const REPORT = '.report.json';
const LOG = 'harness.log';
const NODES_FILE = 'nodes.json';
const GONE = 'ESRCH';
const REJECTED = 'rejected';
const WINDOW_CLOSED = {outcome: 'outstanding', reason: 'window-closed'};
const BEFORE = 'before';
const AFTER = 'after';
const LINUX = 'linux';
const FAILURE_FILE = 'failure.json';
const INPUT_ARG = 3;
const ISSUE = {incomplete: 'incomplete physical lease', release: 'unconfirmed physical lease release',
  channel: 'physical lease channel failed', lease: 'physical lease unavailable',
  build: 'invalid build source', unsafe: 'unsafe build input', untracked: 'untracked build input',
  candidate: 'invalid physical candidate', source: 'ineligible physical checkout',
  changed: 'physical checkout changed', window: 'nightly window closed',
  shared: 'shared physical host', dirty: 'busy guest'};
const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayFind = Function.call.bind(Array.prototype.find);
const arraySome = Function.call.bind(Array.prototype.some);
const trim = Function.call.bind(String.prototype.trim);
const split = Function.call.bind(String.prototype.split);
const startsWith = Function.call.bind(String.prototype.startsWith);
const ENV = {PATH: '/usr/local/lib/lagrange-nightly:/usr/bin:/bin', HOME: '/nonexistent',
  GIT_CONFIG_GLOBAL: '/etc/lagrange-nightly/gitconfig', GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0'};

function privateFile(root, name, value) {
  fs.writeFileSync(path.join(root, name), JSON.stringify(value) + NEWLINE, FRESH);
}

function acknowledgedWrites(visibility) {
  return Number.isSafeInteger(visibility?.acknowledgedWriteCount) &&
    visibility.acknowledgedWriteCount > 0;
}

function recoveryLoss(entry) {
  const visibility = entry.details?.diagnostics?.partialResult?.acknowledgedWriteVisibility;
  return visibility?.lossDetected === true && acknowledgedWrites(visibility) &&
    visibility.oracleBlind === false && visibility.verified === false &&
    visibility.durableWitnessVerified === true &&
    Number.isSafeInteger(visibility.reachableNodeCount) && visibility.reachableNodeCount > 0;
}

function completeRecovery(details, size) {
  const visibility = details?.acknowledgedWriteVisibility;
  const restarts = details?.restartedNodes;
  return acknowledgedWrites(visibility) && visibility.verified === true &&
    visibility.lossDetected === false && visibility.durableWitnessVerified === true &&
    visibility.oracleBlind === false && visibility.reachableNodeCount === size &&
    Array.isArray(restarts) && restarts.length === size - 1 &&
    new Set(restarts).size === restarts.length &&
    arrayEvery(restarts, (id) => typeof id === 'string' && id.length > 0);
}

function scenarioHasOutcome(entry, outcome) {
  return entry.outcome === outcome &&
    entry.passed === (outcome === SCENARIO_OUTCOME.PASSED);
}

function refusedScenario(entry) {
  return scenarioHasOutcome(entry, SCENARIO_OUTCOME.REFUSED) && entry.refusal;
}

function failedRecoveryVerdict(entry) {
  if (recoveryLoss(entry)) return FAILURE;
  return typeof entry.error === 'string' && entry.error.length ? UNCLASSIFIED : INVALID;
}

// Read the report-writer and rolling-restart scenario's recorded observations.
export function recoveryVerdict(report, size) {
  if (report?.scenarios?.length !== 1) return INVALID;
  const [entry] = report.scenarios;
  if (entry?.scenario !== RECOVERY || entry.clusterSize !== size) return INVALID;
  if (refusedScenario(entry)) return REFUSED;
  if (entry.refusal) return INVALID;
  if (scenarioHasOutcome(entry, SCENARIO_OUTCOME.FAILED)) return failedRecoveryVerdict(entry);
  return scenarioHasOutcome(entry, SCENARIO_OUTCOME.PASSED) &&
    completeRecovery(entry.details, size) ? SUCCESS : INVALID;
}

function exactFormationHosts({manifest, entry}, sha, size) {
  const identity = arrayFind(entry.certification.conditions, (condition) =>
    condition.condition === CERTIFICATION_CONDITION.COMMIT_IDENTITY);
  return entry.clusterSize === size && manifest.hostSet.length === size &&
    new Set(manifest.hostSet).size === size && manifest.missingNodeLogs.length === 0 &&
    identity?.met === true && identity.evidence.identity?.requestedSha === sha &&
    commitIdentityProblem(identity.evidence.identity) === null;
}

function sameFormationRequest({manifest, entry}, sha) {
  const certification = entry.certification;
  return entry.scenario === FORMATION && manifest.scenario === FORMATION &&
    manifest.requestedSha === sha && certification.requestedSha === sha &&
    certification.requested === true && manifest.outcome === entry.outcome &&
    manifest.certified === certification.certified && manifest.sha === certification.sha;
}

function formationVerdict(archive, sha, size) {
  if (!sameFormationRequest(archive, sha)) return INVALID;
  const {entry} = archive;
  const certification = entry.certification;
  if (refusedScenario(entry) && certification.certified === false) return REFUSED;
  if (entry.refusal || !exactFormationHosts(archive, sha, size)) return INVALID;
  if (scenarioHasOutcome(entry, SCENARIO_OUTCOME.PASSED) &&
      certification.certified === true && certification.sha === sha) return SUCCESS;
  if (scenarioHasOutcome(entry, SCENARIO_OUTCOME.FAILED) &&
      certification.certified === false) {
    return observedPublicPathFailure(entry) ? FAILURE : UNCLASSIFIED;
  }
  return INVALID;
}

export function readPhysicalResult(work, sha, size, status) {
  try {
    const dir = path.join(work, CERTS, sha);
    const runs = fs.readdirSync(dir);
    if (runs.length !== 1) return INVALID;
    const formation = formationVerdict(verifyEvidenceDir(path.join(dir, runs[0])), sha, size);
    if (formation !== SUCCESS) return formation;
    const report = fs.readFileSync(path.join(work, RECOVERY_REPORT), TEXT);
    const observed = recoveryVerdict(JSON.parse(report), size);
    return observed === SUCCESS && status !== 0 ? INVALID : observed;
  } catch {
    return INVALID;
  }
}

function guestEngine(worker, command) {
  return execFileSync(SSH, [...GUEST_OPTIONS, GUEST + worker.guestAddress, command],
    {encoding: TEXT, timeout: TIMEOUT, stdio: CAPTURE});
}

function accountGuests(work, workers, stage, inspect = guestEngine) {
  const accounted = arrayMap(workers, (worker) => ({host: worker.name,
    workloads: trim(inspect(worker, CHECK_ENGINE)), imageUsage: inspect(worker, IMAGE_USAGE)}));
  privateFile(work, stage + JSON_SUFFIX, accounted);
  return arrayEvery(accounted, (guest) => guest.workloads === '');
}

export function observeGuestCleanup(work, workers, inspect = guestEngine) {
  try {
    return accountGuests(work, workers, AFTER, inspect) ? COMPLETE : UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}

async function awaitGuestEngines(work, hosts, leases, deadline) {
  const end = Math.min(deadline, Date.now() + GUEST_BOOT_MS);
  let unavailable;
  while (Date.now() < end) {
    await sampleLeases(leases);
    try {
      return accountGuests(work, hosts, BEFORE);
    } catch (error) {
      // Newly started disposable guests may not have opened SSH/Docker yet.
      // No scenario is admitted until every one actually answers clean.
      unavailable = error;
      await delay(INTERVAL);
    }
  }
  throw unavailable || new Error(ISSUE.window);
}

async function sampleLeases(leases) {
  const samples = await Promise.allSettled(arrayMap(leases, (lease) => lease.sample()));
  const rejected = arrayFind(samples, (sample) => sample.status === REJECTED);
  if (rejected) throw rejected.reason;
}

async function timedLine(iterator, child) {
  const watchdog = setTimeout(() => child.kill(KILL), TIMEOUT);
  try {
    const {value, done} = await iterator.next();
    if (done || value.length > LINE_LIMIT) throw new Error(ISSUE.incomplete);
    return JSON.parse(value);
  } finally {
    clearTimeout(watchdog);
  }
}

function acquire(worker, admission) {
  const child = spawn(SSH, [...nightlySshArgs(worker),
    `physical-hold ${admission.date} ${admission.sha} ${worker.name}`], {stdio: LEASE_STDIO});
  return observePhysicalLease(child);
}

export async function observePhysicalLease(child) {
  const exit = new Promise((resolve) => {
    child.once(ERROR, () => resolve(null));
    child.once(CLOSED, resolve);
  });
  const reader = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  child.stdin.on(ERROR, () => child.kill());
  const line = () => timedLine(reader, child);
  const confirmedExit = async () => {
    const stop = setTimeout(() => child.kill(KILL), TIMEOUT);
    try {
      if (await exit !== 0) throw new Error(ISSUE.channel);
    } finally {
      clearTimeout(stop);
    }
  };
  const release = async () => {
    child.stdin.end();
    try {
      if ((await line()).state !== RELEASED) throw new Error(ISSUE.release);
    } finally {
      await confirmedExit();
    }
  };
  try {
    const first = await line();
    if (first.state === BUSY) {
      await confirmedExit();
      throw new Error(WORKER_BUSY);
    }
    if (first.state === FAILED && first.reason === THERMAL) {
      await release();
      throw new Error(THERMAL);
    }
    const check = (v) => {
      if (v.state === FAILED && v.reason === THERMAL) throw new Error(THERMAL);
      if (v.state !== HELD || !BOOT.test(v.bootId) || v.bootId !== first.bootId ||
          !Number.isFinite(v.cpuCelsius) || !Number.isFinite(v.nvmeCelsius)) {
        throw new Error(ISSUE.lease);
      }
    };
    check(first);
    return {bootId: first.bootId, release, sample: async () => {
      child.stdin.write(READ_THERMAL);
      check(await line());
    }};
  } catch (error) {
    child.kill(KILL);
    await exit;
    throw error;
  }
}

// The Docker context packer follows filesystem links. Check the real target
// before its first read, including the Dockerfile used to discover COPY roots.
export function checkPhysicalBuildContext(sourceRoot, dockerfile) {
  const index = spawnGit(INDEX, {cwd: sourceRoot, encoding: TEXT});
  if (index.status !== 0 || fs.realpathSync(sourceRoot) !== sourceRoot) {
    throw new Error(ISSUE.build);
  }
  const tracked = new Set(split(index.stdout, NUL));
  function inspect(file, parents = new Set()) {
    const actual = fs.realpathSync(file);
    const relative = path.relative(sourceRoot, actual);
    if (!relative || startsWith(relative, PARENT + path.sep) || relative === PARENT ||
        path.isAbsolute(relative) || split(relative, path.sep)[0] === GIT_META ||
        parents.has(actual)) {
      throw new Error(ISSUE.unsafe);
    }
    const stat = fs.statSync(actual);
    if (stat.isDirectory()) {
      parents.add(actual);
      for (const child of fs.readdirSync(actual)) inspect(path.join(actual, child), parents);
      parents.delete(actual);
    } else if (!stat.isFile() || !tracked.has(relative)) throw new Error(ISSUE.untracked);
  }
  inspect(path.join(sourceRoot, dockerfile));
  for (const root of dockerfileContextRoots(sourceRoot, dockerfile)) {
    inspect(path.join(sourceRoot, root));
  }
}

// Only installed tooling is executable in this controller workspace. The
// independently staged checkout is passed to the image builder as data.
function prepareWorkspace(work, sourceRoot, config) {
  checkPhysicalBuildContext(sourceRoot, config.dockerfile || DOCKERFILE);
  fs.mkdirSync(work, {mode: PRIVATE_DIR});
  for (const entry of TRUSTED_ENTRIES) {
    fs.symlinkSync(path.join(RUNTIME, entry), path.join(work, entry));
  }
  const compiled = {...config, docker: {...config.docker, buildContext: sourceRoot}};
  privateFile(work, CONFIG, compiled);
}

async function runScenarios(sha, input) {
  if (!SHA.test(sha)) throw new Error(ISSUE.candidate);
  const {nodes, sourceRoot} = JSON.parse(fs.readFileSync(input, TEXT));
  const identity = () => observeCommitIdentity({cwd: sourceRoot, requestedSha: sha});
  if (commitIdentityProblem(identity()) !== null) throw new Error(ISSUE.source);
  for (const scenario of [FORMATION, RECOVERY]) {
    const options = {nodes, scenario, baseConfig: CONFIG, readCommitIdentity: identity,
      extraArgs: [OUTPUT, path.resolve(scenario + REPORT)]};
    if (scenario === FORMATION) {
      options.certify = sha;
      options.evidenceRoot = path.resolve(CERTS);
      await runHarness({...options, dryRun: true});
    }
    await runHarness(options);
  }
  if (commitIdentityProblem(identity()) !== null) throw new Error(ISSUE.changed);
}

async function supervise(work, admission, deadline, leases) {
  if (Date.now() >= deadline) return WINDOW_CLOSED;
  const log = fs.openSync(path.join(work, LOG), FRESH.flag, FRESH.mode);
  const child = spawn(process.execPath, [SELF, admission.sha, path.join(work, NODES_FILE)], {
    cwd: work, stdio: [IGNORE, log, log], detached: true,
    env: ENV,
  });
  fs.closeSync(log);
  const exit = new Promise((resolve) => {
    child.once(ERROR, () => resolve(null));
    child.once(CLOSED, resolve);
  });
  const stop = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, KILL);
      } catch (error) {
        if (error.code !== GONE) throw error;
      }
    }
  };
  const drained = () => {
    try {
      if (child.pid) requireGroupTermination(child.pid, true);
    } catch {
      throw new Error(GROUP_REMAINS);
    }
  };
  const limit = setTimeout(stop, Math.max(0, deadline - Date.now()));
  try {
    while (child.exitCode === null && child.signalCode === null && child.pid) {
      await sampleLeases(leases);
      await Promise.race([exit, delay(INTERVAL)]);
    }
    const status = await exit;
    return readPhysicalResult(work, admission.sha, leases.length, status);
  } finally {
    clearTimeout(limit);
    stop();
    await exit;
    drained();
  }
}

async function closePhysicalLeases(work, hosts, leases, started, uncertain) {
  // Capture the guest inventory while the physical hosts are still held.
  const cleanup = started ? observeGuestCleanup(work, hosts) : EMPTY;
  const closed = await Promise.allSettled(arrayMap(leases, (lease) => lease.release()));
  if (uncertain || arraySome(closed, (entry) => entry.status === REJECTED)) return UNKNOWN;
  return !started && leases.length ? COMPLETE : cleanup;
}

// Only an observed busy or hot host can be passed over for the next one.
// Unexpected loss keeps the caller's pending lease unaccounted for.
async function admitPhysicalHost(worker, admission, hosts, leases) {
  try {
    leases.push(await acquire(worker, admission));
    hosts.push(worker);
    return {state: HELD};
  } catch (error) {
    if (error.message !== THERMAL && error.message !== WORKER_BUSY) throw error;
    return {state: FAILED, error};
  }
}

// Every host of the formation was held, and each on its own boot.
function assertDistinctHosts(hosts, leases, size, refusal) {
  if (hosts.length !== size) throw refusal;
  if (new Set(arrayMap(leases, (lease) => lease.bootId)).size !== hosts.length) {
    throw new Error(ISSUE.shared);
  }
}

// A busy or hot host is an observed refusal, not an unexpected loss.
function passedOverHost(error) {
  return error.message === THERMAL || error.message === WORKER_BUSY;
}

export async function runNightlyPhysical({admission, workers, sourceRoot,
  evidenceDirectory, deadline}) {
  const config = nightlyPhysicalScenarioConfig();
  if (workers.length < config.size) return {verdict: INSUFFICIENT, cleanup: EMPTY};
  if (Date.now() >= deadline) return {verdict: WINDOW_CLOSED, cleanup: EMPTY};
  const roster = [...workers].sort((a, b) => a.name.localeCompare(b.name));
  const hosts = [];
  const work = path.join(evidenceDirectory, DIRECTORY);
  prepareWorkspace(work, sourceRoot, config);
  const leases = [];
  let started = false;
  let pendingLease = false;
  let helpersUnaccounted = false;
  let verdict = UNAVAILABLE;
  let cleanup;
  try {
    let refusal = null;
    for (const worker of roster) {
      if (Date.now() >= deadline) throw new Error(ISSUE.window);
      pendingLease = true;
      const observed = await admitPhysicalHost(worker, admission, hosts, leases);
      if (observed.state === FAILED) refusal = observed.error;
      pendingLease = false;
      if (hosts.length === config.size) break;
    }
    assertDistinctHosts(hosts, leases, config.size, refusal);
    if (!await awaitGuestEngines(work, hosts, leases, deadline)) throw new Error(ISSUE.dirty);
    privateFile(work, NODES_FILE, {sourceRoot, nodes: arrayMap(hosts, (host) => ({
      name: host.name, ip: host.guestAddress, ssh: GUEST + host.guestAddress, os: LINUX,
    })), physicalBootIds: arrayMap(leases, (lease) => lease.bootId)});
    started = true;
    verdict = await supervise(work, admission, deadline, leases);
  } catch (error) {
    privateFile(work, FAILURE_FILE, {message: String(error.message)});
    helpersUnaccounted = error.message === GROUP_REMAINS;
    if (passedOverHost(error)) {
      pendingLease = false;
      verdict = {outcome: ERROR, reason: error.message};
    } else {
      verdict = started ? INTERRUPTED : UNAVAILABLE;
    }
  } finally {
    cleanup = await closePhysicalLeases(work, hosts, leases, started,
      helpersUnaccounted || pendingLease);
  }
  return {verdict, cleanup};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runScenarios(process.argv[2], process.argv[INPUT_ARG]);
}
