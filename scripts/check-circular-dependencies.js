/**
 * Runs madge for circular dependency detection across repo-owned runtime,
 * script, and test code.
 *
 * Default mode: fails if cycle groups exceed the current baseline count.
 * --strict mode: fails if any cycle group is present.
 */

import {METRIC_REPORTS} from './metric-report-constants.js';
import {
  FROM_REPORT_FLAG, beginMetricMeasurement, finishMetricMeasurement,
  readReusableMetricReport, requireCurrentMetricReport,
} from './metric-report-provenance.js';

import {analyzeMetricCycles} from './metric-cycle-analyzer.js';

import {
  printRatchetTighteningHint,
} from './metric-check-helpers.js';

const LOCAL_STR_CIRCULAR_DEPENDENCY_VIOLATIONS = 'Circular dependency violations:\n';
const LOCAL_STR_NO_CIRCULAR_DEPENDENCIES_DETECTED = 'No circular dependencies detected.';
const LOCAL_STR_SCRIPTS_CHECK_CIRCULAR_DEPENDENCIES_JS = 'scripts/check-circular-dependencies.js';

// Circular imports are an owner-boundary violation, so the ratchet is strict.
const BASELINE_CYCLE_GROUP_COUNT = 0;
const STRICT_FLAG = '--strict';
const METRIC_ID_CYCLES = 'cycles';
const SOURCE_DIRECTORIES = METRIC_REPORTS.cycles.targets;
const REPORT_RELATIVE_PATH = METRIC_REPORTS.cycles.reportPath;
const args = process.argv.slice(2);
const strict = args.includes(STRICT_FLAG);
const fromReport = args.includes(FROM_REPORT_FLAG);
const extraArgs = args.filter((arg) => arg !== STRICT_FLAG && arg !== FROM_REPORT_FLAG);

let cycleGroups;
if (fromReport) {
  try {
    const report = requireCurrentMetricReport(process.cwd(), METRIC_ID_CYCLES);
    cycleGroups = Array.isArray(report.cycleGroups) ? report.cycleGroups : null;
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  if (!cycleGroups) {
    console.error(`Refusing ${FROM_REPORT_FLAG}: malformed circular-dependency report.`);
    process.exit(1);
  }
} else {
  const cached = extraArgs.length === 0 ?
    readReusableMetricReport(process.cwd(), METRIC_ID_CYCLES) :
    null;
  if (Array.isArray(cached?.cycleGroups)) {
    cycleGroups = cached.cycleGroups;
  } else {
    const measurement = beginMetricMeasurement(METRIC_ID_CYCLES);
    const {analysis, inputs} = await analyzeMetricCycles(measurement.root, SOURCE_DIRECTORIES);
    cycleGroups = analysis.circular();
    finishMetricMeasurement(measurement, {cycleGroups}, inputs);
  }
}
const cycleGroupCount = cycleGroups.length;

if (strict) {
  if (cycleGroupCount > 0) {
    console.log(LOCAL_STR_CIRCULAR_DEPENDENCY_VIOLATIONS);
    for (const cycleGroup of cycleGroups) {
      console.log(JSON.stringify(cycleGroup));
    }
    console.log(`\n${cycleGroupCount} cycle group(s) found.`);
    process.exit(1);
  }
  console.log(LOCAL_STR_NO_CIRCULAR_DEPENDENCIES_DETECTED);
} else {
  if (cycleGroupCount > BASELINE_CYCLE_GROUP_COUNT) {
    console.log(
      `Circular dependency ratchet FAILED: ${cycleGroupCount} cycle group(s) ` +
      `exceeds baseline of ${BASELINE_CYCLE_GROUP_COUNT}.\n`,
    );
    for (const cycleGroup of cycleGroups) {
      console.log(JSON.stringify(cycleGroup));
    }
    process.exit(1);
  }
  console.log(
    `Circular dependency ratchet OK: ${cycleGroupCount}/` +
    `${BASELINE_CYCLE_GROUP_COUNT} cycle group(s).`,
  );
  console.log(`Saved cycle report to ${REPORT_RELATIVE_PATH}.`);
  printRatchetTighteningHint(
    LOCAL_STR_SCRIPTS_CHECK_CIRCULAR_DEPENDENCIES_JS,
    cycleGroupCount,
    BASELINE_CYCLE_GROUP_COUNT,
    LOCAL_STR_SCRIPTS_CHECK_CIRCULAR_DEPENDENCIES_JS,
  );
}
