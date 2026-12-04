import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {spawnGit} from './git-invocation.js';
import {THERMAL_REFUSAL_EXIT} from './wait-for-thermal-headroom.js';
import {TAP_ASSERTIONS_FAILED, buildExecutionReport, readExecutionReport,
  readExecutionRuns, writeExecutionReport} from '../test-execution-report.js';

const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringTrim = Function.call.bind(String.prototype.trim);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayEvery = Function.call.bind(Array.prototype.every);
const arraySome = Function.call.bind(Array.prototype.some);

const UTF8 = 'utf8';
const NEWLINE = '\n';
const REV_PARSE_COMMAND = 'rev-parse';
const LOCAL_CORPUS_STATE = Object.freeze({
  RUNNING: 'running', GREEN: 'green', RED: 'red', SUPERSEDED: 'superseded', LOST: 'lost',
  UNRECORDED: 'unrecorded',
});
const LOCAL_CORPUS_SUFFIX = Object.freeze({STATE: '.json', LOG: '.log', FILES: '.files',
  CONE_REPORT: '.cone-report.json', SECTIONS: '.sections.ndjson', REPORT: '.report.json'});
const LOCAL_CORPUS_REPORT = Object.freeze({
  PRODUCER_KIND: 'local-corpus', PRODUCER_ID_PREFIX: 'pid-', LABEL: 'local-corpus',
  TREE_SUFFIX: '^{tree}',
});

const RESERVATION = 'mutation.lock';
const CREATE_ONLY = 'wx';
const PROCESS_SNAPSHOT = '/bin/ps';
const FULL_COMMAND_WIDTH = '-ww';
const GROUP_STATES = Object.freeze(['-A', '-o', 'pgid=,stat=']);
const OWNER_FIELDS = 'uid=,pgid=,command=';
const PID_OPTION = '-p';
const PS_FORMAT = '-o';
const DISAPPEARED = 'ESRCH';
const POLL_MS = 25;
const CLEANUP_OBSERVATION_MS = 2000;
const MUTATION_BUSY = 'local-corpus-mutation-reserved';
const GROUP_UNAVAILABLE = 'local-corpus-process-observation-unavailable';
const GROUP_BUSY = 'local-corpus-process-group-still-active';
const EXISTS = 'EEXIST';
const RESERVATION_WAIT_MS = 65000;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

const INVALID_CORPUS_RECORD = 'invalid local corpus state record';
const INVALID_CORPUS_DIRECTORY = 'invalid local corpus state directory';
const RETAINED_ATTEMPTS = 'retained-attempts';
const STATE_ERROR = Object.freeze({IDENTITY: 'local-corpus-state-identity-mismatch',
  ACTIVE: 'local-corpus-attempt-still-running', TYPE: 'local-corpus-state-not-regular',
  EVIDENCE: 'local-corpus-evidence-not-regular'});
const FAILURE = Object.freeze({
  INTERRUPTED: 'execution-interrupted', UNAVAILABLE: 'execution-unavailable',
  HOT: 'the machine stayed too hot to run it (thermal-headroom-exhausted)',
  FILE: 'test-file-failed', NO_VERDICT: 'execution-failed-without-test-verdict'});

/**
 * The whole-corpus execution report of a local corpus run: the gate's cone
 * report (when the gate proved one) completed by this run's sections. The
 * planned manifest is the cone plus the rest this run was handed; the
 * candidate is the cone's, or this head's tree when the whole corpus ran here.
 * A rest run whose cone report is missing has no candidate: the authority
 * refuses that report as partial, never a whole corpus.
 * @return {{file: string, failedFile: string|null}} the report and observed negative result
 */
function writeLocalCorpusReport({root, base, head, sections, command, coneOwed}) {
  const coneReport = readExecutionReport(`${base}${LOCAL_CORPUS_SUFFIX.CONE_REPORT}`);
  // A malformed cone report contributes nothing; what it fails to carry the
  // authority then finds missing.
  const cone = {commands: listOf(coneReport?.commands), planned: listOf(coneReport?.planned),
    runs: listOf(coneReport?.runs)};
  const runs = [...cone.runs, ...readExecutionRuns(sections)];
  const candidate = coneReport ? coneReport.candidate ?? null :
    (coneOwed ? null : localCorpusCandidate(root, head, runs));
  const file = writeExecutionReport(`${base}${LOCAL_CORPUS_SUFFIX.REPORT}`, buildExecutionReport({
    candidate,
    producer: {kind: LOCAL_CORPUS_REPORT.PRODUCER_KIND,
      id: `${LOCAL_CORPUS_REPORT.PRODUCER_ID_PREFIX}${process.pid}`},
    commands: [...cone.commands, command],
    planned: [...cone.planned, ...localCorpusRest(base)],
    runs,
  }));
  return {file, failedFile: failedAssertionFile(runs, head)};
}

// A failed file process may never have started, or may have timed out.
// Attribute only the canonical runner's decisive, observed TAP assertion.
function failedAssertionFile(runs, head) {
  for (const run of runs) {
    const matches = run?.checkout?.head === head && run.checkout.clean === true;
    if (!matches || run.complete !== true) continue;
    const planned = listOf(run.planned);
    const failed = arrayFind(listOf(run.results), (result) => {
      const decisive = listOf(result?.attempts).at(-1);
      return result?.ok === false && arrayIncludes(planned, result.file) &&
        decisive?.ok === false && decisive.assertions > 0 &&
        arrayIncludes(listOf(decisive.reasons), TAP_ASSERTIONS_FAILED);
    });
    if (failed) return failed.file;
  }
  return null;
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

// The files this run was handed. The gate script reads the same list, so a
// missing one fails the run before any report is written.
function localCorpusRest(base) {
  const restFile = `${base}${LOCAL_CORPUS_SUFFIX.FILES}`;
  if (!fs.existsSync(restFile)) return [];
  const lines = stringSplit(fs.readFileSync(restFile, UTF8), NEWLINE);
  return arrayFilter(lines, (line) => stringTrim(line) !== '');
}

// The whole corpus ran here, in a fresh exact checkout of head: its tree, and
// clean only when every run recorded a clean checkout.
function localCorpusCandidate(root, head, runs) {
  const tree = spawnGit([REV_PARSE_COMMAND, `${head}${LOCAL_CORPUS_REPORT.TREE_SUFFIX}`],
    {cwd: root, encoding: UTF8});
  return {sha: head, tree: stringTrim(String(tree.stdout || '')),
    clean: runs.length > 0 && arrayEvery(runs, (entry) => entry.checkout?.clean === true),
    identity: null};
}

// A short, exclusive transition on the existing coordinator's files. A
// crashed owner leaves its PID and operation for operator reconciliation.
function withCorpusMutation(directory, operation, work, wait = false) {
  fs.mkdirSync(directory, {recursive: true});
  if (!corpusStateDirectoryExists(directory)) {
    throw new Error(`${INVALID_CORPUS_DIRECTORY}: ${directory}`);
  }
  const lock = path.join(directory, RESERVATION);
  const deadline = Date.now() + RESERVATION_WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(lock, JSON.stringify({pid: process.pid, operation}), {flag: CREATE_ONLY});
      break;
    } catch (error) {
      if (error.code !== EXISTS) throw error;
      if (!wait || Date.now() >= deadline) throw new Error(`${MUTATION_BUSY}: ${lock}`);
      Atomics.wait(SLEEP_CELL, 0, 0, POLL_MS);
    }
  }
  try {
    return work();
  } finally {
    fs.unlinkSync(lock);
  }
}

function groupPresent(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code === DISAPPEARED) return false;
    throw error;
  }
}

function observedGroup(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || !groupPresent(pid)) return false;
  const snapshot = spawnSync(PROCESS_SNAPSHOT, GROUP_STATES, {encoding: UTF8});
  if (snapshot.status !== 0) throw new Error(GROUP_UNAVAILABLE);
  let sawMember = false;
  const executing = arraySome(stringSplit(stringTrim(snapshot.stdout), NEWLINE), (line) => {
    const [group, status] = stringSplit(stringTrim(line), /\s+/u);
    if (Number(group) !== pid) return false;
    sawMember = true;
    return !/^Z/u.test(status);
  });
  // Missing process information is not proof that the group is gone.
  return executing || (!sawMember && groupPresent(pid));
}

function ownsCorpusLeader({pid, sha, worker}, argument) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || !worker) return false;
  const args = [FULL_COMMAND_WIDTH, PS_FORMAT, OWNER_FIELDS, PID_OPTION, String(pid)];
  const observed = spawnSync(PROCESS_SNAPSHOT, args, {encoding: UTF8});
  if (observed.status !== 0) return false;
  const observedOwner = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(stringTrim(observed.stdout));
  if (!observedOwner) return false;
  const [, uid, group, command] = observedOwner;
  return Number(uid) === process.getuid() && Number(group) === pid &&
    command === `${worker.executable} ${worker.script} ${argument} ${sha}`;
}

function requireGroupTermination(pid, wait = false) {
  const deadline = Date.now() + CLEANUP_OBSERVATION_MS;
  while (observedGroup(pid)) {
    if (!wait || Date.now() >= deadline) throw new Error(`${GROUP_BUSY}: ${pid}`);
    Atomics.wait(SLEEP_CELL, 0, 0, POLL_MS);
  }
}

// A new repository has no records. Once present, unreadable or damaged
// custody can conceal a live group, so every consumer refuses the census.
function corpusStateDirectoryExists(directory) {
  const stat = fs.lstatSync(directory, {throwIfNoEntry: false});
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error(`${INVALID_CORPUS_DIRECTORY}: ${directory}`);
  return true;
}

function readLocalCorpusRecord(directory, entry) {
  const file = path.join(directory, entry.name);
  const invalid = `${INVALID_CORPUS_RECORD}: ${file}`;
  if (!entry.isFile()) throw new Error(invalid);
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(file, flags);
  let record;
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(invalid);
    record = JSON.parse(fs.readFileSync(fd, UTF8));
  } catch (cause) {
    throw new Error(invalid, {cause});
  } finally {
    fs.closeSync(fd);
  }
  if (record?.sha !== stringSlice(entry.name, 0, -LOCAL_CORPUS_SUFFIX.STATE.length) ||
      !arrayIncludes(Object.values(LOCAL_CORPUS_STATE), record.state)) throw new Error(invalid);
  if (record.cleanupPending !== undefined && typeof record.cleanupPending !== 'boolean') {
    throw new Error(invalid);
  }
  if ((record.state === LOCAL_CORPUS_STATE.RUNNING || record.cleanupPending) &&
      !(Number.isSafeInteger(record.pid) && record.pid > 1)) throw new Error(invalid);
  return record;
}

// Before a retry replaces the live files, preserve its predecessor's actual
// bytes together. The same custody rule applies when an old result is pruned.
// All copies complete first; an error leaves every original in place.
function retainCorpusAttempt(base, proofId) {
  const stat = fs.lstatSync(base + LOCAL_CORPUS_SUFFIX.STATE, {throwIfNoEntry: false});
  if (!stat) return;
  if (!stat.isFile()) throw new Error(STATE_ERROR.TYPE);
  const state = JSON.parse(fs.readFileSync(base + LOCAL_CORPUS_SUFFIX.STATE, UTF8));
  if (state.sha !== path.basename(base)) throw new Error(STATE_ERROR.IDENTITY);
  if (state.state === LOCAL_CORPUS_STATE.RUNNING) throw new Error(STATE_ERROR.ACTIVE);
  if (state.state === LOCAL_CORPUS_STATE.GREEN && state.receipt === proofId) return;
  const root = path.join(path.dirname(base), RETAINED_ATTEMPTS);
  fs.mkdirSync(root, {recursive: true});
  const destination = fs.mkdtempSync(path.join(root, `${state.sha}-`));
  try {
    for (const suffix of Object.values(LOCAL_CORPUS_SUFFIX)) {
      if (suffix === LOCAL_CORPUS_SUFFIX.STATE) continue;
      const target = copyEvidenceFile(base + suffix, destination);
      if (suffix === LOCAL_CORPUS_SUFFIX.LOG) state.log = target;
      if (suffix === LOCAL_CORPUS_SUFFIX.REPORT) state.report = target;
    }
    fs.writeFileSync(path.join(destination, state.sha + LOCAL_CORPUS_SUFFIX.STATE),
      JSON.stringify(state) + NEWLINE);
  } catch (error) {
    fs.rmSync(destination, {recursive: true, force: true});
    throw error;
  }
}

function copyEvidenceFile(source, directory) {
  const entry = fs.lstatSync(source, {throwIfNoEntry: false});
  if (!entry) return null;
  if (!entry.isFile()) throw new Error(STATE_ERROR.EVIDENCE);
  const target = path.join(directory, path.basename(source));
  fs.copyFileSync(source, target, fs.constants.COPYFILE_FICLONE);
  return target;
}

function failedExecutionState(gate, failedFile) {
  let outcome = {state: LOCAL_CORPUS_STATE.LOST, reason: FAILURE.NO_VERDICT};
  if (gate.signal || gate.error) {
    outcome.reason = gate.signal ? FAILURE.INTERRUPTED : FAILURE.UNAVAILABLE;
    outcome.signal = gate.signal ?? null;
    outcome.errorCode = gate.error?.code ?? null;
  } else if (gate.status === THERMAL_REFUSAL_EXIT) {
    outcome.reason = FAILURE.HOT;
  } else if (failedFile) {
    outcome = {state: LOCAL_CORPUS_STATE.RED, reason: FAILURE.FILE, failedFile};
  }
  return outcome;
}

export {LOCAL_CORPUS_REPORT, LOCAL_CORPUS_STATE, LOCAL_CORPUS_SUFFIX, failedAssertionFile,
  failedExecutionState,
  corpusStateDirectoryExists, observedGroup, ownsCorpusLeader, readLocalCorpusRecord,
  requireGroupTermination, retainCorpusAttempt, withCorpusMutation, writeLocalCorpusReport};
