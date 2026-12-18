/**
 * Shared machinery for quest scenario runner scripts that prove a
 * scenario by running its committed deterministic guard-test files.
 *
 * Each runner declares a `{scenario: [guardTestFile, ...]}` map and calls
 * `runGuardTestScenarios(SCENARIOS)`. Every scenario's guard files are
 * executed via the fail-closed test runner and a scenario-harness report is written into
 * `test-output/reports/` in the shape the Solver's `scenario-harness`
 * probe reads (`scripts/solve/probes/scenario-harness.js`):
 *   - standardSummary.scenarios[].current.passed / verdict
 *   - optimizationSummary.totalPriorityItems (lower-is-better gradient =
 *     number of failing guard-test files)
 *   - summary.failed
 *
 * Deterministic and fast (no Docker); safe to run N times for a
 * doneWhen's `consecutive` gate.
 *
 * Location rule: runner scripts live under `scripts/` (new ones under
 * `scripts/checks/`), never under `test/`. Knip's entry patterns cover
 * `scripts/**` but not `test/**` runners, so a `test/`-located runner is
 * flagged as an unused file and blocks the push gate.
 */

import fs from 'node:fs';
import path from 'node:path';
import {runTestFileSync} from '../run-test-files.js';
import {executionSections} from '../test-execution-sections.js';
import {scrubDiagnosticExcerpt} from '../test-retry-policy.js';

const REPORT_DIR = 'test-output/reports';
const GUARD_FILE_TIMEOUT_MS = 300000;
const PRODUCER_NAME = 'guard-test-scenario-runner';
const DEFAULT_FIDELITY = 'deterministic-guard';
const PASS_VERDICT = 'PASS';
const FAIL_VERDICT = 'FAIL';
const MAX_OUTPUT_EXCERPT_CHARS = 2048;
const MAX_STDERR_EXCERPT_CHARS = 1024;
const FAILURE_WINDOW_CONTEXT_BEFORE_CHARS = 256;
const EXCERPT_TRUNCATED_PREFIX = '...[truncated]...\n';
const EMPTY_MAP = new Map();
const UNKNOWN_COUNT = '?';
const SPACE = ' ';
const NEWLINE = '\n';
const FAILURE_EXIT_CODE = 1;
const SUCCESS_EXIT_CODE = 0;
const UNKNOWN_SCENARIO_EXIT_CODE = 2;
const STAMP_PATTERN = /[:.]/gu;
const STAMP_REPLACEMENT = '-';
const REPORT_EXTENSION = '.report.json';
const REASON_SEPARATOR = '; ';
const LABEL_NONE = 'none';
const LABEL_YES = 'yes';
const LABEL_NO = 'no';
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayJoin = Function.call.bind(Array.prototype.join);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringSlice = Function.call.bind(String.prototype.slice);

function selectFailureOutputWindow(rawOutput, firstFailureLine, maxChars) {
  if (typeof rawOutput !== 'string' || rawOutput.length <= maxChars) return rawOutput;
  const budget = Math.max(0, maxChars - EXCERPT_TRUNCATED_PREFIX.length);
  const matchIndex = typeof firstFailureLine === 'string' && firstFailureLine.length > 0 ?
    stringIndexOf(rawOutput, firstFailureLine) : -1;
  if (matchIndex >= 0) {
    const start = Math.max(0, matchIndex - FAILURE_WINDOW_CONTEXT_BEFORE_CHARS);
    const slice = stringSlice(rawOutput, start, start + budget);
    return start > 0 ? `${EXCERPT_TRUNCATED_PREFIX}${slice}` : slice;
  }
  return `${EXCERPT_TRUNCATED_PREFIX}${stringSlice(rawOutput, rawOutput.length - budget)}`;
}

function buildFailureExcerpts(result) {
  const outputWindow = selectFailureOutputWindow(
    result.output, result.firstFailureLine, MAX_OUTPUT_EXCERPT_CHARS,
  );
  const stderrWindow = selectFailureOutputWindow(result.stderr, null, MAX_STDERR_EXCERPT_CHARS);
  const outputExcerpt = scrubDiagnosticExcerpt(outputWindow, MAX_OUTPUT_EXCERPT_CHARS);
  const stderrExcerpt = scrubDiagnosticExcerpt(stderrWindow, MAX_STDERR_EXCERPT_CHARS);
  return {
    ...(outputExcerpt === null ? {} : {outputExcerpt}),
    ...(stderrExcerpt === null ? {} : {stderrExcerpt}),
  };
}

function buildGuardResult(file, result) {
  const reasons = Array.isArray(result.reasons) ?
    arrayMap(result.reasons, (entry) => scrubDiagnosticExcerpt(String(entry ?? '')) ?? '') : [];
  const firstFailureLine = typeof result.firstFailureLine === 'string' ?
    scrubDiagnosticExcerpt(result.firstFailureLine) : null;
  const base = {
    file, passed: result.ok, assertions: result.assertions,
    assertionsPassed: result.ok ? result.assertions : 0,
    elapsedMs: result.elapsedMs ?? 0, status: result.status ?? null,
    signal: result.signal ?? null, timeout: result.timeout ?? null,
    firstFailureLine, reasons,
    outputFile: result.outputFile ?? null, stderrFile: result.stderrFile ?? null,
    outputTruncated: Boolean(result.outputTruncated),
  };
  return result.ok ? base : {...base, ...buildFailureExcerpts(result)};
}

function runGuardFile(file, sections) {
  const result = runTestFileSync(file, {
    print: false,
    timeoutMs: GUARD_FILE_TIMEOUT_MS,
  });
  sections.settled(result, null);
  return {guardResult: buildGuardResult(file, result), rawResult: result};
}

function buildReport(scenario, results, timestamp, metadata = {}) {
  const failing = arrayFilter(results, (entry) => !entry.passed);
  const passed = failing.length === 0;
  return {
    timestamp,
    scenario,
    // Closure-fidelity stamp: the Solver audit distinguishes deterministic
    // guard evidence from live-run evidence when weighing a MEASURED
    // closure (a green DT proves test-code binding, not live binding).
    producer: PRODUCER_NAME,
    fidelity: metadata.fidelity || DEFAULT_FIDELITY,
    summary: {
      total: results.length,
      passed: results.length - failing.length,
      failed: failing.length,
    },
    optimizationSummary: {
      totalPriorityItems: failing.length,
    },
    standardSummary: {
      scenarios: [
        {
          scenario,
          passed,
          current: {
            passed,
            verdict: passed ? PASS_VERDICT : FAIL_VERDICT,
          },
          detail: {
            guardTests: results,
          },
        },
      ],
    },
  };
}

const EXCERPT_INDENT = '\n      ';
const NEWLINE_PATTERN = /\r?\n/gu;

function formatIndentedExcerpt(excerpt) {
  return stringReplace(excerpt, NEWLINE_PATTERN, EXCERPT_INDENT);
}

function formatFailureDiagnostics(failing) {
  const lines = [];
  for (let index = 0; index < failing.length; index += 1) {
    const entry = failing[index];
    const reasonsText = entry.reasons.length > 0 ?
      arrayJoin(entry.reasons, REASON_SEPARATOR) : LABEL_NONE;
    lines.push(
      `  FAIL ${entry.file} (status=${entry.status} signal=${entry.signal}` +
      ` timeout=${entry.timeout ? LABEL_YES : LABEL_NO} elapsedMs=${entry.elapsedMs})`,
    );
    if (entry.firstFailureLine) {
      lines.push(`    firstFailure: ${entry.firstFailureLine}`);
    }
    lines.push(`    reasons: ${reasonsText}`);
    if (entry.outputFile || entry.stderrFile) {
      lines.push(
        `    evidence: tap=${entry.outputFile ?? LABEL_NONE} stderr=${entry.stderrFile ?? LABEL_NONE}`,
      );
    }
    if (entry.outputExcerpt) {
      lines.push(`    outputExcerpt: ${formatIndentedExcerpt(entry.outputExcerpt)}`);
    }
    if (entry.stderrExcerpt) {
      lines.push(`    stderrExcerpt: ${formatIndentedExcerpt(entry.stderrExcerpt)}`);
    }
  }
  return lines.length > 0 ? `${arrayJoin(lines, NEWLINE)}${NEWLINE}` : '';
}

function runScenario(scenarios, scenario, reportDir, metadata) {
  const files = scenarios[scenario];
  const sections = executionSections(files, process.env);
  const executed = arrayMap(files, (file) => runGuardFile(file, sections));
  const results = arrayMap(executed, (item) => item.guardResult);
  const rawResults = arrayMap(executed, (item) => item.rawResult);
  const timestamp = new Date().toISOString();
  const report = buildReport(scenario, results, timestamp, metadata);
  const passed = report.summary.failed === 0;
  sections.end({results: rawResults}, EMPTY_MAP, passed ? SUCCESS_EXIT_CODE : FAILURE_EXIT_CODE);

  fs.mkdirSync(reportDir, {recursive: true});
  const fileStamp = stringReplace(timestamp, STAMP_PATTERN, STAMP_REPLACEMENT);
  const reportPath = path.join(
    reportDir,
    `${scenario}-${fileStamp}${REPORT_EXTENSION}`,
  );
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

  const summaryItems = arrayMap(results, (entry) =>
    `${path.basename(entry.file)}=` +
    `${entry.assertionsPassed ?? UNKNOWN_COUNT}/${entry.assertions ?? UNKNOWN_COUNT}`);
  process.stdout.write(
    `${scenario}: ${passed ? PASS_VERDICT : FAIL_VERDICT} — ` +
    `${report.summary.passed}/${report.summary.total} guard files green ` +
    `(${arrayJoin(summaryItems, SPACE)})${NEWLINE}`,
  );
  if (!passed) {
    process.stdout.write(formatFailureDiagnostics(arrayFilter(results, (entry) => !entry.passed)));
  }
  process.stdout.write(`report: ${reportPath}${NEWLINE}`);
  return passed;
}

/**
 * Run the named scenario (argv[2]) or every scenario in the map, and set
 * the process exit code (0 all pass, 1 any fail, 2 unknown scenario).
 * @param {Object<string, string[]>} scenarios - scenario -> guard files.
 * @param {Object} options - optional reportDir override for isolated evidence.
 */
function runGuardTestScenarios(scenarios, options = {}) {
  const reportDir = options.reportDir || REPORT_DIR;
  const only = process.argv[2];
  const names = only ? [only] : Object.keys(scenarios);
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    if (!scenarios[name]) {
      process.stderr.write(`unknown scenario: ${name}${NEWLINE}`);
      process.exitCode = UNKNOWN_SCENARIO_EXIT_CODE;
      return;
    }
  }
  let allPassed = true;
  for (let index = 0; index < names.length; index += 1) {
    if (!runScenario(scenarios, names[index], reportDir, options)) allPassed = false;
  }
  process.exitCode = allPassed ? SUCCESS_EXIT_CODE : FAILURE_EXIT_CODE;
}

export {runGuardTestScenarios};
