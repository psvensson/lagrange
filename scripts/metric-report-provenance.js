import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {CHECK_BASE_ENV} from './checks/change-selection-constants.js';
import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {cycleInputsAreCurrent} from './metric-cycle-input-facts.js';
import {
  FROM_REPORT_FLAG,
  METRIC_CACHE_REASON,
  METRIC_CYCLE_DISCOVERY,
  METRIC_REPORTS,
  OWNER_DEBT_METRIC_IDS,
} from './metric-report-constants.js';
import {captureMetricInputs, metricDigest} from './metric-report-inputs.js';

const JSON_ENCODING = 'utf8';
const JSON_INDENT = 2;
const NEWLINE = '\n';
const MISSING_FILE = 'ENOENT';
const SCHEMA = 'metric-report-provenance-v2';
const WORKSPACE_INJECTIONS_ENV = 'LAGRANGE_WORKSPACE_INJECTIONS';
const SHARED_CACHE_DIR = 'lagrange-metric-reports';
const NO_SHARED_CACHE_ENV = 'LAGRANGE_METRIC_NO_SHARED_CACHE';
const NO_REUSE_ENV = 'LAGRANGE_METRIC_NO_REUSE';
const DISABLED_ENV_VALUE = '1';
const GIT_COMMON_DIR_ARGS = Object.freeze(['rev-parse', '--git-common-dir']);
const JSON_EXTENSION = '.json';
const TEMP_EXTENSION = '.tmp';
const HEX_ENCODING = 'hex';
const RANDOM_SUFFIX_BYTES = 6;
const ZERO_EXIT = 0;
const EMPTY_STRING = '';
const CACHE_STATE = Object.freeze({HIT: 'hit', MISS: 'miss'});
const CACHE_SOURCE = Object.freeze({LOCAL: 'local', SHARED: 'shared', NONE: 'none'});
const STAGE_TELEMETRY_PREFIX = '[metric-stage]';
export {FROM_REPORT_FLAG, METRIC_CACHE_REASON};

export function metricReportPayload(payload) {
  const copy = {...payload};
  delete copy.provenance;
  if (copy.statistics) {
    copy.statistics = {...copy.statistics};
    delete copy.statistics.detectionDate;
  }
  return copy;
}

function reportDigest(payload, analyzerInputs) {
  return metricDigest(JSON.stringify({payload: metricReportPayload(payload), analyzerInputs}));
}

function writeFileAtomic(destination, content) {
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  const suffix = randomBytes(RANDOM_SUFFIX_BYTES).toString(HEX_ENCODING);
  const temporary = `${destination}.${process.pid}.${suffix}${TEMP_EXTENSION}`;
  try {
    fs.writeFileSync(temporary, content);
    fs.renameSync(temporary, destination);
  } catch (error) {
    fs.rmSync(temporary, {force: true});
    throw error;
  }
}

function resolveSharedMetricReportPath(root, id) {
  if (process.env[NO_SHARED_CACHE_ENV] === DISABLED_ENV_VALUE) return null;
  if (!Object.hasOwn(METRIC_REPORTS, id)) return null;
  try {
    const result = spawnGit(GIT_COMMON_DIR_ARGS, {
      cwd: root,
      encoding: JSON_ENCODING,
      env: gitProcessEnvironment(),
    });
    if (result.error || result.status !== ZERO_EXIT) return null;
    const output = String(result.stdout || EMPTY_STRING).trim();
    if (!output) return null;
    return path.join(path.resolve(root, output), SHARED_CACHE_DIR, `${id}${JSON_EXTENSION}`);
  } catch {
    return null;
  }
}

function isCanonicalFullScope(descriptor, targets, reportPath, inputs) {
  return reportPath === descriptor.reportPath &&
    JSON.stringify(targets) === JSON.stringify(descriptor.targets) &&
    Array.isArray(inputs?.runtime?.arguments) &&
    inputs.runtime.arguments.length === 0;
}

function mirrorSealedMetricReport(root, id, serialized) {
  const sharedPath = resolveSharedMetricReportPath(root, id);
  if (!sharedPath) return;
  try {
    writeFileAtomic(sharedPath, serialized);
  } catch {
    // Shared mirroring is best-effort; local report custody already succeeded.
  }
}

function metricInputsMatchSeal(root, descriptor, seal) {
  const inputs = captureMetricInputs(root, descriptor,
    descriptor.targets, descriptor.reportPath, []);
  return JSON.stringify(seal.inputs) === JSON.stringify(inputs);
}

function validateMetricReportWithReason(root, id, descriptor, report) {
  const seal = report?.provenance;
  let reason = METRIC_CACHE_REASON.VALID;
  if (seal?.schema !== SCHEMA || seal.id !== id) {
    reason = METRIC_CACHE_REASON.MISS_SCHEMA;
  } else if (seal.reportDigest !== reportDigest(report, seal.analyzerInputs)) {
    reason = METRIC_CACHE_REASON.MISS_DIGEST;
  } else if (descriptor.inputDiscovery === METRIC_CYCLE_DISCOVERY &&
      !cycleInputsAreCurrent(root, seal.analyzerInputs)) {
    reason = METRIC_CACHE_REASON.MISS_CYCLE_INPUTS;
  } else if (!metricInputsMatchSeal(root, descriptor, seal)) {
    reason = METRIC_CACHE_REASON.MISS_INPUTS_CHANGED;
  }
  return reason === METRIC_CACHE_REASON.VALID ?
    {report, reason: METRIC_CACHE_REASON.VALID} :
    {report: null, reason};
}

function readLocalMetricReport(filePath) {
  try {
    return {exists: true, report: JSON.parse(fs.readFileSync(filePath, JSON_ENCODING))};
  } catch (error) {
    if (error.code === MISSING_FILE) return {exists: false, report: null};
    if (error instanceof SyntaxError) return {exists: true, report: null};
    throw error;
  }
}

function readVerifiedSharedMetricReport(root, id, descriptor) {
  const sharedPath = resolveSharedMetricReportPath(root, id);
  if (!sharedPath) return {report: null, reason: METRIC_CACHE_REASON.MISS_ABSENT};
  let candidate;
  try {
    candidate = JSON.parse(fs.readFileSync(sharedPath, JSON_ENCODING));
  } catch (error) {
    return {
      report: null,
      reason: error instanceof SyntaxError ?
        METRIC_CACHE_REASON.MISS_CORRUPT_JSON :
        METRIC_CACHE_REASON.MISS_ABSENT,
    };
  }
  try {
    return validateMetricReportWithReason(root, id, descriptor, candidate);
  } catch {
    return {report: null, reason: METRIC_CACHE_REASON.MISS_INPUTS_CHANGED};
  }
}

export function beginMetricMeasurement(id, options = {}) {
  const descriptor = METRIC_REPORTS[id];
  const root = options.root || process.cwd();
  const targets = options.targets || descriptor.targets;
  const reportPath = options.reportPath || descriptor.reportPath;
  return {id, root, targets, reportPath,
    inputs: captureMetricInputs(root, descriptor, targets, reportPath)};
}

export function finishMetricMeasurement(measurement, payload, analyzerInputs) {
  const {id, root, targets, reportPath, inputs} = measurement;
  const descriptor = METRIC_REPORTS[id];
  const current = captureMetricInputs(root, descriptor, targets, reportPath);
  if (JSON.stringify(inputs) !== JSON.stringify(current)) {
    throw new Error(`metric inputs changed during measurement: ${id}`);
  }
  if (descriptor.inputDiscovery === METRIC_CYCLE_DISCOVERY &&
      !cycleInputsAreCurrent(root, analyzerInputs)) {
    throw new Error(`cycle analyzer inputs changed or are unbound: ${id}`);
  }
  const report = {...payload, provenance: {
    schema: SCHEMA, id, inputs, analyzerInputs, reportDigest: reportDigest(payload, analyzerInputs),
  }};
  const serialized = `${JSON.stringify(report, null, JSON_INDENT)}${NEWLINE}`;
  const destination = path.join(root, reportPath);
  writeFileAtomic(destination, serialized);
  if (isCanonicalFullScope(descriptor, targets, reportPath, inputs)) {
    mirrorSealedMetricReport(root, id, serialized);
  }
  return destination;
}

function makeCacheResult(report, cacheState, source, reason, startedAt) {
  return {report, cacheState, source, reason, elapsedMs: Date.now() - startedAt};
}

export function readCurrentMetricReportWithDiagnostics(root, id) {
  const startedAt = Date.now();
  const descriptor = METRIC_REPORTS[id];
  if (!descriptor) {
    return makeCacheResult(
      null, CACHE_STATE.MISS, null, METRIC_CACHE_REASON.MISS_UNKNOWN_ID, startedAt,
    );
  }
  const localPath = path.join(root, descriptor.reportPath);
  const local = readLocalMetricReport(localPath);
  if (local.exists) {
    if (!local.report) {
      return makeCacheResult(
        null,
        CACHE_STATE.MISS,
        CACHE_SOURCE.LOCAL,
        METRIC_CACHE_REASON.MISS_CORRUPT_JSON,
        startedAt,
      );
    }
    const checked = validateMetricReportWithReason(root, id, descriptor, local.report);
    return checked.report ?
      makeCacheResult(
        checked.report,
        CACHE_STATE.HIT,
        CACHE_SOURCE.LOCAL,
        METRIC_CACHE_REASON.HIT_LOCAL,
        startedAt,
      ) :
      makeCacheResult(null, CACHE_STATE.MISS, CACHE_SOURCE.LOCAL, checked.reason, startedAt);
  }
  const shared = readVerifiedSharedMetricReport(root, id, descriptor);
  if (!shared.report) {
    return makeCacheResult(null, CACHE_STATE.MISS, null, shared.reason, startedAt);
  }
  writeFileAtomic(localPath, `${JSON.stringify(shared.report, null, JSON_INDENT)}${NEWLINE}`);
  return makeCacheResult(
    shared.report, CACHE_STATE.HIT, CACHE_SOURCE.SHARED, METRIC_CACHE_REASON.HIT_SHARED, startedAt,
  );
}

export function readCurrentMetricReport(root, id) {
  return readCurrentMetricReportWithDiagnostics(root, id).report;
}

export function readReusableMetricReportWithDiagnostics(root, id) {
  if (process.env[NO_REUSE_ENV] === DISABLED_ENV_VALUE) {
    return {
      report: null, cacheState: CACHE_STATE.MISS, source: null,
      reason: METRIC_CACHE_REASON.MISS_REUSE_DISABLED, elapsedMs: ZERO_EXIT,
    };
  }
  return readCurrentMetricReportWithDiagnostics(root, id);
}

export function readReusableMetricReport(root, id) {
  return readReusableMetricReportWithDiagnostics(root, id).report;
}

export function requireCurrentMetricReport(root, id) {
  const checked = readCurrentMetricReportWithDiagnostics(root, id);
  if (!checked.report) {
    const descriptor = METRIC_REPORTS[id];
    const reportPath = descriptor ? descriptor.reportPath : id;
    throw new Error(
      `Refusing ${FROM_REPORT_FLAG}: missing or stale metric report for ${id} ` +
      `(${reportPath}; reason=${checked.reason})`,
    );
  }
  return checked.report;
}

function producerEnvironment(root) {
  const env = gitProcessEnvironment();
  if (path.resolve(root) !== path.resolve(process.cwd())) {
    delete env[CHECK_BASE_ENV];
    delete env[WORKSPACE_INJECTIONS_ENV];
  }
  return env;
}

export function formatMetricStageTelemetry(entry) {
  const sourceLabel = entry.source ?? CACHE_SOURCE.NONE;
  return `${STAGE_TELEMETRY_PREFIX} id=${entry.id} cache=${entry.cacheState} ` +
    `source=${sourceLabel} reason=${entry.reason} ` +
    `lookupMs=${entry.lookupMs} refreshMs=${entry.refreshMs} totalMs=${entry.totalMs}${NEWLINE}`;
}

export function ensureMetricReports(root, ids = OWNER_DEBT_METRIC_IDS, options = {}) {
  const reports = {};
  const diagnostics = Array.isArray(options.stageDiagnostics) ? options.stageDiagnostics : [];
  const log = typeof options.log === 'function' ? options.log : null;
  const env = producerEnvironment(root);
  for (const id of ids) {
    const descriptor = METRIC_REPORTS[id];
    const stageStart = Date.now();
    const lookup = readCurrentMetricReportWithDiagnostics(root, id);
    if (lookup.report) {
      reports[id] = lookup.report;
      const entry = {
        id, cacheState: lookup.cacheState, source: lookup.source, reason: lookup.reason,
        lookupMs: lookup.elapsedMs, refreshMs: ZERO_EXIT, totalMs: Date.now() - stageStart,
      };
      diagnostics.push(entry);
      if (log) log(entry);
      continue;
    }
    const refreshStart = Date.now();
    const result = spawnSync(process.execPath, descriptor.command,
      {cwd: root, env, stdio: 'inherit'});
    const refreshMs = Date.now() - refreshStart;
    // A ratchet may exit 1 after a complete measurement. A crash with the
    // same status cannot authorize an old report: require the new seal.
    reports[id] = readCurrentMetricReport(root, id);
    if (![ZERO_EXIT, 1].includes(result.status) || !reports[id]) {
      throw new Error(`metric report refresh failed: ${id}`);
    }
    const entry = {
      id, cacheState: CACHE_STATE.MISS, source: lookup.source, reason: lookup.reason,
      lookupMs: lookup.elapsedMs, refreshMs, totalMs: Date.now() - stageStart,
    };
    diagnostics.push(entry);
    if (log) log(entry);
  }
  return reports;
}
