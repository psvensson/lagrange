/**
 * Runs the focused static ratchets against an explicit file or directory list.
 *
 * Default mode reports scoped counts without failing on inherited local debt.
 * --strict mode fails if any scoped target exceeds the configured thresholds.
 */

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {isVerifiedCompleteScan} from './metric-check-helpers.js';
import {METRIC_REPORTS} from './metric-report-constants.js';
import {readReusableMetricReport} from './metric-report-provenance.js';

const STRICT_FLAG = '--strict';
const HELP_FLAG = '--help';
const HELP_SHORT_FLAG = '-h';
const SCOPED_FLAG = '--scoped';
const ARG_SEPARATOR = '--';
const SCRIPT_COMPLEXITY = 'scripts/check-complexity.js';
const SCRIPT_COGNITIVE_COMPLEXITY = 'scripts/check-cognitive-complexity.js';
const METRIC_ID_COMPLEXITY = 'complexity';
const METRIC_ID_COGNITIVE = 'cognitive';
const BACKSLASH = '\\';
const POSIX_SEP = '/';
const EMPTY_TEXT = '';
const CURRENT_DIR = '.';
const PARENT_DIR = '..';
const PARENT_PREFIX = '../';
const TYPE_STRING = 'string';
const DRIVE_LETTER_PATTERN = /^[a-zA-Z]:/u;
const USAGE_TEXT = 'Usage: npm run test:metrics:scoped -- <file-or-directory> [...]';
const STRICT_USAGE_TEXT =
  'Use --strict before paths to fail on scoped threshold violations.';
const FILTERED_FLAGS = new Set([
  STRICT_FLAG,
  ARG_SEPARATOR,
  HELP_FLAG,
  HELP_SHORT_FLAG,
]);
const CHECKS = Object.freeze([
  Object.freeze({
    label: 'Cyclomatic complexity',
    metricId: METRIC_ID_COMPLEXITY,
    script: SCRIPT_COMPLEXITY,
  }),
  Object.freeze({
    label: 'Cognitive complexity',
    metricId: METRIC_ID_COGNITIVE,
    script: SCRIPT_COGNITIVE_COMPLEXITY,
  }),
]);

export function normalizePosixPath(value) {
  if (typeof value !== TYPE_STRING) return EMPTY_TEXT;
  const raw = value.replaceAll(BACKSLASH, POSIX_SEP).trim();
  if (raw.length === 0) return EMPTY_TEXT;
  const normalized = path.posix.normalize(raw).replace(/\/+$/u, EMPTY_TEXT);
  return normalized === CURRENT_DIR ? EMPTY_TEXT : normalized;
}

function isSafeRelativePosixPath(normalized) {
  if (normalized.length === 0) return false;
  if (normalized.startsWith(POSIX_SEP)) return false;
  if (DRIVE_LETTER_PATTERN.test(normalized)) return false;
  return normalized !== PARENT_DIR && !normalized.startsWith(PARENT_PREFIX);
}

export function targetCoveredByDescriptor(target, descriptorTargets) {
  const normalized = normalizePosixPath(target);
  if (!isSafeRelativePosixPath(normalized)) return false;
  return descriptorTargets.some((rootPrefix) => {
    const prefix = normalizePosixPath(rootPrefix);
    return isSafeRelativePosixPath(prefix) &&
      (normalized === prefix || normalized.startsWith(`${prefix}${POSIX_SEP}`));
  });
}

function matchesAnyTarget(filePath, targets) {
  const normalized = normalizePosixPath(filePath);
  if (!isSafeRelativePosixPath(normalized)) return false;
  return targets.some((target) => {
    const candidate = normalizePosixPath(target);
    return isSafeRelativePosixPath(candidate) &&
      (normalized === candidate || normalized.startsWith(`${candidate}${POSIX_SEP}`));
  });
}

function targetExistsOnDisk(root, target) {
  const normalized = normalizePosixPath(target);
  return isSafeRelativePosixPath(normalized) &&
    fs.existsSync(path.resolve(root, normalized));
}

export function tryConsumeVerifiedLocalReport(metricId, targets, options = {}) {
  const {strict = false, root = process.cwd(), log = console.log} = options;
  if (strict || !Array.isArray(targets) || targets.length === 0) return false;
  const descriptor = METRIC_REPORTS[metricId];
  if (!descriptor) return false;
  if (!targets.every((target) =>
    targetCoveredByDescriptor(target, descriptor.targets) &&
    targetExistsOnDisk(root, target))) {
    return false;
  }
  const reportPath = path.join(root, descriptor.reportPath);
  if (!fs.existsSync(reportPath)) return false;
  const report = readReusableMetricReport(root, metricId);
  if (!report || !Array.isArray(report.violations) ||
      !isVerifiedCompleteScan(report.scanCompleteness)) {
    return false;
  }
  const matched = report.violations.filter((violation) =>
    typeof violation?.filePath === TYPE_STRING && matchesAnyTarget(violation.filePath, targets));
  log(
    `Scoped ${metricId} ratchet (from verified report ${descriptor.reportPath}): ` +
    `${matched.length} violation(s) in ${targets.length} target(s).`,
  );
  return true;
}

function runScopedCheck(check, scopedTargets, strict) {
  console.log(`\n${check.label}`);
  if (tryConsumeVerifiedLocalReport(check.metricId, scopedTargets, {strict})) {
    return 0;
  }
  const strictArgs = strict ? [STRICT_FLAG] : [];
  const result = spawnSync(
    process.execPath,
    [check.script, SCOPED_FLAG, ...strictArgs, ...scopedTargets],
    {stdio: 'inherit'},
  );
  if (result.status && result.status !== 0) return result.status;
  if (result.error) {
    console.error(result.error.message);
    return 1;
  }
  return 0;
}

function main() {
  const args = process.argv.slice(2);
  const strict = args.includes(STRICT_FLAG);
  if (args.includes(HELP_FLAG) || args.includes(HELP_SHORT_FLAG)) {
    console.log(USAGE_TEXT);
    console.log(STRICT_USAGE_TEXT);
    process.exit(0);
  }
  const scopedTargets = args.filter((arg) => !FILTERED_FLAGS.has(arg));
  if (scopedTargets.length === 0) {
    console.error(USAGE_TEXT);
    process.exit(1);
  }
  let exitCode = 0;
  for (const check of CHECKS) {
    const status = runScopedCheck(check, scopedTargets, strict);
    if (status !== 0) exitCode = status;
  }
  process.exit(exitCode);
}

const IS_MAIN_MODULE = process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (IS_MAIN_MODULE) {
  main();
}
