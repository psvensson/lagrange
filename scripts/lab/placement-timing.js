// Strictly local, bounded, advisory-only same-host timing store and shard
// verdict parser for lab test placement.
//
// Never read or written by selection, admission, requirements, thermal,
// timeouts, deadline sizing, cancellation, acceptance, or preview/dry runs.
// Records only unequivocally complete, settled, clean single-attempt,
// positive-assertion remote shard verdicts after safe run completion, bound to
// exact file identity/content digest, checkout root, host alias, physical
// bootId, runtime, lane, actual observed worker jobs, pacing, freshness TTL,
// and provenance. Same-host hits return unscaled ms directly (never
// double-scaled by host speed); misses and invalid samples return null so
// callers keep existing estimates with zero cross-host transfer.

import {Buffer} from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {LANE_JOBS_CAP_ENV} from '../checks/test-resource-classification-constants.js';
import {
  THERMAL_REFUSAL_LINE,
  THERMAL_SOURCE,
} from '../checks/wait-for-thermal-headroom.js';
import {TEST_FILE_LINE} from '../run-test-files.js';
import {isConfirmedWorkerClosed} from './placement-deadline-policy.js';
import {remoteWorkerJobsCap, workerThermalModeFor} from './process.js';

const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySlice = Function.call.bind(Array.prototype.slice);
const arraySort = Function.call.bind(Array.prototype.sort);
const objectEntries = Object.entries;
const objectFromEntries = Object.fromEntries;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const regExpExec = Function.call.bind(RegExp.prototype.exec);
const regExpTest = Function.call.bind(RegExp.prototype.test);
const stringSplit = Function.call.bind(String.prototype.split);
const stringTrim = Function.call.bind(String.prototype.trim);

const STORE_SCHEMA = 'lagrange-placement-timing/1';
const SAMPLE_PROVENANCE = 'settled-clean-shard';
const STORE_DIR_ROOT = 'test-output';
const STORE_DIR_LEAF = 'placement';
const STORE_FILENAME = 'same-host-timing.json';
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const TTL_DAYS = 14;
const DEFAULT_TTL_MS = TTL_DAYS * HOURS_PER_DAY * MINUTES_PER_HOUR *
  SECONDS_PER_MINUTE * MS_PER_SECOND;
const FUTURE_SKEW_MINUTES = 5;
const MAX_FUTURE_SKEW_MS = FUTURE_SKEW_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND;
const MAX_SAMPLE_MS = MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MS_PER_SECOND;
const MAX_STORED_FILES = 4000;
const MAX_HOSTS_PER_FILE = 16;
const BYTES_PER_KIB = 1024;
const MAX_STORE_MIB = 4;
const MAX_STORE_BYTES = MAX_STORE_MIB * BYTES_PER_KIB * BYTES_PER_KIB;
const FILE_MODE = 0o600;
const UTF8 = 'utf8';
const TMP_INFIX = '.tmp-';
const DASH = '-';
const PATH_SEP = '/';
const VERDICT_OK = 'ok';
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const VERDICT_PART = Object.freeze({VERDICT: 1, FILE: 2, ASSERTIONS: 3, MS: 4});
const VERDICT_DURATION_LINE = /^(ok|not ok) (\S+) \((\d+) assertions, (\d+)ms\)$/u;
const CLASSIFIED_LANE_LINE = /^classified lane (\S+): (\d+) file\(s\), jobs=(\d+)$/u;
const LANE_PART = Object.freeze({LANE: 1, COUNT: 2, JOBS: 3});
const SUMMARY_LINE = /^# test-files total=(\d+) pass=(\d+) fail=(\d+) assertions=(\d+)$/u;
const SUMMARY_PART = Object.freeze({TOTAL: 1, PASS: 2, FAIL: 3, ASSERTIONS: 4});
const TEST_FILES_META_PREFIX = /^# test-files /u;
const CLASSIFIED_LANE_PREFIX = /^classified lane /u;
const PLACEMENT_HEAD_PREFIX = /^placement-head=/u;
const TAP_ASSERTIONS_FAILED_LINE = /^# TAP assertions failed/u;
const LINE_SPLIT = /\r?\n/u;
const PLACEMENT_HEAD_LINE = /^placement-head=([0-9a-f]{40})$/u;
const PASSED_ON_RETRY_LINE = /^# finding passed-on-retry /u;
const NOT_RUN_LINE = /^# .* file\(s\) not run:/u;
const BATCH_SIGNAL_LINE = /^# signal-/u;
const LS_TREE_LINE = /^\d+ blob ([0-9a-f]{40})\t(.+)$/u;
const LS_TREE_PART = Object.freeze({OID: 1, FILE: 2});
const GIT_LS_TREE_ARGS = Object.freeze(['ls-tree', '-r']);
const GIT_PATHSPEC_SEP = '--';
const VALID_THERMAL_SOURCES = new Set([
  THERMAL_SOURCE.MEASURED,
  THERMAL_SOURCE.UNMEASURABLE,
]);
const PACING_STANDARD = 'standard';
const PACING_UNBOUNDED = 'unbounded';
const PACING_DEFAULT_QUOTA = 'default';
const PACING_DEFAULT_AFFINITY = 'any';
const LANE_STATE = Object.freeze({IDLE: 'idle', ACTIVE: 'active'});
const IDLE_LANE = Object.freeze({status: LANE_STATE.IDLE});
const BINDING_STRING_KEYS = Object.freeze([
  'checkoutRoot',
  'contentDigest',
  'bootId',
  'runtime',
  'lane',
  'pacing',
]);
const BINDING_MATCH_KEYS = Object.freeze([...BINDING_STRING_KEYS, 'jobs']);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveNow(now) {
  const value = typeof now === 'function' ? now() : now;
  return Number.isFinite(value) ? value : Date.now();
}

function canonicalCheckoutRoot(root) {
  return isNonEmptyString(root) ? path.resolve(root) : null;
}

function defaultTimingStorePath(root) {
  const checkoutRoot = canonicalCheckoutRoot(root);
  if (!checkoutRoot) return null;
  return path.join(checkoutRoot, STORE_DIR_ROOT, STORE_DIR_LEAF, STORE_FILENAME);
}

function emptyStore() {
  return {schema: STORE_SCHEMA, samples: {}};
}

/**
 * Parse a shard's per-file verdicts from stdout lines (never from exit status
 * alone).
 * @param {string[]} files
 * @param {string} log
 * @return {{green: Set<string>, red: Set<string>, assertions: Map<string, number>,
 *   unreported: string[]}}
 */
export function logVerdicts(files, log) {
  const given = new Set(files);
  const green = new Set();
  const red = new Set();
  const assertions = new Map();
  const lines = stringSplit(String(log || ''), LINE_SPLIT);
  for (const line of lines) {
    const verdict = regExpExec(TEST_FILE_LINE.VERDICT, line);
    const file = verdict?.[VERDICT_PART.FILE];
    if (verdict && given.has(file)) {
      (verdict[VERDICT_PART.VERDICT] === VERDICT_OK ? green : red).add(file);
      assertions.set(file, Number(verdict[VERDICT_PART.ASSERTIONS]));
    }
    const retried = regExpExec(TEST_FILE_LINE.RETRIED_PASS, line);
    if (retried && given.has(retried[1])) green.add(retried[1]);
  }
  for (const line of lines) {
    const retried = regExpExec(TEST_FILE_LINE.RETRIED_PASS, line);
    if (retried) red.delete(retried[1]);
  }
  return {
    green, red, assertions,
    unreported: arrayFilter(files, (file) => !green.has(file) && !red.has(file)),
  };
}

function machineRuntimeOf(machine) {
  const version = machine?.capability?.nodeVersion;
  return isNonEmptyString(version) ? version : null;
}

function machineBootIdOf(machine) {
  const bootId = machine?.capability?.bootId;
  return isNonEmptyString(bootId) ? bootId : null;
}

function machinePacingOf(machine) {
  const thermal = machine?.capability?.thermal;
  if (!VALID_THERMAL_SOURCES.has(thermal)) return null;
  const mode = workerThermalModeFor(machine) || PACING_STANDARD;
  const rawCap = machine?.controller ? null : remoteWorkerJobsCap(machine);
  const cap = rawCap === null ? PACING_UNBOUNDED : String(rawCap);
  const quota = machine?.policy?.cpuQuotaPercent ?? PACING_DEFAULT_QUOTA;
  const affinity = machine?.policy?.cpuAffinity ?? PACING_DEFAULT_AFFINITY;
  return `thermal=${thermal}|mode=${mode}|cap=${cap}|quota=${quota}|aff=${affinity}`;
}

function effectiveJobsOf(machine, cost, jobsOn) {
  const jobs = typeof jobsOn === 'function' ? jobsOn(machine, cost) : cost?.jobs;
  return Number.isInteger(jobs) && jobs >= 1 ? jobs : null;
}

function buildSampleBinding({checkoutRoot, file, contentDigest, machine, cost, jobsOn}) {
  const host = machine?.name;
  const bootId = machineBootIdOf(machine);
  const runtime = machineRuntimeOf(machine);
  const pacing = machinePacingOf(machine);
  const lane = cost?.lane;
  const jobs = effectiveJobsOf(machine, cost, jobsOn);
  const strings = [checkoutRoot, file, contentDigest, host, bootId, runtime, pacing, lane];
  if (jobs === null || !arrayEvery(strings, isNonEmptyString)) return null;
  return {checkoutRoot, file, contentDigest, host, bootId, runtime, lane, jobs, pacing};
}

function isFreshTimestamp(observedAt, now, ttlMs) {
  return Number.isFinite(observedAt) &&
    observedAt >= now - ttlMs &&
    observedAt <= now + MAX_FUTURE_SKEW_MS;
}

function isValidStoredSample(sample, now, ttlMs) {
  if (!isPlainRecord(sample) || sample.provenance !== SAMPLE_PROVENANCE) return false;
  if (!Number.isFinite(sample.ms) || sample.ms <= 0 || sample.ms > MAX_SAMPLE_MS) return false;
  if (!isFreshTimestamp(sample.observedAt, now, ttlMs)) return false;
  if (!Number.isInteger(sample.jobs) || sample.jobs < 1) return false;
  return arrayEvery(BINDING_STRING_KEYS, (key) => isNonEmptyString(sample[key]));
}

function pruneHostMap(byHost, now, ttlMs, maxHostsPerFile) {
  const kept = [];
  for (const [host, sample] of objectEntries(byHost)) {
    if (!isNonEmptyString(host) || !isValidStoredSample(sample, now, ttlMs)) continue;
    kept.push([host, sample]);
  }
  if (kept.length === 0) return null;
  arraySort(kept, (left, right) => right[1].observedAt - left[1].observedAt);
  const bounded = arraySlice(kept, 0, maxHostsPerFile);
  return {hosts: objectFromEntries(bounded), latest: bounded[0][1].observedAt};
}

function pruneStoreSamples(rawSamples, now, ttlMs, {
  maxFiles = MAX_STORED_FILES,
  maxHostsPerFile = MAX_HOSTS_PER_FILE,
} = {}) {
  if (!isPlainRecord(rawSamples)) return {};
  const freshFiles = [];
  for (const [file, byHost] of objectEntries(rawSamples)) {
    if (!isNonEmptyString(file) || !isPlainRecord(byHost)) continue;
    const pruned = pruneHostMap(byHost, now, ttlMs, maxHostsPerFile);
    if (pruned) freshFiles.push([file, pruned.hosts, pruned.latest]);
  }
  arraySort(freshFiles, (left, right) => right[2] - left[2]);
  const bounded = arraySlice(freshFiles, 0, maxFiles);
  return objectFromEntries(arrayMap(bounded, ([file, hosts]) => [file, hosts]));
}

function buildSamplesFromEntries(entries, count) {
  const samples = {};
  for (let index = 0; index < count; index += 1) {
    const {file, host, sample} = entries[index];
    if (!objectHasOwn(samples, file)) samples[file] = {};
    samples[file][host] = sample;
  }
  return samples;
}

function compareEntriesNewestFirst(left, right) {
  const ageDelta = right.sample.observedAt - left.sample.observedAt;
  if (ageDelta !== 0) return ageDelta;
  if (left.file !== right.file) return left.file < right.file ? -1 : 1;
  return left.host < right.host ? -1 : (left.host > right.host ? 1 : 0);
}

function serializeBoundedStore(samples, maxBytes = MAX_STORE_BYTES) {
  const fullPayload = JSON.stringify({schema: STORE_SCHEMA, samples});
  if (Buffer.byteLength(fullPayload, UTF8) <= maxBytes) return fullPayload;
  const entries = [];
  for (const [file, byHost] of objectEntries(samples)) {
    for (const [host, sample] of objectEntries(byHost)) {
      entries.push({file, host, sample});
    }
  }
  arraySort(entries, compareEntriesNewestFirst);
  let low = 0;
  let high = entries.length;
  let bestPayload = JSON.stringify(emptyStore());
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = JSON.stringify({
      schema: STORE_SCHEMA,
      samples: buildSamplesFromEntries(entries, mid),
    });
    if (Buffer.byteLength(candidate, UTF8) <= maxBytes) {
      bestPayload = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return bestPayload;
}

/**
 * Load and validate the strictly local advisory timing store, returning an
 * empty store on missing, oversized, malformed, wrong-schema, or stale inputs.
 * @param {string|null} storePath
 * @param {{now?: number|Function, ttlMs?: number, maxBytes?: number}} [options]
 * @return {{schema: string, samples: Object}}
 */
export function loadTimingStore(storePath, {
  now = Date.now,
  ttlMs = DEFAULT_TTL_MS,
  maxBytes = MAX_STORE_BYTES,
} = {}) {
  if (!isNonEmptyString(storePath)) return emptyStore();
  try {
    const stat = fs.statSync(storePath);
    if (!stat.isFile() || stat.size > maxBytes) return emptyStore();
    const parsed = JSON.parse(fs.readFileSync(storePath, UTF8));
    if (parsed?.schema !== STORE_SCHEMA || !isPlainRecord(parsed.samples)) return emptyStore();
    return {
      schema: STORE_SCHEMA,
      samples: pruneStoreSamples(parsed.samples, resolveNow(now), ttlMs),
    };
  } catch {
    return emptyStore();
  }
}

function writeTimingStoreAtomic(storePath, payload) {
  fs.mkdirSync(path.dirname(storePath), {recursive: true});
  const tmp = `${storePath}${TMP_INFIX}${process.pid}${DASH}${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(tmp, payload, {encoding: UTF8, mode: FILE_MODE});
    fs.renameSync(tmp, storePath);
  } finally {
    fs.rmSync(tmp, {force: true});
  }
}

/**
 * Read exact committed blob digests for selected files at `sha` via a single
 * read-only `git ls-tree` call. Fails closed (empty Map) if `sha` or Git tree
 * metadata is unavailable so dirty working-tree files are never misbound.
 * @param {string|null} root
 * @param {string[]} files
 * @param {string|null} sha
 * @return {Map<string, string>}
 */
export function readCommitContentDigests(root, files, sha) {
  const digests = new Map();
  const checkoutRoot = canonicalCheckoutRoot(root);
  if (!checkoutRoot || !isNonEmptyString(sha) || !Array.isArray(files) || files.length === 0) {
    return digests;
  }
  const wanted = new Set(files);
  const prefixes = [...new Set(arrayMap(files, (file) => stringSplit(file, PATH_SEP)[0]))];
  arraySort(prefixes);
  const listed = spawnGit(
    [...GIT_LS_TREE_ARGS, sha, GIT_PATHSPEC_SEP, ...prefixes],
    {cwd: checkoutRoot, encoding: UTF8, env: gitProcessEnvironment()},
  );
  if (listed.status !== 0 || typeof listed.stdout !== 'string') return digests;
  for (const line of stringSplit(listed.stdout, LINE_SPLIT)) {
    const match = regExpExec(LS_TREE_LINE, line);
    if (match && wanted.has(match[LS_TREE_PART.FILE])) {
      digests.set(match[LS_TREE_PART.FILE], match[LS_TREE_PART.OID]);
    }
  }
  return digests;
}

function isDisqualifyingLogLine(line) {
  return regExpTest(THERMAL_REFUSAL_LINE, line) ||
    regExpTest(TEST_FILE_LINE.RETRIED_PASS, line) ||
    regExpTest(PASSED_ON_RETRY_LINE, line) ||
    regExpTest(TAP_ASSERTIONS_FAILED_LINE, line) ||
    regExpTest(NOT_RUN_LINE, line) ||
    regExpTest(BATCH_SIGNAL_LINE, line) ||
    regExpTest(TEST_FILE_LINE.BATCH_SIGNAL, line);
}

function openLaneState(state, match) {
  if (state.plannedCount === null || state.laneBlock.status !== LANE_STATE.IDLE) return false;
  const lane = match[LANE_PART.LANE];
  const expectedCount = Number(match[LANE_PART.COUNT]);
  const jobs = Number(match[LANE_PART.JOBS]);
  if (state.seenLanes.has(lane) || !Number.isInteger(expectedCount) || expectedCount <= 0 ||
      !Number.isInteger(jobs) || jobs < 1) {
    return false;
  }
  state.seenLanes.add(lane);
  state.laneBlock = {
    status: LANE_STATE.ACTIVE, lane, expectedCount, jobs, seenFiles: 0, assertionsSum: 0,
  };
  return true;
}

function recordLaneVerdict(state, match, {expectedFiles, costsByFile, machine, jobsOn}) {
  if (state.laneBlock.status !== LANE_STATE.ACTIVE) return false;
  const file = match[VERDICT_PART.FILE];
  const assertions = Number(match[VERDICT_PART.ASSERTIONS]);
  const ms = Number(match[VERDICT_PART.MS]);
  const cost = costsByFile.get(file);
  const predictedJobs = cost ? effectiveJobsOf(machine, cost, jobsOn) : null;
  const valid = match[VERDICT_PART.VERDICT] === VERDICT_OK && expectedFiles.has(file) &&
    !state.greens.has(file) && Number.isInteger(assertions) && assertions > 0 &&
    Number.isInteger(ms) && ms > 0 && ms <= MAX_SAMPLE_MS &&
    cost?.lane === state.laneBlock.lane && predictedJobs === state.laneBlock.jobs;
  if (!valid) return false;
  state.laneBlock.seenFiles += 1;
  state.laneBlock.assertionsSum += assertions;
  state.greens.set(file, ms);
  return true;
}

function closeLaneSummary(state, match) {
  if (state.laneBlock.status !== LANE_STATE.ACTIVE) return false;
  const total = Number(match[SUMMARY_PART.TOTAL]);
  const pass = Number(match[SUMMARY_PART.PASS]);
  const fail = Number(match[SUMMARY_PART.FAIL]);
  const assertions = Number(match[SUMMARY_PART.ASSERTIONS]);
  const valid = fail === 0 && total === state.laneBlock.expectedCount &&
    pass === total && total === state.laneBlock.seenFiles &&
    assertions === state.laneBlock.assertionsSum && assertions > 0;
  if (!valid) return false;
  state.completedLaneFiles += total;
  state.laneBlock = IDLE_LANE;
  return true;
}

function consumeShardLogLine(state, line, context) {
  if (isDisqualifyingLogLine(line)) return false;
  const head = regExpExec(PLACEMENT_HEAD_LINE, line);
  if (head) {
    if (state.observedHead !== null || head[1] !== context.sha) return false;
    state.observedHead = head[1];
    return true;
  }
  const planned = regExpExec(TEST_FILE_LINE.PLANNED, line);
  if (planned) {
    const count = Number(planned[1]);
    if (state.plannedCount !== null || state.laneBlock.status !== LANE_STATE.IDLE ||
        state.completedLaneFiles !== 0 || count !== context.expectedFiles.size) {
      return false;
    }
    state.plannedCount = count;
    return true;
  }
  const laneMatch = regExpExec(CLASSIFIED_LANE_LINE, line);
  if (laneMatch) return openLaneState(state, laneMatch);
  const summaryMatch = regExpExec(SUMMARY_LINE, line);
  if (summaryMatch) return closeLaneSummary(state, summaryMatch);
  const verdictMatch = regExpExec(VERDICT_DURATION_LINE, line);
  if (verdictMatch) return recordLaneVerdict(state, verdictMatch, context);
  return !regExpTest(TEST_FILE_LINE.VERDICT_HEAD, line) &&
    !regExpTest(TEST_FILES_META_PREFIX, line) &&
    !regExpTest(CLASSIFIED_LANE_PREFIX, line) &&
    !regExpTest(PLACEMENT_HEAD_PREFIX, line);
}

function parseCleanShardLog(log, context) {
  if (!isNonEmptyString(context.sha) || !regExpTest(FULL_SHA_PATTERN, context.sha)) return null;
  const state = {
    observedHead: null,
    plannedCount: null,
    laneBlock: IDLE_LANE,
    completedLaneFiles: 0,
    seenLanes: new Set(),
    greens: new Map(),
  };
  for (const rawLine of stringSplit(log, LINE_SPLIT)) {
    if (!consumeShardLogLine(state, stringTrim(rawLine), context)) return null;
  }
  const complete = state.observedHead === context.sha &&
    state.plannedCount === context.expectedFiles.size &&
    state.laneBlock.status === LANE_STATE.IDLE &&
    state.completedLaneFiles === context.expectedFiles.size &&
    state.greens.size === context.expectedFiles.size;
  return complete ? state.greens : null;
}

function isRemoteShard(shard) {
  return Boolean(shard?.machine) && !shard.machine.controller &&
    isNonEmptyString(shard.machine.name) &&
    Array.isArray(shard.files) && shard.files.length > 0;
}

function isCleanSettledOutcome(outcome) {
  return Boolean(outcome) && outcome.preDispatchRefusal !== true &&
    isConfirmedWorkerClosed(outcome) && outcome.status === 0 &&
    !outcome.reason && isNonEmptyString(outcome.log);
}

function isEligibleSettledResult(result) {
  if (!result || result.assigned || result.setup) return false;
  return isRemoteShard(result.shard) && isCleanSettledOutcome(result.outcome);
}

/**
 * Extract verified same-host observations from a single unequivocally complete,
 * settled, clean single-attempt positive-assertion remote shard result.
 * Requires explicit placement-head, planned count, classified lane header
 * matching predicted jobs, positive verdicts, and coherent terminal summary.
 * @param {Object} input
 * @return {Array<Object>}
 */
export function extractCleanShardObservations({
  result,
  sha = null,
  checkoutRoot = null,
  costsByFile = new Map(),
  contentDigests = new Map(),
  jobsOn,
  now = Date.now,
}) {
  if (!isEligibleSettledResult(result)) return [];
  const {shard, outcome} = result;
  const expectedFiles = new Set(shard.files);
  if (expectedFiles.size !== shard.files.length) return [];
  const greens = parseCleanShardLog(outcome.log, {
    sha, expectedFiles, costsByFile, machine: shard.machine, jobsOn,
  });
  if (!greens) return [];
  const observedAt = resolveNow(now);
  const canonicalRoot = canonicalCheckoutRoot(checkoutRoot);
  const observations = [];
  for (const file of shard.files) {
    const binding = buildSampleBinding({
      checkoutRoot: canonicalRoot,
      file,
      contentDigest: contentDigests.get(file) ?? null,
      machine: shard.machine,
      cost: costsByFile.get(file) ?? null,
      jobsOn,
    });
    if (!binding) continue;
    observations.push({
      ...binding, ms: greens.get(file), observedAt, provenance: SAMPLE_PROVENANCE,
    });
  }
  return observations;
}

/**
 * Atomically merge verified same-host observations into the bounded local
 * advisory store (`<= maxBytes`, oldest entries evicted first). Never writes
 * when no valid observations are supplied, and never throws on I/O errors.
 * @param {string|null} storePath
 * @param {Array<Object>} observations
 * @param {{now?: number|Function, ttlMs?: number, maxFiles?: number,
 *   maxHostsPerFile?: number, maxBytes?: number}} [options]
 * @return {number}
 */
export function recordTimingObservations(storePath, observations, {
  now = Date.now,
  ttlMs = DEFAULT_TTL_MS,
  maxFiles = MAX_STORED_FILES,
  maxHostsPerFile = MAX_HOSTS_PER_FILE,
  maxBytes = MAX_STORE_BYTES,
} = {}) {
  if (!isNonEmptyString(storePath) || !Array.isArray(observations) || observations.length === 0) {
    return 0;
  }
  const currentNow = resolveNow(now);
  const valid = arrayFilter(observations, (obs) =>
    isNonEmptyString(obs?.file) && isNonEmptyString(obs?.host) &&
    isValidStoredSample(obs, currentNow, ttlMs));
  if (valid.length === 0) return 0;
  const store = loadTimingStore(storePath, {now: currentNow, ttlMs, maxBytes});
  for (const obs of valid) {
    const byHost = objectHasOwn(store.samples, obs.file) && isPlainRecord(store.samples[obs.file]) ?
      {...store.samples[obs.file]} : {};
    byHost[obs.host] = {
      ms: obs.ms,
      observedAt: obs.observedAt,
      provenance: obs.provenance,
      checkoutRoot: obs.checkoutRoot,
      contentDigest: obs.contentDigest,
      bootId: obs.bootId,
      runtime: obs.runtime,
      lane: obs.lane,
      jobs: obs.jobs,
      pacing: obs.pacing,
    };
    store.samples[obs.file] = byHost;
  }
  store.samples = pruneStoreSamples(store.samples, currentNow, ttlMs, {maxFiles, maxHostsPerFile});
  try {
    writeTimingStoreAtomic(storePath, serializeBoundedStore(store.samples, maxBytes));
  } catch {
    return 0;
  }
  return valid.length;
}

function sampleMatchesBinding(sample, binding, now, ttlMs) {
  return isValidStoredSample(sample, now, ttlMs) &&
    arrayEvery(BINDING_MATCH_KEYS, (key) => sample[key] === binding[key]);
}

/**
 * Build a read-only same-host cost estimator. Returns the unscaled same-host
 * `ms` only when every provenance and environment binding (including physical
 * `bootId`) matches exactly; returns `null` on misses, controller lookups,
 * cross-host keys, or any mismatch so the scheduler keeps baseline estimates.
 * @param {Object} input
 * @return {(machine: Object, cost: Object) => number|null}
 */
export function createSameHostCostEstimator({
  store = emptyStore(),
  checkoutRoot = null,
  contentDigests = new Map(),
  jobsOn,
  now = Date.now,
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  const samples = isPlainRecord(store?.samples) ? store.samples : {};
  const canonicalRoot = canonicalCheckoutRoot(checkoutRoot);
  const currentNow = resolveNow(now);
  return (machine, cost) => {
    if (!machine || machine.controller || !cost || !canonicalRoot) return null;
    const binding = buildSampleBinding({
      checkoutRoot: canonicalRoot,
      file: cost.file,
      contentDigest: contentDigests.get(cost.file) ?? null,
      machine,
      cost,
      jobsOn,
    });
    if (!binding || !objectHasOwn(samples, binding.file)) return null;
    const byHost = samples[binding.file];
    if (!isPlainRecord(byHost) || !objectHasOwn(byHost, binding.host)) return null;
    const sample = byHost[binding.host];
    return sampleMatchesBinding(sample, binding, currentNow, ttlMs) ? sample.ms : null;
  };
}

/**
 * Prepare a run-scoped, read-then-flush advisory timing session for a placed
 * run. Returns a zero-I/O no-op session when no checkout root is provided,
 * when storage is explicitly disabled (`timingStorePath: null`), or when
 * controller-local `LAGRANGE_LANE_JOBS_CAP` makes remote worker jobs uncertain.
 * @param {Object} input
 * @return {{storePath: string|null, costOn: Function|null,
 *   collectSettled: Function, flush: Function}}
 */
export function preparePlacementTiming({
  root = null,
  timingStorePath = undefined,
  env = null,
  files = [],
  sha = null,
  jobsOn,
  contentDigests = null,
  now = Date.now,
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  const checkoutRoot = canonicalCheckoutRoot(root);
  const controllerCapped = isNonEmptyString(env?.[LANE_JOBS_CAP_ENV]);
  const storePath = timingStorePath === null || controllerCapped ? null :
    (isNonEmptyString(timingStorePath) ? timingStorePath : defaultTimingStorePath(checkoutRoot));
  if (!checkoutRoot || !storePath) {
    return {storePath: null, costOn: null, collectSettled: () => 0, flush: () => 0};
  }
  const digests = contentDigests instanceof Map ?
    contentDigests : readCommitContentDigests(checkoutRoot, files, sha);
  const store = loadTimingStore(storePath, {now, ttlMs});
  const hasSamples = objectKeys(store.samples).length > 0;
  const costOn = hasSamples ? createSameHostCostEstimator({
    store, checkoutRoot, contentDigests: digests, jobsOn, now, ttlMs,
  }) : null;
  const pending = [];
  return {
    storePath,
    costOn,
    collectSettled: (result, costsByFile) => {
      const extracted = extractCleanShardObservations({
        result, sha, checkoutRoot, costsByFile, contentDigests: digests, jobsOn, now,
      });
      for (const obs of extracted) pending.push(obs);
      return extracted.length;
    },
    flush: () => {
      if (pending.length === 0) return 0;
      const recorded = recordTimingObservations(storePath, pending, {now, ttlMs});
      pending.length = 0;
      return recorded;
    },
  };
}
