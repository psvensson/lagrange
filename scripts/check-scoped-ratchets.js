/**
 * Runs the focused static ratchets against an explicit file or directory list.
 *
 * Default mode reports scoped counts without failing on inherited local debt.
 * --strict mode fails if any scoped target exceeds the configured thresholds.
 */

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
const USAGE_TEXT = 'Usage: npm run test:metrics:scoped -- <file-or-directory> [...]';
const STRICT_USAGE_TEXT =
  'Use --strict before paths to fail on scoped threshold violations.';
const FILTERED_FLAGS = new Set([
  STRICT_FLAG,
  ARG_SEPARATOR,
  HELP_FLAG,
  HELP_SHORT_FLAG,
]);
const args = process.argv.slice(2);
const strict = args.includes(STRICT_FLAG);
const helpRequested = args.includes(HELP_FLAG) || args.includes(HELP_SHORT_FLAG);
const scopedTargets = args.filter((arg) => !FILTERED_FLAGS.has(arg));

if (helpRequested) {
  console.log(USAGE_TEXT);
  console.log(STRICT_USAGE_TEXT);
  process.exit(0);
}

if (scopedTargets.length === 0) {
  console.error(USAGE_TEXT);
  process.exit(1);
}

function normalizePosixPath(value) {
  return value.replaceAll(BACKSLASH, POSIX_SEP)
    .replace(/^\.\//u, EMPTY_TEXT)
    .replace(/\/+$/u, EMPTY_TEXT);
}

function targetCoveredByDescriptor(target, descriptorTargets) {
  const normalized = normalizePosixPath(target);
  return descriptorTargets.some((rootPrefix) => {
    const prefix = normalizePosixPath(rootPrefix);
    return normalized === prefix || normalized.startsWith(`${prefix}${POSIX_SEP}`);
  });
}

function matchesAnyTarget(filePath, targets) {
  const normalized = normalizePosixPath(filePath);
  return targets.some((target) => {
    const candidate = normalizePosixPath(target);
    return normalized === candidate || normalized.startsWith(`${candidate}${POSIX_SEP}`);
  });
}

function tryConsumeVerifiedLocalReport(metricId, targets) {
  if (strict) return false;
  const descriptor = METRIC_REPORTS[metricId];
  if (!descriptor) return false;
  if (!targets.every((target) => targetCoveredByDescriptor(target, descriptor.targets))) {
    return false;
  }
  const reportPath = path.join(process.cwd(), descriptor.reportPath);
  if (!fs.existsSync(reportPath)) return false;
  const report = readReusableMetricReport(process.cwd(), metricId);
  if (!report || !Array.isArray(report.violations)) return false;
  const matched = report.violations.filter((violation) =>
    typeof violation?.filePath === 'string' && matchesAnyTarget(violation.filePath, targets));
  console.log(
    `Scoped ${metricId} ratchet (from verified report ${descriptor.reportPath}): ` +
    `${matched.length} violation(s) in ${targets.length} target(s).`,
  );
  return true;
}

const strictArgs = strict ? [STRICT_FLAG] : [];
const checks = Object.freeze([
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

let exitCode = 0;

for (const check of checks) {
  console.log(`\n${check.label}`);
  if (tryConsumeVerifiedLocalReport(check.metricId, scopedTargets)) {
    continue;
  }
  const result = spawnSync(
    process.execPath,
    [
      check.script,
      SCOPED_FLAG,
      ...strictArgs,
      ...scopedTargets,
    ],
    {
      stdio: 'inherit',
    },
  );

  if (result.status && result.status !== 0) {
    exitCode = result.status;
  } else if (result.error) {
    console.error(result.error.message);
    exitCode = 1;
  }
}

process.exit(exitCode);
