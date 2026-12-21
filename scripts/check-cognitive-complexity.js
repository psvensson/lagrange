/**
 * Runs eslint with the sonar cognitive complexity rule and reports only
 * cognitive-complexity violations, ignoring unrelated lint errors.
 *
 * Default mode: fails if violations exceed the current baseline count.
 * --strict mode: fails if any function exceeds the target threshold.
 */

import {METRIC_REPORTS} from './metric-report-constants.js';
import {
  FROM_REPORT_FLAG, beginMetricMeasurement, finishMetricMeasurement,
  readReusableMetricReport, requireCurrentMetricReport,
} from './metric-report-provenance.js';

import {
  assertScanCompleteness,
  collectRuleViolations,
  collectScanCompleteness,
  printRatchetTighteningHint,
} from './metric-check-helpers.js';

const LOCAL_STR_SCRIPTS_CHECK_COGNITIVE_COMPLEXITY_JS = 'scripts/check-cognitive-complexity.js';
const ANALYZER_ESLINT = 'eslint';
const LOCAL_STR_TEST_GITKEEP = 'test/.gitkeep';

const TARGET_THRESHOLD = 20;
// Re-anchored 2026-07-02 for the 0.1.0 release gate (was 144, measured 184
// with the gate silently red — never executed by any full gate run before).
// Ratcheted down after the PG descriptor decision-table extraction. Ratchet
// DOWN only from here.
// 2026-07-19: tightened 183 -> 179 (measured; owner-complexity rebalancer
// planning refactors landed without taking the ratchet down).
// 2026-09-04: tightened 179 -> 177 after liveness predicate extraction.
// 2026-09-06: tightened 177 -> 162 after the solve-v2 phase-2 cutover deleted
// the v1 solver (measured with the checker's tightening hint).
// 2026-09-09: tightened 162 -> 161 after the formation-convergence owner
// extraction (measured with the checker's tightening hint).
// 2026-09-15: tightened 161 -> 160 after the remove-safety planning-read
// split replaced the generic reader's branching with two named contracts.
// 2026-09-23: tightened 160 -> 159 after A11 of raft-rs-single-path-partition-cutover
// 2026-09-27: tightened 159 -> 157 after durable lifecycle owner extraction
// 2026-09-28: tightened 157 -> 155 after the node lifecycle publication owner
// replaced the dispatch node-state write path (measured with the hint).
// 2026-10-03: tightened 155 -> 153 on the checker's hint after the
// origin/main ec63fbb00 merge and the native-append inference deletion.
// 2026-10-04: tightened 153 -> 152 on the checker's hint (the scenario
// result summary's status label split out of the table printer).
// 2026-10-25: measured 150 after the CDC admission dispatch simplification;
// matches the already-tightened integration policy.
// 2026-10-26 (D4 window deletion): tightened 150 -> 149 on the checker's hint
// after deleting the sliding-window replay and handshake catch-up in
// partition-cdc-delivery.js.
// 2026-10-30: tightened 149 -> 147 on the checker's hint.
// 2026-11-02 (quest serve-eligibility-committed-epoch-read attempt 1b): tightened 147 -> 146 on the checker's hint.
// 2026-11-05: tightened 146 -> 145 on the inventory refresh checker hint.
// 2026-11-17: tightened 145 -> 144 after unified-rebalancer-rebalance-loop extraction.
// 2026-11-19: tightened 144 -> 143 on the checker's hint after composing repairs.
// 2026-12-08 (4-track 7-node scaling stack): tightened 141 -> 140 on the
// checker hint after extracting private helpers in replica-dispatch-reconcile-callbacks.
// 2026-12-09 (4-track 7-node GCP stabilization stack): tightened 140 -> 138
// on the checker hint across Tracks W2 and W4.
// 2026-12-10 (Wave 1 + Wave 1.5 composition): tightened 138 -> 137 on the checker hint.
// 2026-12-11 (testing-efficiency-and-proof-deduplication): tightened 137 -> 136 on checker hint.
// 2026-12-11 (organic-partition-adaptation-liveness-and-efficiency): tightened 136 -> 135 on checker hint.
const BASELINE_COUNT = 135;
const STRICT_FLAG = '--strict';
const SCOPED_FLAG = '--scoped';
const METRIC_ID_COGNITIVE = 'cognitive';
const ARG_SEPARATOR = '--';
const SONAR_RULE_ID = 'sonarjs/cognitive-complexity';
const SONAR_PLUGIN_NAME = 'sonarjs';
const SOURCE_DIRECTORIES = METRIC_REPORTS.cognitive.targets;
const REPORT_RELATIVE_PATH = METRIC_REPORTS.cognitive.reportPath;
const SCOPED_REPORT_RELATIVE_PATH =
  'test-output/analysis/cognitive-complexity-scoped.json';
const PRINT_LIMIT = 40;
const FILTERED_FLAGS = new Set([
  STRICT_FLAG,
  SCOPED_FLAG,
  FROM_REPORT_FLAG,
  ARG_SEPARATOR,
]);
const ESLINT_OVERRIDE_CONFIG = {
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
  },
  env: {
    node: true,
    es2022: true,
  },
  plugins: [SONAR_PLUGIN_NAME],
  ignorePatterns: [LOCAL_STR_TEST_GITKEEP],
  rules: {
    [SONAR_RULE_ID]: ['error', TARGET_THRESHOLD],
  },
};
const args = process.argv.slice(2);
const strict = args.includes(STRICT_FLAG);
const scoped = args.includes(SCOPED_FLAG);
const fromReport = args.includes(FROM_REPORT_FLAG);
const scopedTargets = args.filter((arg) => !FILTERED_FLAGS.has(arg));

if (fromReport && (scoped || scopedTargets.length > 0)) {
  console.error(
    `Refusing ${FROM_REPORT_FLAG}: whole-tree report consumption cannot combine with scoped targets.`,
  );
  process.exit(1);
}

if (scoped && scopedTargets.length === 0) {
  console.error(
    'Usage: npm run test:complexity:cognitive:scoped -- ' +
    '<file-or-directory> [...]',
  );
  process.exit(1);
}

const lintTargets = scoped ? scopedTargets : SOURCE_DIRECTORIES;
const reportRelativePath = scoped ?
  SCOPED_REPORT_RELATIVE_PATH :
  REPORT_RELATIVE_PATH;

let scanCompleteness;
let violations;
if (fromReport) {
  try {
    const report = requireCurrentMetricReport(process.cwd(), METRIC_ID_COGNITIVE);
    scanCompleteness = report.scanCompleteness;
    violations = Array.isArray(report.violations) ? report.violations : null;
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  if (!scanCompleteness || !violations) {
    console.error(`Refusing ${FROM_REPORT_FLAG}: malformed cognitive-complexity report.`);
    process.exit(1);
  }
  assertScanCompleteness(scanCompleteness, SONAR_RULE_ID);
} else {
  const cached = !scoped && scopedTargets.length === 0 ?
    readReusableMetricReport(process.cwd(), METRIC_ID_COGNITIVE) :
    null;
  if (cached?.scanCompleteness && Array.isArray(cached.violations)) {
    scanCompleteness = cached.scanCompleteness;
    violations = cached.violations;
    assertScanCompleteness(scanCompleteness, SONAR_RULE_ID);
  } else {
    const {LegacyESLint} = await import('eslint/use-at-your-own-risk');
    const sonarjsNamespace = await import('eslint-plugin-sonarjs');
    const sonarPlugin =
      sonarjsNamespace.default?.default ?? sonarjsNamespace.default;
    const eslint = new LegacyESLint({
      cwd: process.cwd(),
      useEslintrc: false,
      plugins: {
        [SONAR_PLUGIN_NAME]: sonarPlugin,
      },
      overrideConfig: ESLINT_OVERRIDE_CONFIG,
    });
    const measurement = beginMetricMeasurement(METRIC_ID_COGNITIVE, {
      targets: lintTargets, reportPath: reportRelativePath,
    });
    const results = await eslint.lintFiles(lintTargets);
    scanCompleteness = collectScanCompleteness(results, {
      ruleId: SONAR_RULE_ID,
      targets: lintTargets,
      analyzer: ANALYZER_ESLINT,
    });
    assertScanCompleteness(scanCompleteness, SONAR_RULE_ID);
    violations = collectRuleViolations(results, SONAR_RULE_ID);
    finishMetricMeasurement(measurement, {
      targetThreshold: TARGET_THRESHOLD,
      baselineCount: BASELINE_COUNT,
      scoped,
      targets: lintTargets,
      count: violations.length,
      scanCompleteness,
      violations,
    });
  }
}
const count = violations.length;

function printViolations(entries) {
  for (const violation of entries.slice(0, PRINT_LIMIT)) {
    console.log(
      `${violation.filePath}:${violation.line}:${violation.column} ` +
      `${violation.message}`,
    );
  }
  if (entries.length > PRINT_LIMIT) {
    console.log(
      `... ${entries.length - PRINT_LIMIT} more violation(s). Full report: ` +
      `${reportRelativePath}.`,
    );
  }
}

if (strict) {
  if (count > 0) {
    console.log(
      `Cognitive complexity violations (threshold: ${TARGET_THRESHOLD}):\n`,
    );
    printViolations(violations);
    console.log(`\n${count} violation(s) found.`);
    process.exit(1);
  }
  console.log(
    `No cognitive complexity violations (threshold: ${TARGET_THRESHOLD}).`,
  );
} else if (scoped) {
  console.log(
    `Scoped cognitive complexity ratchet: ${count} violation(s) in ` +
    `${lintTargets.length} target(s) (threshold: ${TARGET_THRESHOLD}).`,
  );
  if (count > 0) {
    printViolations(violations);
  }
  console.log(`Saved cognitive complexity report to ${reportRelativePath}.`);
} else {
  if (count > BASELINE_COUNT) {
    console.log(
      `Cognitive complexity ratchet FAILED: ${count} violations exceeds ` +
      `baseline of ${BASELINE_COUNT}.\n`,
    );
    printViolations(violations);
    process.exit(1);
  }
  console.log(
    `Cognitive complexity ratchet OK: ${count}/${BASELINE_COUNT} violations ` +
    `(threshold: ${TARGET_THRESHOLD}).`,
  );
  console.log(`Saved cognitive complexity report to ${reportRelativePath}.`);
  printRatchetTighteningHint(
    LOCAL_STR_SCRIPTS_CHECK_COGNITIVE_COMPLEXITY_JS,
    count,
    BASELINE_COUNT,
    LOCAL_STR_SCRIPTS_CHECK_COGNITIVE_COMPLEXITY_JS,
  );
}
