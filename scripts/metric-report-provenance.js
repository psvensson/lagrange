import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {CHECK_BASE_ENV} from './checks/change-selection-constants.js';
import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {cycleInputsAreCurrent} from './metric-cycle-input-facts.js';
import {
  FROM_REPORT_FLAG, METRIC_CYCLE_DISCOVERY, METRIC_REPORTS, OWNER_DEBT_METRIC_IDS,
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
export {FROM_REPORT_FLAG};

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

function validateMetricReport(root, id, descriptor, report) {
  const seal = report?.provenance;
  if (seal?.schema !== SCHEMA || seal.id !== id ||
      seal.reportDigest !== reportDigest(report, seal.analyzerInputs)) return null;
  if (descriptor.inputDiscovery === METRIC_CYCLE_DISCOVERY &&
      !cycleInputsAreCurrent(root, seal.analyzerInputs)) return null;
  const inputs = captureMetricInputs(root, descriptor,
    descriptor.targets, descriptor.reportPath, []);
  return JSON.stringify(seal.inputs) === JSON.stringify(inputs) ? report : null;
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
  if (!sharedPath) return null;
  let candidate;
  try {
    candidate = JSON.parse(fs.readFileSync(sharedPath, JSON_ENCODING));
  } catch {
    return null;
  }
  try {
    return validateMetricReport(root, id, descriptor, candidate);
  } catch {
    return null;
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

export function readCurrentMetricReport(root, id) {
  const descriptor = METRIC_REPORTS[id];
  if (!descriptor) return null;
  const localPath = path.join(root, descriptor.reportPath);
  const local = readLocalMetricReport(localPath);
  if (local.exists) {
    return local.report ? validateMetricReport(root, id, descriptor, local.report) : null;
  }
  const verified = readVerifiedSharedMetricReport(root, id, descriptor);
  if (!verified) return null;
  writeFileAtomic(localPath, `${JSON.stringify(verified, null, JSON_INDENT)}${NEWLINE}`);
  return verified;
}

export function readReusableMetricReport(root, id) {
  if (process.env[NO_REUSE_ENV] === DISABLED_ENV_VALUE) return null;
  return readCurrentMetricReport(root, id);
}

export function requireCurrentMetricReport(root, id) {
  const report = readCurrentMetricReport(root, id);
  if (!report) {
    const descriptor = METRIC_REPORTS[id];
    const reportPath = descriptor ? descriptor.reportPath : id;
    throw new Error(
      `Refusing ${FROM_REPORT_FLAG}: missing or stale metric report for ${id} (${reportPath})`,
    );
  }
  return report;
}

function producerEnvironment(root) {
  const env = gitProcessEnvironment();
  if (path.resolve(root) !== path.resolve(process.cwd())) {
    delete env[CHECK_BASE_ENV];
    delete env[WORKSPACE_INJECTIONS_ENV];
  }
  return env;
}

export function ensureMetricReports(root, ids = OWNER_DEBT_METRIC_IDS) {
  const reports = {};
  const env = producerEnvironment(root);
  for (const id of ids) {
    const descriptor = METRIC_REPORTS[id];
    reports[id] = readCurrentMetricReport(root, id);
    if (reports[id]) continue;
    const result = spawnSync(process.execPath, descriptor.command,
      {cwd: root, env, stdio: 'inherit'});
    // A ratchet may exit 1 after a complete measurement. A crash with the
    // same status cannot authorize an old report: require the new seal.
    reports[id] = readCurrentMetricReport(root, id);
    if (![0, 1].includes(result.status) || !reports[id]) {
      throw new Error(`metric report refresh failed: ${id}`);
    }
  }
  return reports;
}
