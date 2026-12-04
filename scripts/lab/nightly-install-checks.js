import {createHash} from 'node:crypto';
import {lstatSync, readFileSync, realpathSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';

const GROUP_OR_OTHER_WRITE = 0o022;
const PERMISSIONS = 0o777;
const ROOT_RUNTIME_FILE = 0o644;
const MAX_RECORD_BYTES = 4096;
const UTF8 = 'utf8';
const SHA256 = 'sha256';
const HEX = 'hex';
const LOCAL_SSH_HOST = '@127.0.0.1';
const LAB_WORKER_CONFIG = '/etc/harnessd-nightly/worker.json';
const JSON_FIELD_SEPARATOR = ', ';
const LAB_RUNTIME_FILES = ['controller.py', 'lab3.py', 'cluster_contract.py',
  'cluster_resource.py', 'cluster_worker.py', 'physical_fence.py'];
const LAB_MANIFEST = 'manifest.json';
const LAB_RELEASE_SCHEMA = 'lab3-installed-source/v1';
const LAB_CONTROLLER_SCHEMA = 'lab3-controller/v1';
const WORKER_READY = 'READY';
const ADMISSION_OPEN = 'OPEN';
const EXECUTION_COMPLETE = 'COMPLETE';
const CLAIM_SUFFIX = '.json';
const INTENT_SUFFIX = '.intent.json';
const PLACEMENT_SUFFIX = '.placement.json';
const OBSERVATION_SUFFIX = '.observation.json';
const CHECK = Object.freeze({release: 'release', controller: 'controller', fleet: 'fleet',
  harnessd: 'harnessd', claim: 'claim', evidence: 'evidence'});
const PROBLEM = Object.freeze({
  runtimePath: 'Unexpected Lab runtime directory.',
  writableRuntime: 'Lab runtime directory is writable by a service account.',
  manifest: 'Wrong Lab release manifest.',
  manifestEntry: 'Invalid Lab release manifest entry.',
  manifestDigest: 'Lab manifest digest differs.',
  configPath: 'Unexpected Lab configuration path.',
  managementWorker: 'Lab configuration does not bind the dedicated management worker.',
  fleet: 'Expected exactly one ready, commissioned Lab management worker.',
  harnessd: 'Harnessd must report the approved running SHA and open admission.',
  admission: 'Unexpected admission identity.',
  claim: 'Receiver claim differs from frozen admission.',
  intent: 'Native intent differs from frozen admission.',
  placement: 'Native placement differs from the original intent.',
  execution: 'Original native execution has not completed with its scope closed.',
  command: 'Unknown nightly installation check.',
});

const managementHost = 'nightly-management';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function requireCheck(passed, message) {
  if (!passed) throw new Error(message);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, UTF8));
}

function sha256(bytes) {
  return createHash(SHA256).update(bytes).digest(HEX);
}

function checkRelease(controller, identity) {
  const directory = dirname(controller);
  requireCheck(realpathSync(directory) === directory, PROBLEM.runtimePath);
  for (let parent = directory; ; parent = dirname(parent)) {
    const stat = lstatSync(parent);
    requireCheck(stat.isDirectory() && stat.uid === 0 && (stat.mode & GROUP_OR_OTHER_WRITE) === 0,
      PROBLEM.writableRuntime);
    if (parent === dirname(parent)) break;
  }
  function reviewedFile(name) {
    const file = join(directory, name);
    const stat = lstatSync(file);
    requireCheck(stat.isFile() && stat.uid === 0 && (stat.mode & PERMISSIONS) === ROOT_RUNTIME_FILE,
      `Unexpected Lab runtime file permissions for ${name}.`);
    return readFileSync(file);
  }

  const manifest = JSON.parse(reviewedFile(LAB_MANIFEST));
  requireCheck(manifest.schema === LAB_RELEASE_SCHEMA && manifest.identity === identity,
    PROBLEM.manifest);
  const hashes = manifest.hashes;
  // Match the Lab installer identity: Python json.dumps(sort_keys=True) over ASCII file names and digests.
  const sortedEntries = Object.keys(hashes).sort().map((name) => {
    requireCheck(/^[a-z0-9_]+\.py$/u.test(name) && /^[a-f0-9]{64}$/u.test(hashes[name]),
      PROBLEM.manifestEntry);
    return `${JSON.stringify(name)}: ${JSON.stringify(hashes[name])}`;
  });
  requireCheck(sha256(`{${sortedEntries.join(JSON_FIELD_SEPARATOR)}}`) === identity, PROBLEM.manifestDigest);
  for (const name of LAB_RUNTIME_FILES) {
    requireCheck(sha256(reviewedFile(name)) === hashes[name], `Lab runtime digest differs for ${name}.`);
  }
}

function checkController(file, state, workerUser, workerEntry) {
  requireCheck(realpathSync(file) === file, PROBLEM.configPath);
  const cfg = readJson(file);
  const worker = cfg.workers?.[managementHost];
  requireCheck(cfg.schema === LAB_CONTROLLER_SCHEMA && cfg.state === state &&
    Object.keys(cfg.workers ?? {}).length === 1 && worker?.entry === workerEntry &&
    worker?.ssh === workerUser + LOCAL_SSH_HOST && worker.config === LAB_WORKER_CONFIG,
  PROBLEM.managementWorker);
}

function checkFleet(file) {
  const {generation, hosts} = readJson(file);
  const worker = hosts?.[managementHost];
  requireCheck(Object.keys(hosts ?? {}).length === 1 && worker?.state === WORKER_READY &&
    worker.target === null && uuid.test(generation) && uuid.test(worker.generation),
  PROBLEM.fleet);
}

function checkHarnessd(file, revision) {
  const {admission} = readJson(file);
  requireCheck(admission?.mode === ADMISSION_OPEN && admission.reconciled === true &&
    admission.runningRevision === revision, PROBLEM.harnessd);
}

function protectedRecord(directory, basename, uid) {
  const file = join(directory, basename);
  const stat = lstatSync(file);
  requireCheck(stat.isFile() && stat.uid === uid && (stat.mode & GROUP_OR_OTHER_WRITE) === 0 &&
    stat.size > 0 && stat.size <= MAX_RECORD_BYTES, `Untrusted native dispatch record ${basename}.`);
  return readJson(file);
}

function requireAdmission(date, sha) {
  requireCheck(/^\d{4}-\d{2}-\d{2}$/u.test(date) && /^[a-f0-9]{40}$/u.test(sha),
    PROBLEM.admission);
}

function checkClaim(deliveries, date, sha) {
  requireAdmission(date, sha);
  const delivery = protectedRecord(deliveries, date + CLAIM_SUFFIX, 0);
  requireCheck(isDeepStrictEqual(delivery, {date, sha}), PROBLEM.claim);
}

function checkEvidence(state, date, sha, nativeUid) {
  requireAdmission(date, sha);
  const record = protectedRecord(state, date + INTENT_SUFFIX, nativeUid);
  const {intent} = record;
  requireCheck(record.date === date && record.sha === sha && intent?.host === managementHost &&
    uuid.test(intent.requestId) && uuid.test(intent.generation),
  PROBLEM.intent);
  const placement = protectedRecord(state, date + PLACEMENT_SUFFIX, nativeUid);
  requireCheck(placement.requestId === intent.requestId && placement.host === managementHost &&
    uuid.test(placement.workerGeneration), PROBLEM.placement);
  const result = protectedRecord(state, date + OBSERVATION_SUFFIX, nativeUid);
  const expected = {state: EXECUTION_COMPLETE, exitCode: 0, scopeClosed: true, date, sha,
    host: managementHost, requestId: intent.requestId, controllerGeneration: intent.generation,
    workerGeneration: placement.workerGeneration};
  requireCheck(Object.entries(expected).every(([key, value]) => result[key] === value),
    PROBLEM.execution);
}

const [check, ...args] = process.argv.slice(2);
switch (check) {
case CHECK.release: checkRelease(...args); break;
case CHECK.controller: checkController(...args); break;
case CHECK.fleet: checkFleet(...args); break;
case CHECK.harnessd: checkHarnessd(...args); break;
case CHECK.claim: checkClaim(...args); break;
case CHECK.evidence: checkEvidence(...args.slice(0, -1), Number(args.at(-1))); break;
default: throw new Error(PROBLEM.command);
}
