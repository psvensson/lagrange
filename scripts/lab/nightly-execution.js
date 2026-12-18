import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {assertNightlyDirectory, fetchNightlySource, readNightlyAdmission, readNightlyFile,
  NIGHTLY_ADMISSIONS_DIRECTORY, stockholmDate}
  from '../nightly-lab-admission.js';
import {
  CORPUS_PROOF_UNAVAILABLE, MALFORMED_NIGHTLY_PHASE,
  NIGHTLY_OBSERVATIONS_DIRECTORY, NIGHTLY_UNSTAFFED_REASON, closeNightlyObservation,
  consistentPhaseCleanup, readNightlyObservation, readProtectedPhase, validPhase,
} from '../nightly-lab-observation.js';
import {CONVERGENCE_PROBES_SHARD_PATH} from '../checks/test-primary-classification-constants.js';
import {
  CONVERGENCE_PROBE_DISPOSITION, NIGHTLY_CONVERGENCE_PROBES_FILE,
  NIGHTLY_CONVERGENCE_PROBES_SCHEMA, NIGHTLY_MAX_EXCERPT_CHARS,
} from '../solve/nightly-coverage-constants.js';
import {scrubDiagnosticExcerpt} from '../test-retry-policy.js';
import {buildExecutionReport, describeCheckout} from '../test-execution-report.js';
import {CORPUS_FULL_PROOF, OUTCOME, RESOLUTION, resolveProof, validatedExecution}
  from '../proof-authority.js';
import {failedAssertionFile} from '../checks/local-corpus-observation.js';
import {validNightlyCheckProgress} from '../checks/nightly-static-models.js';
import {spawnGit} from '../checks/git-invocation.js';
import {stageNightlySource} from './nightly-source.js';
import {wholeCorpusFiles} from '../plan-test-lane.js';
import {planClassifiedTestFiles, estimateFileCosts} from '../run-classified-test-files.js';
import {placeTestFiles} from './probe.js';
import {NIGHTLY_SOURCE_MIRROR, nightlyDeadline, nightlySshArgs, readNightlyWorkers} from './nightly-worker-config.js';

const PROOF_REMOTE = 'https://github.com/psvensson/lagrange.git';
const PROOF_TIMEOUT_MS = 30000;
const PROOF_ENV = {PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0'};
const PHYSICAL_LEAD_MS = 3 * 60 * 60 * 1000;
const SSH_BIN = '/usr/bin/ssh';
const PHASES = ['corpus', 'static', 'models', 'physical'];
const SSH_ENV = {HOME: '/nonexistent', PATH: '/usr/bin:/bin'};
const PRIVATE = 0o750;
const SEALED = 0o440;
const TEXT = 'utf8';
const OUTPUT_LIMIT = 16 * 1024 * 1024;
const NOT_FOUND = 'ENOENT';
const EXISTS = 'EEXIST';
const WORKER_SCHEMA = 'nightly-lab-worker/1';
const NO_WORK = {outcome: 'complete', reason: 'nothing-admitted'};
const ACCOUNTED = {outcome: 'complete', reason: 'resources-released'};
const INTERRUPTED = {outcome: 'error', reason: 'execution-interrupted'};
const CLEANUP_UNKNOWN = {outcome: 'error', reason: 'cleanup-unconfirmed'};
const INVALID = {outcome: 'error', reason: 'invalid-evidence'};
const UNREADABLE = {outcome: 'error', reason: 'evidence-unreadable'};
const UNREACHABLE = {outcome: 'error', reason: 'worker-unavailable'};
const NON_ADMISSION = {outcome: 'outstanding', reason: 'not-admitted'};

const OUTSTANDING = 'outstanding';
const WINDOW_CLOSED = 'window-closed';
const EMPTY_FLEET = NIGHTLY_UNSTAFFED_REASON;
// A phase whose role has no commissioned worker is unstaffed, not refused.
const UNSTAFFED = {outcome: OUTSTANDING, reason: EMPTY_FLEET};
const CORPUS = 'corpus';
const INSPECT = 'inspect';
const EXECUTE = 'execute';
const SERIAL_CAPACITY = {speed: 1, cores: 1, controller: false};
const PHYSICAL = 'physical';
const ERROR = 'error';
const PROVEN = {outcome: 'complete', reason: 'validated-corpus-proof'};
const EXECUTED = {outcome: 'complete', reason: 'validated-corpus-execution'};
const ASSERTION_FAILURE = {outcome: 'failure', reason: 'observed-test-failure'};
const WORKER_FILES = {intent: '-intent.json', stdout: '.stdout', stderr: '.stderr'};
const RUNS = 'runs';
const PHASE_FILE = '-phase.json';
const CORPUS_FILE = 'corpus-report.json';
const SOURCE = 'source';
const JSON_SUFFIX = '.json';
const CLEANUP_PHASE = 'cleanup';
const SOURCE_UNAVAILABLE = {outcome: 'error', reason: 'source-unavailable'};
const MISSING_OBJECT = 'source-object-unavailable';
const CORPUS_PRODUCER = 'local-corpus';
const CORPUS_LABEL = '-corpus';
const SEPARATOR = '-';
const NEWLINE = '\n';
const CREATE = 'wx';
const PROCESS = {cwd: '/', pipe: 'pipe', kill: 'SIGKILL', closed: 'close'};
const SOURCE_MISMATCH = 'nightly-candidate-checkout-mismatch';
const ADMISSION_UID = ['/usr/bin/id', ['-u', 'lagrange-admission']];
const OWNER_UNAVAILABLE = 'nightly-admission-owner-unavailable';
const CLI_ARGC = 3;
const INTERRUPTED_CALL = '--interrupted';
const OBSERVATION_FAILURE = 'Nightly observation unavailable; existing evidence retained.\n';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PROBE_RECORD_LIMIT = 256 * 1024;
const PROBE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const PROBE_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const PROBE_COMMENT_PREFIX = '#';
const PROBE_DISPOSITION_SET = new Set(Object.values(CONVERGENCE_PROBE_DISPOSITION));
const INVALID_PROBES_CODE = 'invalid-nightly-convergence-probes';
const INVALID_PROBES_MESSAGE = 'invalid nightly convergence probes record';
const MAX_PROBE_FAILURE_REASONS = 10;
const NO_PROBE_FAILURE = null;

function readShardProbes(repoRoot = REPO_ROOT) {
  const shardPath = path.join(repoRoot, CONVERGENCE_PROBES_SHARD_PATH);
  const lines = fs.readFileSync(shardPath, TEXT).split(NEWLINE);
  const probes = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(PROBE_COMMENT_PREFIX)) continue;
    probes.push(trimmed);
  }
  if (!probes.length) {
    throw Object.assign(new Error(INVALID_PROBES_MESSAGE), {code: INVALID_PROBES_CODE});
  }
  return probes;
}

function scrubProbeFailure(failure) {
  if (failure === null || failure === undefined) return NO_PROBE_FAILURE;
  if (typeof failure !== 'object' || Array.isArray(failure)) {
    throw Object.assign(new Error(INVALID_PROBES_MESSAGE), {code: INVALID_PROBES_CODE});
  }
  const attempt = Number.isSafeInteger(failure.attempt) && failure.attempt >= 1 ?
    failure.attempt : 1;
  const failureClass = typeof failure.failureClass === 'string' && failure.failureClass.length > 0 ?
    scrubDiagnosticExcerpt(failure.failureClass, NIGHTLY_MAX_EXCERPT_CHARS) : null;
  const firstFailureLine = typeof failure.firstFailureLine === 'string' &&
      failure.firstFailureLine.length > 0 ?
    scrubDiagnosticExcerpt(failure.firstFailureLine, NIGHTLY_MAX_EXCERPT_CHARS) : null;
  const rawReasons = Array.isArray(failure.reasons) ?
    failure.reasons.slice(0, MAX_PROBE_FAILURE_REASONS) : [];
  const reasons = rawReasons.map((entry) =>
    scrubDiagnosticExcerpt(String(entry), NIGHTLY_MAX_EXCERPT_CHARS) ?? '');
  return {attempt, failureClass, firstFailureLine, reasons};
}

function invalidProbesError() {
  return Object.assign(new Error(INVALID_PROBES_MESSAGE), {code: INVALID_PROBES_CODE});
}

function isValidProbeCalendarDate(value) {
  if (typeof value !== 'string' || !PROBE_DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split(SEPARATOR).map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day;
}

function assertValidProbeIdentity(date, sha) {
  if (!isValidProbeCalendarDate(date) || typeof sha !== 'string' || !PROBE_SHA_PATTERN.test(sha)) {
    throw invalidProbesError();
  }
}

function optionalNonNegativeInt(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw invalidProbesError();
  return value;
}

function normalizeProbeEntry(entry, allowedProbes, seen) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalidProbesError();
  if (typeof entry.path !== 'string' || !allowedProbes.has(entry.path) || seen.has(entry.path)) {
    throw invalidProbesError();
  }
  if (typeof entry.disposition !== 'string' || !PROBE_DISPOSITION_SET.has(entry.disposition) ||
      typeof entry.reason !== 'string' || !entry.reason.length) {
    throw invalidProbesError();
  }
  const scrubbedReason = scrubDiagnosticExcerpt(entry.reason, NIGHTLY_MAX_EXCERPT_CHARS);
  if (!scrubbedReason) throw invalidProbesError();
  const elapsedMs = optionalNonNegativeInt(entry.elapsedMs);
  const attempts = optionalNonNegativeInt(entry.attempts);
  seen.add(entry.path);
  return {
    path: entry.path,
    disposition: entry.disposition,
    reason: scrubbedReason,
    elapsedMs,
    attempts,
    firstFailure: scrubProbeFailure(entry.firstFailure),
  };
}

function validIsoInstant(value) {
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) && instant.toISOString() === value;
}

function validateProbeDocument(record, {date, sha, repoRoot = REPO_ROOT}) {
  assertValidProbeIdentity(date, sha);
  const validHeader = Boolean(record) && typeof record === 'object' && !Array.isArray(record) &&
    record.schema === NIGHTLY_CONVERGENCE_PROBES_SCHEMA &&
    record.date === date && record.sha === sha && Array.isArray(record.probes);
  if (!validHeader || !validIsoInstant(record.observedAt)) throw invalidProbesError();
  const allowedProbes = new Set(readShardProbes(repoRoot));
  const seen = new Set();
  const probes = record.probes.map((entry) => normalizeProbeEntry(entry, allowedProbes, seen));
  return {
    schema: NIGHTLY_CONVERGENCE_PROBES_SCHEMA,
    date,
    sha,
    observedAt: record.observedAt,
    probes,
  };
}

export function recordNightlyConvergenceProbes({
  directory = NIGHTLY_OBSERVATIONS_DIRECTORY,
  date,
  sha,
  probes,
  observedAt,
  ownerUid = process.getuid(),
  repoRoot = REPO_ROOT,
}) {
  assertValidProbeIdentity(date, sha);
  const normalized = validateProbeDocument(
    {schema: NIGHTLY_CONVERGENCE_PROBES_SCHEMA, date, sha, observedAt, probes},
    {date, sha, repoRoot},
  );
  const runDir = path.join(directory, RUNS, date);
  fs.mkdirSync(runDir, {recursive: true, mode: PRIVATE});
  assertNightlyDirectory(runDir, ownerUid);
  protectedWrite(runDir, NIGHTLY_CONVERGENCE_PROBES_FILE, normalized);
  return normalized;
}

export function readNightlyConvergenceProbes({
  directory = NIGHTLY_OBSERVATIONS_DIRECTORY,
  date,
  sha,
  ownerUid,
  repoRoot = REPO_ROOT,
}) {
  assertValidProbeIdentity(date, sha);
  const runDir = path.join(directory, RUNS, date);
  const raw = readNightlyFile(runDir, NIGHTLY_CONVERGENCE_PROBES_FILE, ownerUid,
    PROBE_RECORD_LIMIT);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) throw invalidProbesError();
    throw error;
  }
  return validateProbeDocument(parsed, {date, sha, repoRoot});
}

function initialPhases(reason) {
  return {...Object.fromEntries(PHASES.map((phase) => [phase, {outcome: OUTSTANDING, reason}])),
    cleanup: NO_WORK};
}

function protectedWrite(directory, file, value) {
  fs.writeFileSync(path.join(directory, file), JSON.stringify(value) + NEWLINE,
    {flag: CREATE, mode: SEALED});
}

const RESPONSE_FIELD = {verdict: 'verdict', runs: 'runs', eligible: 'eligible'};
const PROGRESS = 'progress';
const DECISIVE = new Set(['complete', 'failure']);
const RESPONSE_KEYS = new Set(['schema', 'request', 'observedAt', 'cleanup',
  ...Object.values(RESPONSE_FIELD), PROGRESS]);

// An inspection answers either eligibility or a refusal, and never carries a run or progress.
function validInspectPayload(result, {verdict, runs, eligible, progress}) {
  return !progress && !runs && (eligible ? result.eligible === true && !verdict :
    result.verdict?.outcome === ERROR);
}

// A static or models execution is one verdict, either decisive with its progress or not.
function validCheckPayload(result, request, {verdict, runs, progress}) {
  return verdict && !runs && (progress ? validNightlyCheckProgress(result.progress, request,
    result.verdict) : !DECISIVE.has(result.verdict.outcome));
}

// A corpus shard answers either an error verdict or its runs.
function validCorpusPayload(result, {verdict, runs, progress}) {
  return !progress && (!verdict || result.verdict.outcome === ERROR) &&
    (runs ? Array.isArray(result.runs) : verdict);
}

function validWorkerPayload(result, request) {
  if (!Object.keys(result).every((key) => RESPONSE_KEYS.has(key))) return false;
  const present = {verdict: Object.hasOwn(result, RESPONSE_FIELD.verdict),
    runs: Object.hasOwn(result, RESPONSE_FIELD.runs),
    eligible: Object.hasOwn(result, RESPONSE_FIELD.eligible),
    progress: Object.hasOwn(result, PROGRESS)};
  if (present.verdict && !validPhase(request.phase, result.verdict)) return false;
  if (request.phase === CORPUS && present.verdict &&
      result.verdict.reason === CORPUS_PROOF_UNAVAILABLE.reason) return false;
  if (request.operation === INSPECT) return validInspectPayload(result, present);
  if (present.eligible) return false;
  if (request.phase !== CORPUS) return validCheckPayload(result, request, present);
  return validCorpusPayload(result, present);
}

export function workerResult(text, status, request, admittedAt, deadline) {
  if (status !== 0) return {verdict: UNREACHABLE, cleanup: CLEANUP_UNKNOWN};
  try {
    const result = JSON.parse(text);
    const time = Date.parse(result.observedAt);
    const validTime = Number.isFinite(time) && new Date(time).toISOString() === result.observedAt &&
      time >= Date.parse(admittedAt) && time < deadline;
    if (result.schema === WORKER_SCHEMA && validTime &&
        isDeepStrictEqual(request, result.request) && validPhase(CLEANUP_PHASE, result.cleanup) &&
        consistentPhaseCleanup(request.phase, result) && validWorkerPayload(result, request)) {
      return result;
    }
  } catch {
    // Preserve the actual remote bytes; a missing terminal record has no proof ceiling.
  }
  return {verdict: INVALID, cleanup: CLEANUP_UNKNOWN};
}

async function remoteJob({worker, admission, phase, operation = EXECUTE, files = [],
  deadline, directory}) {
  if (Date.now() >= deadline) return {verdict: INTERRUPTED, cleanup: NO_WORK};
  const request = {date: admission.date, sha: admission.sha, files, phase, operation,
    worker: worker.name};
  const prefix = [worker.name, phase, operation].join(SEPARATOR);
  protectedWrite(directory, prefix + WORKER_FILES.intent, request);
  const stdout = fs.openSync(path.join(directory, prefix + WORKER_FILES.stdout), CREATE, SEALED);
  let stderr;
  try {
    stderr = fs.openSync(path.join(directory, prefix + WORKER_FILES.stderr), CREATE, SEALED);
    const child = spawn(SSH_BIN, nightlySshArgs(worker), {env: SSH_ENV, cwd: PROCESS.cwd,
      stdio: [PROCESS.pipe, stdout, stderr], timeout: Math.max(1, deadline - Date.now()),
      killSignal: PROCESS.kill});
    const ended = new Promise((resolve) => {
      child.once(ERROR, () => resolve(null));
      child.once(PROCESS.closed, (status) => resolve(status));
    });
    child.stdin.on(ERROR, () => {}); // The process result retains a rejected peer.
    child.stdin.end(JSON.stringify(request) + NEWLINE);
    const status = await ended;
    const captured = path.join(directory, prefix + WORKER_FILES.stdout);
    const bytes = fs.statSync(captured).size;
    return workerResult(bytes <= OUTPUT_LIMIT ? fs.readFileSync(captured, TEXT) : '', status,
      request, admission.admittedAt, deadline);
  } finally {
    fs.closeSync(stdout);
    if (stderr !== undefined) fs.closeSync(stderr);
  }
}

function cleanupVerdict(cleanups) {
  if (cleanups.some((c) => !isDeepStrictEqual(c, NO_WORK) && !isDeepStrictEqual(c, ACCOUNTED))) {
    return CLEANUP_UNKNOWN;
  }
  return cleanups.some((c) => isDeepStrictEqual(c, ACCOUNTED)) ? ACCOUNTED : NO_WORK;
}

async function admittedWorkers(context, workers, phase) {
  const inspected = await Promise.all(workers.map((worker) =>
    remoteJob({...context, worker, phase, operation: INSPECT})));
  const eligible = workers.filter((worker, index) => inspected[index].eligible === true);
  const cleanup = cleanupVerdict(inspected.map((value) => value.cleanup));
  const declined = inspected.find((value) => value.verdict);
  return {eligible, cleanup, verdict: declined?.verdict ?? NON_ADMISSION};
}

function sourceCheckout(context) {
  const {sourceRoot, admission} = context;
  assertNightlyDirectory(sourceRoot, process.getuid());
  const checkout = describeCheckout(sourceRoot);
  if (!checkout.clean || checkout.head !== admission.sha || checkout.root !== sourceRoot) {
    throw new Error(SOURCE_MISMATCH);
  }
  return checkout;
}

// A run counts only for the exact checkout and for a file its shard still owns (once).
function assertShardRun(run, checkout, plannedFiles) {
  const file = run?.planned?.[0];
  if (run?.checkout?.head !== checkout.head || run.checkout.tree !== checkout.tree ||
      !run.checkout.clean || !isDeepStrictEqual(run.planned, [file]) ||
      !plannedFiles.delete(file)) throw new Error(SOURCE_MISMATCH);
}

function shardCommand(machine, files, received, checkout, runs) {
  const plannedFiles = new Set(files);
  for (const run of received) {
    assertShardRun(run, checkout, plannedFiles);
    runs.push(run);
  }
  const passed = !plannedFiles.size && received.every((run) => run.exitStatus === 0);
  return {label: machine.name + CORPUS_LABEL, exitStatus: passed ? 0 : 1};
}

function corpusReport(context, checkout, planned, shards, observations) {
  const runs = [];
  const commands = [];
  for (const [index, shard] of shards.entries()) {
    const {machine, files} = shard;
    const received = observations[index].runs;
    if (!Array.isArray(received)) continue;
    commands.push(shardCommand(machine, files, received, checkout, runs));
  }
  return buildExecutionReport({candidate: {sha: checkout.head, tree: checkout.tree, clean: true},
    producer: {kind: CORPUS_PRODUCER, id: context.admission.date}, commands, planned, runs});
}

// The proof authority's typed answer decides whether the corpus must run.
// In particular, an unavailable receipt store is not a worker transport error.
export function resolveNightlyCorpusProof(proof, {cwd, git} = {}) {
  const resolved = resolveProof({...proof, cwd, git});
  if (resolved.outcome === OUTCOME.UNPROVEN) return null;
  if (resolved.outcome === OUTCOME.PROVEN &&
      resolved.resolution === RESOLUTION.EXACT_SHA) return PROVEN;
  if (resolved.outcome === OUTCOME.UNAVAILABLE) return CORPUS_PROOF_UNAVAILABLE;
  return INVALID;
}

async function runCorpus(context, workers) {
  const {admission, sourceRoot, directory} = context;
  const checkout = sourceCheckout(context);
  const proof = {proofId: CORPUS_FULL_PROOF, sha: admission.sha, remote: PROOF_REMOTE};
  const prior = resolveNightlyCorpusProof(proof, {cwd: sourceRoot,
    git: (args, {cwd, input}) => spawnGit(args, {cwd, input, env: PROOF_ENV,
      encoding: TEXT,
      timeout: Math.max(1, Math.min(PROOF_TIMEOUT_MS, context.deadline - Date.now()))})});
  if (prior !== null) {
    return {verdict: prior, cleanup: NO_WORK};
  }
  if (!workers.length) return {verdict: UNSTAFFED, cleanup: NO_WORK};
  const admissionResult = await admittedWorkers(context, workers, CORPUS);
  if (!admissionResult.eligible.length) return admissionResult;
  const planned = wholeCorpusFiles(sourceRoot);
  // A supervised shard executes one file at a time; the lane's regular
  // parallelism therefore cannot discount that file's placement cost.
  const costs = estimateFileCosts(planClassifiedTestFiles(sourceRoot, planned, []), [])
    .map((cost) => ({...cost, jobs: 1}));
  const machines = admissionResult.eligible.map((worker) => ({...worker, ...SERIAL_CAPACITY}));
  const shards = placeTestFiles(costs, machines);
  const observations = await Promise.all(shards.map(({machine, files}) =>
    remoteJob({...context, worker: machine, phase: CORPUS, files})));
  const cleanup = cleanupVerdict([admissionResult.cleanup, ...observations.map((v) => v.cleanup)]);
  const report = corpusReport(context, checkout, planned, shards, observations);
  protectedWrite(directory, CORPUS_FILE, report);
  if (failedAssertionFile(report.runs, admission.sha)) {
    return {verdict: ASSERTION_FAILURE, cleanup};
  }
  const rejected = observations.find((value) => value.verdict);
  if (rejected) {
    const verdict = rejected.verdict.outcome === ERROR ? rejected.verdict : INVALID;
    return {verdict, cleanup};
  }
  try {
    validatedExecution({...proof, cwd: sourceRoot, report});
    return {verdict: EXECUTED, cleanup};
  } catch {
    return {verdict: INVALID, cleanup};
  }
}

export async function runPhase(context, phase, workers) {
  const currentTimeMs = context.now ? context.now().getTime() : Date.now();
  if (currentTimeMs >= context.deadline) {
    return {verdict: {outcome: OUTSTANDING, reason: WINDOW_CLOSED}, cleanup: NO_WORK};
  }
  const eligible = workers.filter((worker) => worker.roles.includes(phase));
  if (phase === CORPUS) return runCorpus(context, eligible);
  if (phase === PHYSICAL) {
    const {runNightlyPhysical} = await import('../checks/nightly-physical.js');
    if (eligible.length) {
      await delay(Math.max(0, context.deadline - PHYSICAL_LEAD_MS - currentTimeMs));
    }
    return runNightlyPhysical({...context, workers: eligible,
      evidenceDirectory: context.directory});
  }
  if (!eligible.length) return {verdict: UNSTAFFED, cleanup: NO_WORK};
  const inspected = await admittedWorkers(context, eligible, phase);
  if (!inspected.eligible.length) return inspected;
  const result = await remoteJob({...context, phase, worker: inspected.eligible[0]});
  return {verdict: result.verdict, progress: result.progress,
    cleanup: cleanupVerdict([inspected.cleanup, result.cleanup])};
}

// A host authorized for two phases admits them in policy order. Disjoint
// host sets start independently, including while the corpus is in progress.
export async function planNightlyPhases(workers, run) {
  const occupying = new Map();
  const phases = PHASES.map((phase) => {
    const hosts = workers.filter((w) => w.roles.includes(phase));
    const waits = hosts.map((w) => occupying.get(w.name)).filter(Boolean);
    const task = Promise.all(waits).then(() => run(phase));
    for (const host of hosts) occupying.set(host.name, task);
    return task;
  });
  return Promise.all(phases);
}

async function observePhases(context, workers) {
  const observations = await planNightlyPhases(workers, async (phase) => {
    const started = performance.now();
    let observation;
    try {
      observation = await runPhase(context, phase, workers);
    } catch (error) {
      observation = {verdict: INVALID, cleanup: CLEANUP_UNKNOWN};
      protectedWrite(context.directory, phase + JSON_SUFFIX, {reason: String(error.message)});
    }
    const {verdict, cleanup, progress} = observation;
    protectedWrite(context.directory, phase + PHASE_FILE,
      {sha: context.admission.sha, verdict, cleanup, progress,
        elapsedMs: Math.round(performance.now() - started)});
    return retainedPhase(context.directory, phase, context.admission.sha);
  });
  const phases = Object.fromEntries(PHASES.map((phase, i) => [phase, observations[i].verdict]));
  return {...phases, cleanup: cleanupVerdict(observations.map((v) => v.cleanup))};
}

function retainedPhase(run, phase, sha) {
  try {
    return readProtectedPhase(run, phase, process.getuid(), sha);
  } catch (error) {
    // Keep individual malformed or unreadable records from erasing a
    // separate completed result on either normal collection or replay.
    const failures = {[NOT_FOUND]: INTERRUPTED, [MALFORMED_NIGHTLY_PHASE]: INVALID};
    return {verdict: failures[error.code] ?? UNREADABLE, cleanup: CLEANUP_UNKNOWN};
  }
}

function interruptedPhases(run, sha) {
  const phases = Object.fromEntries(PHASES.map((phase) =>
    [phase, retainedPhase(run, phase, sha).verdict]));
  return {...phases, cleanup: CLEANUP_UNKNOWN};
}

async function collectRun({directory, admission, interrupted, now}) {
  const deadline = nightlyDeadline(admission.date);
  const spool = path.join(directory, RUNS);
  const run = path.join(spool, admission.date);
  if (interrupted) return interruptedPhases(run, admission.sha);
  fs.mkdirSync(spool, {recursive: true, mode: PRIVATE});
  assertNightlyDirectory(spool, process.getuid());
  try {
    fs.mkdirSync(run, {mode: PRIVATE});
  } catch (error) {
    if (error.code !== EXISTS) throw error;
    return interruptedPhases(run, admission.sha);
  }
  const current = now();
  if (stockholmDate(current) !== admission.date || current.getTime() >= deadline) {
    return initialPhases(WINDOW_CLOSED);
  }
  const workers = readNightlyWorkers();
  if (!workers.length) return initialPhases(EMPTY_FLEET);
  try {
    fetchNightlySource(admission.sha, {deadline});
  } catch (error) {
    protectedWrite(run, SOURCE + JSON_SUFFIX, {reason: String(error.message)});
    return initialPhases(MISSING_OBJECT);
  }
  if (now().getTime() >= deadline) return initialPhases(WINDOW_CLOSED);
  const provisioned = NIGHTLY_SOURCE_MIRROR;
  const sourceRoot = path.join(run, SOURCE);
  let phases;
  try {
    try {
      assertNightlyDirectory(provisioned, 0);
      stageNightlySource(provisioned, sourceRoot, admission.sha);
    } catch (error) {
      protectedWrite(run, SOURCE + JSON_SUFFIX, {reason: String(error.message)});
      const missing = Object.fromEntries(PHASES.map((phase) => [phase, SOURCE_UNAVAILABLE]));
      return {...missing, cleanup: NO_WORK};
    }
    phases = await observePhases({admission, deadline, sourceRoot, directory: run, now}, workers);
  } finally {
    fs.rmSync(sourceRoot, {recursive: true, force: true});
  }
  return phases;
}

// The installed service encloses this entire operation in one exclusive flock.
// A replay preserves completed phases and reports interrupted admissions.
export async function observeNightlyLab({date, ownerUid, interrupted = false,
  admissionDirectory = NIGHTLY_ADMISSIONS_DIRECTORY,
  directory = NIGHTLY_OBSERVATIONS_DIRECTORY,
  now = () => new Date()}) {
  const admission = readNightlyAdmission(admissionDirectory, date, ownerUid);
  const uid = process.getuid();
  assertNightlyDirectory(directory, uid);
  try {
    return readNightlyObservation({directory, date, sha: admission.sha, ownerUid: uid});
  } catch (error) {
    if (error.code !== NOT_FOUND) throw error;
  }
  const phases = await collectRun({directory, admission, interrupted, now});
  return closeNightlyObservation({admission, directory, ownerUid: uid,
    observedAt: now().toISOString(), phases});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const owner = spawnSync(...ADMISSION_UID, {encoding: TEXT, env: SSH_ENV});
    const interrupted = process.argv[2] === INTERRUPTED_CALL;
    if (owner.status !== 0 || !/^\d+\n$/u.test(owner.stdout) ||
        process.argv.length !== CLI_ARGC + Number(interrupted)) {
      throw new Error(OWNER_UNAVAILABLE);
    }
    await observeNightlyLab({date: process.argv.at(-1), ownerUid: Number(owner.stdout),
      interrupted});
  } catch {
    process.stderr.write(OBSERVATION_FAILURE);
    process.exitCode = 1;
  }
}
