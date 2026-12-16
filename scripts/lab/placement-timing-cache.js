// Scheduling-only recent-timing cache for lab test placement.
//
// Strictly separate from `.tap/` and acceptance/execution reports: never read
// by test selection, prerequisites, or proof admission. Populated only from
// clean single-attempt positive-assertion green verdicts on settled shards,
// and keyed by (file, host, nodeVersion, contentDigest, lane, jobs, pacing) so
// same-host paced samples are never double-scaled by effectiveHostSpeed while
// cross-host transfers normalize once through unrounded effectiveSpeedAtObs.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {normalizeHostPolicy} from './host-pacing.js';
import {statePath} from './state.js';

const CACHE_VERSION = 1;
const CACHE_FILENAME = 'placement-timing-cache.json';
const CACHE_ENV = 'LAGRANGE_PLACEMENT_TIMING_CACHE';
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CACHED_FILES = 6000;
const DEFAULT_QUOTA = 100;
const DEFAULT_SPEED = 1;
const DEFAULT_JOBS = 1;
const SINGLE_ATTEMPT = 1;
const ZERO = 0;
const HALF = 2;
const ODD_REMAINDER = 1;
const UTF8 = 'utf8';
const EMPTY = '';
const FILE_MODE = 0o600;
const TMP_SEGMENT = '.tmp-';
const DASH = '-';
const VERDICT_OK = 'ok';
const HASH_ALG = 'sha256';
const HASH_ENCODING = 'hex';
const OBJECT_TYPE = 'object';
const STRING_TYPE = 'string';
const GIT_EXIT_OK = 0;
const GIT_LS_TREE_CMD = 'ls-tree';
const GIT_LS_TREE_RECURSIVE = '-r';
const GIT_HEAD_REF = 'HEAD';
const GIT_PATHSPEC_SEP = '--';
const TEST_TREE_PREFIX = 'test';
const PACING_FALLBACK = Object.freeze({
  AFFINITY: 'any',
  THERMAL: 'unknown',
  JOBS: 'auto',
  LANE: 'unknown',
});
const VERDICT_LINE = /^(ok|not ok)\s+(\S+)\s+\((\d+)\s+assertions,\s+(\d+)ms\)$/u;
const LINE_SPLIT = /\r?\n/u;
const LS_TREE_LINE = /^\d+\s+blob\s+([0-9a-f]{40})\t(.+)$/u;
const LS_TREE_OID_INDEX = 1;
const LS_TREE_PATH_INDEX = 2;

function defaultTimingCachePath(env = process.env) {
  if (env[CACHE_ENV]) return env[CACHE_ENV];
  return path.join(path.dirname(statePath(env)), CACHE_FILENAME);
}

function emptyCache() {
  return {version: CACHE_VERSION, samples: {}};
}

function isObjectRecord(value) {
  return value !== null && typeof value === OBJECT_TYPE && !Array.isArray(value);
}

function pruneStaleSamples(samples, now) {
  const cutoff = now - CACHE_TTL_MS;
  const freshEntries = [];
  for (const [file, byHost] of Object.entries(samples)) {
    if (!isObjectRecord(byHost)) continue;
    const kept = {};
    let latest = ZERO;
    for (const [host, sample] of Object.entries(byHost)) {
      if (!isObjectRecord(sample) || !(sample.ms > ZERO) || !(sample.observedAt >= cutoff)) {
        continue;
      }
      kept[host] = sample;
      if (sample.observedAt > latest) latest = sample.observedAt;
    }
    if (latest > ZERO) freshEntries.push([file, kept, latest]);
  }
  freshEntries.sort((left, right) => right[HALF] - left[HALF]);
  return Object.fromEntries(freshEntries.slice(ZERO, MAX_CACHED_FILES).map(([f, h]) => [f, h]));
}

function loadTimingCache(cachePath, now = Date.now()) {
  if (!cachePath) return emptyCache();
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, UTF8));
    if (parsed?.version !== CACHE_VERSION || !isObjectRecord(parsed.samples)) return emptyCache();
    return {version: CACHE_VERSION, samples: pruneStaleSamples(parsed.samples, now)};
  } catch {
    return emptyCache();
  }
}

function writeTimingCacheAtomic(cachePath, cache) {
  if (!cachePath) return;
  fs.mkdirSync(path.dirname(cachePath), {recursive: true});
  const tmp = `${cachePath}${TMP_SEGMENT}${process.pid}${DASH}${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify(cache), {encoding: UTF8, mode: FILE_MODE});
  fs.renameSync(tmp, cachePath);
}

function pacingQuotaOf(machine) {
  const policy = normalizeHostPolicy(machine?.policy);
  return policy.cpuQuotaPercent ?? DEFAULT_QUOTA;
}

function buildPacingSignature(machine, jobs) {
  const policy = normalizeHostPolicy(machine?.policy);
  const quota = policy.cpuQuotaPercent ?? DEFAULT_QUOTA;
  const affinity = policy.cpuAffinity ?? PACING_FALLBACK.AFFINITY;
  const thermal = machine?.capability?.thermal ?? PACING_FALLBACK.THERMAL;
  const effectiveJobs = jobs ?? machine?.laneJobsCap ?? PACING_FALLBACK.JOBS;
  return `quota=${quota}|aff=${affinity}|jobs=${effectiveJobs}|thermal=${thermal}`;
}

function readContentDigests(root, files, sha = GIT_HEAD_REF) {
  const digests = new Map();
  if (!root || !Array.isArray(files) || files.length === ZERO) return digests;
  const wanted = new Set(files);
  const ref = sha || GIT_HEAD_REF;
  const listed = spawnGit(
    [GIT_LS_TREE_CMD, GIT_LS_TREE_RECURSIVE, ref, GIT_PATHSPEC_SEP, TEST_TREE_PREFIX],
    {cwd: root, encoding: UTF8, env: gitProcessEnvironment()},
  );
  if (listed.status === GIT_EXIT_OK && typeof listed.stdout === STRING_TYPE) {
    for (const line of listed.stdout.split(LINE_SPLIT)) {
      const match = LS_TREE_LINE.exec(line);
      if (match && wanted.has(match[LS_TREE_PATH_INDEX])) {
        digests.set(match[LS_TREE_PATH_INDEX], match[LS_TREE_OID_INDEX]);
      }
    }
  }
  for (const file of files) {
    if (digests.has(file)) continue;
    try {
      const bytes = fs.readFileSync(path.join(root, file));
      digests.set(file, crypto.createHash(HASH_ALG).update(bytes).digest(HASH_ENCODING));
    } catch {
      // Missing/unreadable file stays unkeyed and falls back to baseline cost.
    }
  }
  return digests;
}

function parseCleanSingleAttemptGreens(logText) {
  const counts = new Map();
  const greens = new Map();
  for (const raw of String(logText || EMPTY).split(LINE_SPLIT)) {
    const match = VERDICT_LINE.exec(raw.trim());
    if (!match) continue;
    const [, status, file, rawAssertions, rawMs] = match;
    counts.set(file, (counts.get(file) ?? ZERO) + SINGLE_ATTEMPT);
    const assertions = Number(rawAssertions);
    const ms = Number(rawMs);
    if (status === VERDICT_OK && assertions > ZERO && Number.isFinite(ms) && ms > ZERO) {
      greens.set(file, ms);
    }
  }
  const clean = new Map();
  for (const [file, ms] of greens) {
    if (counts.get(file) === SINGLE_ATTEMPT) clean.set(file, ms);
  }
  return clean;
}

/**
 * Record clean single-attempt positive-assertion green timings from a settled
 * shard into the scheduling-only cache. Thermal-aborted, unsettled, or retried
 * verdicts are never written.
 * @param {{cachePath: string, machine: Object, outcome: Object, costs: Object[],
 *   contentDigests?: Map<string, string>, controllerCpuSampleMs?: number|null,
 *   now?: number}} input
 * @return {number} Number of clean file timings recorded.
 */
function recordCleanShardTimings({
  cachePath, machine, outcome, costs, contentDigests = new Map(),
  controllerCpuSampleMs = null, now = Date.now(),
}) {
  if (!cachePath || !machine?.name || !outcome?.log) return ZERO;
  const clean = parseCleanSingleAttemptGreens(outcome.log);
  if (clean.size === ZERO) return ZERO;
  const costByFile = new Map((costs ?? []).map((cost) => [cost.file, cost]));
  const cache = loadTimingCache(cachePath, now);
  const nodeVersion = machine.capability?.nodeVersion ?? null;
  const cpuQuotaPercent = pacingQuotaOf(machine);
  const cpuSampleMs = machine.capability?.cpuSampleMs ?? null;
  const effectiveSpeedAtObs = machine.speed > ZERO ? machine.speed : DEFAULT_SPEED;
  let recorded = ZERO;
  for (const [file, ms] of clean) {
    const cost = costByFile.get(file);
    const lane = cost?.lane ?? PACING_FALLBACK.LANE;
    const jobs = machine.laneJobsCap ?? cost?.jobs ?? DEFAULT_JOBS;
    const existing = isObjectRecord(cache.samples[file]) ? cache.samples[file] : {};
    existing[machine.name] = {
      ms, observedAt: now, nodeVersion, contentDigest: contentDigests.get(file) ?? null,
      lane, jobs, cpuQuotaPercent, pacingSignature: buildPacingSignature(machine, jobs),
      effectiveSpeedAtObs, cpuSampleMsAtObs: cpuSampleMs,
      controllerCpuSampleMsAtObs: controllerCpuSampleMs,
    };
    cache.samples[file] = existing;
    recorded += SINGLE_ATTEMPT;
  }
  cache.samples = pruneStaleSamples(cache.samples, now);
  try {
    writeTimingCacheAtomic(cachePath, cache);
  } catch {
    // Timing cache is advisory scheduling metadata; never abort a run on I/O error.
  }
  return recorded;
}

function medianOf(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / HALF);
  return sorted.length % HALF === ODD_REMAINDER ?
    sorted[mid] : (sorted[mid - ODD_REMAINDER] + sorted[mid]) / HALF;
}

function sampleMatchesFile(sample, cost, digest) {
  if (!isObjectRecord(sample) || !(sample.ms > ZERO)) return false;
  if (cost.lane && sample.lane && sample.lane !== cost.lane) return false;
  if (digest && sample.contentDigest && sample.contentDigest !== digest) return false;
  return true;
}

function estimateFromSameHost(sample, machine, cost) {
  const nodeVersion = machine.capability?.nodeVersion ?? null;
  if (nodeVersion && sample.nodeVersion && sample.nodeVersion !== nodeVersion) return null;
  const jobs = machine.laneJobsCap ?? cost.jobs ?? DEFAULT_JOBS;
  if (sample.pacingSignature === buildPacingSignature(machine, jobs)) return sample.ms;
  const prevQuota = sample.cpuQuotaPercent ?? DEFAULT_QUOTA;
  const nextQuota = pacingQuotaOf(machine);
  return prevQuota > ZERO && nextQuota > ZERO ? sample.ms * (prevQuota / nextQuota) : null;
}

function referenceMsFromSamples(byHost, cost, digest) {
  if (!isObjectRecord(byHost)) return null;
  const normalized = [];
  for (const sample of Object.values(byHost)) {
    if (!sampleMatchesFile(sample, cost, digest)) continue;
    const speed = sample.effectiveSpeedAtObs > ZERO ? sample.effectiveSpeedAtObs : DEFAULT_SPEED;
    normalized.push(sample.ms / speed);
  }
  return normalized.length > ZERO ? medianOf(normalized) : null;
}

/**
 * Build a machine-aware, non-double-scaling cost estimator backed by recent
 * clean shard timings, falling back to baseline `cost.ms * machine.speed` for
 * cold files.
 * @param {{cache?: Object, contentDigests?: Map<string, string>}} [options]
 * @return {{costOn: (machine: Object, cost: Object) => number,
 *   referenceMs: (cost: Object) => number}}
 */
function buildHostCostEstimator({cache = emptyCache(), contentDigests = new Map()} = {}) {
  const samples = isObjectRecord(cache?.samples) ? cache.samples : {};
  const costOn = (machine, cost) => {
    const byHost = samples[cost.file];
    const digest = contentDigests.get(cost.file) ?? null;
    if (isObjectRecord(byHost)) {
      const own = byHost[machine.name];
      if (own && sampleMatchesFile(own, cost, digest)) {
        const direct = estimateFromSameHost(own, machine, cost);
        if (direct !== null) return direct;
      }
      const ref = referenceMsFromSamples(byHost, cost, digest);
      if (ref !== null) return ref * machine.speed;
    }
    return cost.ms * machine.speed;
  };
  const referenceMs = (cost) => {
    const ref = referenceMsFromSamples(samples[cost.file], cost, contentDigests.get(cost.file));
    return ref ?? cost.ms;
  };
  return {costOn, referenceMs};
}

/**
 * Resolve scheduling-only timing cache path, content digests, non-double-scaling
 * cost estimator, and clean-shard recorder for a placed run.
 * @param {{root?: string|null, env?: Object, files: string[], sha?: string,
 *   timingCachePath?: string|null, contentDigests?: Map<string, string>,
 *   controllerCpuSampleMs?: number|null, now?: number}} input
 * @return {{cachePath: string|null, contentDigests: Map<string, string>,
 *   costOn: Function, referenceMs: Function|null, load: Function,
 *   recordSettled: Function}}
 */
export function prepareTimingContext({
  root = null, env = process.env, files = [], sha = GIT_HEAD_REF,
  timingCachePath = undefined, contentDigests = null,
  controllerCpuSampleMs = null, now = undefined,
}) {
  const cachePath = timingCachePath ?? (root ? defaultTimingCachePath(env) : null);
  const digests = contentDigests ?? (cachePath ? readContentDigests(root, files, sha) : new Map());
  const defaultCost = (machine, cost) => cost.ms * machine.speed;
  const estimator = cachePath ?
    buildHostCostEstimator({cache: loadTimingCache(cachePath, now), contentDigests: digests}) :
    {costOn: defaultCost, referenceMs: null};
  return {
    cachePath,
    contentDigests: digests,
    costOn: estimator.costOn,
    referenceMs: estimator.referenceMs,
    load: (at = now) => loadTimingCache(cachePath, at),
    recordSettled: ({machine, outcome, costs, at = now}) => (cachePath ?
      recordCleanShardTimings({
        cachePath, machine, outcome, costs, contentDigests: digests,
        controllerCpuSampleMs, now: at ?? Date.now(),
      }) : ZERO),
  };
}
