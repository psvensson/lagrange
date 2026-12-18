import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

import {
  EXECUTION_SECTIONS_ENV, readExecutionRuns,
} from '../../scripts/test-execution-report.js';

const GUARD_RUNNER_URL = pathToFileURL(
  path.resolve('scripts/checks/guard-test-scenario-runner.js'),
).href;

test('guard-test-scenario-runner retains first TAP failure line, bounded scrubbed diagnostics, and execution sections', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-runner-witness-'));
  t.after(() => fs.rmSync(tempDir, {recursive: true, force: true}));

  const failingTest = 'failing-guard.test.js';
  const passingTest = 'passing-guard.test.js';
  const reportDir = path.join(tempDir, 'reports');
  const sectionsFile = path.join(tempDir, 'sections.ndjson');

  fs.writeFileSync(path.join(tempDir, failingTest), [
    'import {test} from \'node:test\';',
    'import assert from \'node:assert/strict\';',
    'test(\'deliberate failing guard witness Bearer ghp_0123456789abcdef0123456789abcdef01234567\', () => {',
    '  console.error(\'Bearer ghp_0123456789abcdef0123456789abcdef01234567\');',
    '  assert.equal(\'OPEN\', \'CLOSED\', \'guard saw stale release open\');',
    '});',
  ].join('\n'));
  fs.writeFileSync(path.join(tempDir, passingTest), [
    'import {test} from \'node:test\';',
    'import assert from \'node:assert/strict\';',
    'test(\'passing guard witness\', () => {',
    '  assert.equal(1, 1);',
    '});',
  ].join('\n'));

  const driver = path.join(tempDir, 'run-guard.mjs');
  fs.writeFileSync(driver, [
    `import {runGuardTestScenarios} from ${JSON.stringify(GUARD_RUNNER_URL)};`,
    'runGuardTestScenarios({',
    `  'witness-guard-scenario': [${JSON.stringify(passingTest)}, ${JSON.stringify(failingTest)}],`,
    `}, {reportDir: ${JSON.stringify(reportDir)}});`,
  ].join('\n'));

  const childEnv = {...process.env, [EXECUTION_SECTIONS_ENV]: sectionsFile};
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [driver], {
    cwd: tempDir,
    encoding: 'utf8',
    env: childEnv,
  });

  assert.equal(result.status, 1, 'deliberate failing guard fixture must exit 1');
  assert.match(result.stdout, /witness-guard-scenario: FAIL/u);
  assert.match(result.stdout, /FAIL .*failing-guard\.test\.js/u);
  assert.match(result.stdout, /firstFailure:/u);
  assert.doesNotMatch(result.stdout, /ghp_0123456789/u,
    'secret tokens in stderr diagnostics must be scrubbed');

  const reports = fs.readdirSync(reportDir).filter((name) => name.endsWith('.report.json'));
  assert.equal(reports.length, 1);
  const report = JSON.parse(fs.readFileSync(path.join(reportDir, reports[0]), 'utf8'));
  assert.equal(report.summary.total, 2);
  assert.equal(report.summary.passed, 1);
  assert.equal(report.summary.failed, 1);
  assert.equal(report.standardSummary.scenarios[0].current.verdict, 'FAIL');

  const guardTests = report.standardSummary.scenarios[0].detail.guardTests;
  const failEntry = guardTests.find((entry) => entry.file === failingTest);
  assert.ok(failEntry, 'failing guard test must be present in detail.guardTests');
  assert.equal(failEntry.passed, false);
  assert.equal(failEntry.status, 1);
  assert.ok(typeof failEntry.elapsedMs === 'number' && failEntry.elapsedMs >= 0);
  assert.ok(typeof failEntry.firstFailureLine === 'string' && failEntry.firstFailureLine.length > 0,
    'first TAP failure line must be retained on scenario verdict');
  assert.doesNotMatch(failEntry.firstFailureLine, /ghp_0123456789/u,
    'secret tokens in TAP failure lines must be scrubbed');
  assert.match(failEntry.firstFailureLine, /\[REDACTED\]/u);
  assert.ok(Array.isArray(failEntry.reasons) && failEntry.reasons.length > 0);
  assert.doesNotMatch(JSON.stringify(report), /ghp_0123456789/u,
    'guard report JSON must never leak secrets');
  assert.ok(typeof failEntry.outputExcerpt === 'string' && failEntry.outputExcerpt.length <= 1024);
  assert.ok(typeof failEntry.stderrExcerpt === 'string' && failEntry.stderrExcerpt.length <= 1024);
  assert.doesNotMatch(failEntry.stderrExcerpt, /ghp_0123456789/u);
  assert.match(failEntry.stderrExcerpt, /\[REDACTED\]/u);

  const runs = readExecutionRuns(sectionsFile);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].complete, true);
  assert.equal(runs[0].results.length, 2);
  const failedSection = runs[0].results.find((entry) => entry.file === failingTest);
  assert.equal(failedSection.ok, false);
  assert.ok(failedSection.attempts[0].firstFailureLine);
  assert.doesNotMatch(failedSection.attempts[0].firstFailureLine, /ghp_0123456789/u,
    'execution section firstFailureLine must scrub secrets');
});
