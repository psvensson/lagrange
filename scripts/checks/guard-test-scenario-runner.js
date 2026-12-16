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

const REPORT_DIR = 'test-output/reports';
const GUARD_FILE_TIMEOUT_MS = 300000;
const FAILURE_DIAGNOSTIC_SEPARATOR = '; ';
const FAILURE_LINE_PREFIX = ' | ';
const UNKNOWN_FAILURE_REASON = 'unknown';

function formatGuardFailure(file, result) {
  const reasons = Array.isArray(result.reasons) && result.reasons.length > 0 ?
    result.reasons.join(FAILURE_DIAGNOSTIC_SEPARATOR) : UNKNOWN_FAILURE_REASON;
  const line = result.firstFailureLine ? `${FAILURE_LINE_PREFIX}${result.firstFailureLine}` : '';
  return `[guard-fail] ${file} (${result.elapsedMs ?? 0}ms): ${reasons}${line}\n`;
}

function runGuardFile(file) {
  const result = runTestFileSync(file, {
    print: false,
    timeoutMs: GUARD_FILE_TIMEOUT_MS,
  });
  if (!result.ok) process.stderr.write(formatGuardFailure(file, result));
  const entry = {
    file,
    passed: result.ok,
    assertions: result.assertions,
    assertionsPassed: result.ok ? result.assertions : 0,
    elapsedMs: result.elapsedMs,
  };
  if (!result.ok) {
    entry.status = result.status ?? null;
    entry.signal = result.signal ?? null;
    entry.reasons = result.reasons ?? [];
    entry.firstFailureLine = result.firstFailureLine ?? null;
  }
  return entry;
}

function buildReport(scenario, results, timestamp, metadata = {}) {
  const failing = results.filter((r) => !r.passed);
  const passed = failing.length === 0;
  return {
    timestamp,
    scenario,
    // Closure-fidelity stamp: the Solver audit distinguishes deterministic
    // guard evidence from live-run evidence when weighing a MEASURED
    // closure (a green DT proves test-code binding, not live binding).
    producer: 'guard-test-scenario-runner',
    fidelity: metadata.fidelity || 'deterministic-guard',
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
            verdict: passed ? 'PASS' : 'FAIL',
          },
          detail: {
            guardTests: results,
          },
        },
      ],
    },
  };
}

function runScenario(scenarios, scenario, reportDir, metadata) {
  const files = scenarios[scenario];
  const results = files.map(runGuardFile);
  const timestamp = new Date().toISOString();
  const report = buildReport(scenario, results, timestamp, metadata);

  fs.mkdirSync(reportDir, {recursive: true});
  const fileStamp = timestamp.replace(/[:.]/g, '-');
  const reportPath = path.join(
    reportDir,
    `${scenario}-${fileStamp}.report.json`,
  );
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

  const passed = report.summary.failed === 0;
  process.stdout.write(
    `${scenario}: ${passed ? 'PASS' : 'FAIL'} — ` +
    `${report.summary.passed}/${report.summary.total} guard files green ` +
    `(${results.map((r) => `${path.basename(r.file)}=` +
      `${r.assertionsPassed ?? '?'}/${r.assertions ?? '?'}`).join(' ')})\n` +
    `report: ${reportPath}\n`,
  );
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
  for (const name of names) {
    if (!scenarios[name]) {
      process.stderr.write(`unknown scenario: ${name}\n`);
      process.exitCode = 2;
      return;
    }
  }
  let allPassed = true;
  for (const name of names) {
    if (!runScenario(scenarios, name, reportDir, options)) allPassed = false;
  }
  process.exitCode = allPassed ? 0 : 1;
}

export {runGuardTestScenarios};
