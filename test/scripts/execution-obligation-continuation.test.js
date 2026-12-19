// Witnesses and receipts of execution-obligation-continuation:
// one retention and continuation mechanism for every surface that runs test
// files (the ordinary change proof as well as the whole corpus), and a runner
// that settles every file's verdict as it finishes (including after in-run
// retries), so a killed batch keeps what it had proved and its spent budget.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  MOVIELENS_DATA_RELATIVE_PATH, PROOF_MODE,
} from '../../scripts/checks/change-selection-constants.js';
import {IMPORT_GRAPH_PATH} from '../../scripts/checks/impact-proof-cone-constants.js';
import {runDecision} from '../../scripts/checks/push-gate-change-proof.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {CORPUS_FULL_PROOF, validatedExecution} from '../../scripts/proof-authority.js';
import {
  EXECUTION_SECTIONS_ENV, RETRY_FAILED_ONCE_ENABLED, RETRY_FAILED_ONCE_ENV, SECTION_KIND,
  appendExecutionSection, buildExecutionReport, continuationPlan, executionReportProblems,
  readExecutionRuns, RETRY_POLICY,
} from '../../scripts/test-execution-report.js';
import {buildInvocationIdentity} from '../../scripts/test-execution-invocation-plan.js';
import {
  deltaContinuedReportInput, evaluateCandidateDelta,
} from '../../scripts/test-execution-delta.js';
import {
  coneEvidenceDirectory, describeEnvelope, invalidateRetainedUnits, retentionDirectory,
  validateRerunRequest, withRerunRequest,
} from '../../scripts/test-execution-retention.js';
import {buildManifest as buildPrimaryManifest}
  from '../../scripts/checks/test-primary-classification.js';
import {SENTINEL_REGISTRY, SENTINEL_TEST} from './sentinel-impact-registry-fixture.js';
import {
  FIRST_FAILURE, REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C, failedResult, passingResult,
  redExecutionReport,
} from './execution-report-fixture.js';

const UTF8 = 'utf8';
const RUNNER = fileURLToPath(new URL('../../scripts/run-test-files.js', import.meta.url));
const RETENTION_MODULE = fileURLToPath(
  new URL('../../scripts/test-execution-retention.js', import.meta.url));
const QUIET_HOST = Object.freeze({waitedMs: 0, load: 0.1, skipped: false});
const CONE_DECISION = Object.freeze({mode: PROOF_MODE.CHANGE_PROOF, reasons: []});
const CONE_FILES = Object.freeze([REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C]);
const FULL_CORPUS_DECISION = Object.freeze({mode: PROOF_MODE.FULL_CORPUS, reasons: []});
const DAY_MS = 24 * 60 * 60 * 1000;
const ORDINARY_SOURCE = 'src/x.js';

function conePlan(files = CONE_FILES, changedPaths = [ORDINARY_SOURCE]) {
  return {
    kind: 'precise', refusalCode: null, refusals: [], changedPaths,
    spineCount: 0, selectedCount: files.length, runLiveE2e: false,
    tests: files.map((file) => ({path: file, reasons: ['r']})),
  };
}

function repositoryFixture(t, files = CONE_FILES) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'obligation-continuation-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execGit(args, {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Obligation Fixture');
  git('config', 'user.email', 'obligation@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(root, 'test'));
  for (const file of files) fs.writeFileSync(path.join(root, file), '');
  fs.writeFileSync(path.join(root, '.gitignore'), 'test-output/\n.tap/\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    scripts: {'test:all': 'node scripts/run-classified-test-files.js --primary unit'},
  }));
  git('add', '.');
  git('commit', '-q', '-m', 'fixture');
  return {
    root, git, files, sha: git('rev-parse', 'HEAD'),
    tree: git('rev-parse', 'HEAD^{tree}'),
    directory: () => retentionDirectory(root, git('rev-parse', 'HEAD'), files),
  };
}

function sectionsRunner(fixture, calls, {red = [], runId, seen = []} = {}) {
  return (files, {env}) => {
    calls.push([...files]);
    const sections = env[EXECUTION_SECTIONS_ENV];
    seen.push(sections);
    const id = runId ?? `cont-${calls.length}`;
    const results = files.map((file) => (red.includes(file) ? failedResult(file) :
      passingResult(file)));
    appendExecutionSection(sections, {
      kind: SECTION_KIND.START, runId: id, planned: files, argv: files,
      checkout: {head: fixture.sha, tree: fixture.tree, clean: true},
      envelope: describeEnvelope(fixture.root),
    });
    for (const result of results) {
      appendExecutionSection(sections, {kind: SECTION_KIND.FILE, runId: id, result});
    }
    const exitStatus = results.some((result) => !result.ok) ? 1 : 0;
    appendExecutionSection(sections, {kind: SECTION_KIND.END, runId: id, exitStatus, results});
    return exitStatus;
  };
}

function runners(fixture, overrides = {}) {
  return {
    head: () => fixture.sha, checkoutRoot: fixture.root, reportRoot: fixture.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, log: () => {}, runLiveE2e: () => 0,
    runFull: () => assert.fail('the whole corpus must not run'),
    runCone: () => assert.fail('no file may be re-run'),
    ...overrides,
  };
}

function plantRetained(fixture, report, {state = {}, sections = []} = {}) {
  const directory = fixture.directory();
  fs.mkdirSync(path.join(directory, 'outputs', 'test'), {recursive: true});
  let text = '';
  if (report !== null) {
    for (const run of report.runs) run.envelope = describeEnvelope(fixture.root);
    text = `${JSON.stringify(report, null, 2)}\n`;
    fs.writeFileSync(path.join(directory, 'execution-report.json'), text);
  }
  fs.writeFileSync(path.join(directory, 'outputs', `${REPORT_FILE_B}.tap`), 'not ok 1\n');
  if (sections.length > 0) {
    fs.writeFileSync(path.join(directory, 'sections.ndjson'),
      `${sections.map((section) => JSON.stringify(section)).join('\n')}\n`);
  }
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify({
    sha: fixture.sha, tree: fixture.tree, label: 'full-corpus', planned: fixture.files,
    retainedAt: Date.now(), envelope: describeEnvelope(fixture.root),
    reportDigest: report === null ? null : createHash('sha256').update(text).digest('hex'),
    ...state,
  }));
  return directory;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, UTF8));
}

function allFilesUnder(directory, prefix = '') {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, {withFileTypes: true}).flatMap((entry) => (entry.isDirectory() ?
    allFilesUnder(path.join(directory, entry.name), `${prefix}${entry.name}/`) :
    [`${prefix}${entry.name}`])).sort();
}

function plantOutputs(fixture, red = REPORT_FILE_B) {
  const folder = path.join(fixture.root, '.tap/test-results', path.dirname(red));
  fs.mkdirSync(folder, {recursive: true});
  const name = path.basename(red);
  for (const suffix of ['.tap', '.tap.stderr', '.attempt-1.tap', '.attempt-1.tap.stderr']) {
    fs.writeFileSync(path.join(folder, name + suffix), `${name}${suffix}\n`);
  }
  fs.writeFileSync(path.join(folder, `${path.basename(REPORT_FILE_A)}.tap`), 'ok 1\n');
}

function wholeRunner(fixture, red, calls = []) {
  return ({env}) => sectionsRunner(fixture, calls, {red, runId: 'whole-run'})(fixture.files,
    {env});
}

function composedReport(fixture) {
  return readJson(path.join(fixture.root, 'test-output/reports/execution-report.json'));
}

// ---- A and B: one mechanism for the corpus and the ordinary change proof ----

test('A: a red whole corpus is retained; its next run re-runs only the failed file and validates through the authority', (t) => {
  const fixture = repositoryFixture(t);
  plantOutputs(fixture);
  const lines = [];
  const first = runDecision(conePlan(), FULL_CORPUS_DECISION, runners(fixture, {
    runFull: wholeRunner(fixture, [REPORT_FILE_B]), log: (line) => lines.push(line),
  }));
  assert.equal(first, 1);
  assert.match(lines.join(''), /retained the red execution for/u);
  const calls = [];
  const recorded = [];
  const second = runDecision(conePlan(), FULL_CORPUS_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls), record: (sha) => recorded.push(sha),
    log: (line) => lines.push(line),
  }));
  assert.equal(second, 0);
  assert.deepEqual(calls, [[REPORT_FILE_B]], 'only the failed file runs again');
  assert.deepEqual(recorded, [fixture.sha], 'the cleared corpus records its receipt');
  const report = composedReport(fixture);
  assert.deepEqual(report.continuation.files, [REPORT_FILE_B]);
  const execution = validatedExecution({
    proofId: CORPUS_FULL_PROOF, sha: fixture.sha, report, cwd: fixture.root,
  });
  assert.deepEqual(execution.qualification.map((entry) => [entry.file, entry.clearedBy,
    entry.attempts.length]), [[REPORT_FILE_B, 'continuation', 2]]);
  const finding = `# finding continued ${REPORT_FILE_B}: ${FIRST_FAILURE}; outputs ${fixture.directory()}\n`;
  assert.ok(lines.includes(finding), 'one finding per cleared file, with its first failure line');
});

test('B: an ordinary change proof with one failed file re-runs only that file', (t) => {
  const fixture = repositoryFixture(t);
  const calls = [];
  const first = runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls, {red: [REPORT_FILE_B]}),
  }));
  assert.equal(first, 1);
  const second = runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls),
  }));
  assert.equal(second, 0);
  assert.deepEqual(calls, [[...CONE_FILES], [REPORT_FILE_B]],
    'the second proof of the same candidate runs only the failed file');
  const report = composedReport(fixture);
  assert.deepEqual(report.commands.map((command) => [command.label, command.obligation,
    command.runs.length]), [['cone', 'test-execution', 1], ['continuation', 'test-execution', 1]],
  'each command is a test execution naming the runs that account for it');
  assert.deepEqual(executionReportProblems(report, {
    sha: fixture.sha, tree: fixture.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  }).problems, []);
});

test('an ordinary change proof that is green retains nothing', (t) => {
  const fixture = repositoryFixture(t);
  const calls = [];
  assert.equal(runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls),
  })), 0);
  assert.equal(fs.existsSync(fixture.directory()), false);
});

// ---- C: a run cut short keeps what it settled, and preserves retry budget ----

test('C: a killed batch keeps the verdict of every file it had settled', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'obligation-killed-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const pidFile = path.join(directory, 'runner.pid');
  const first = path.join(directory, 'first.test.js');
  const second = path.join(directory, 'second.test.js');
  fs.writeFileSync(first,
    'import {test} from \'node:test\';\ntest(\'settles\', () => {});\n');
  fs.writeFileSync(second, [
    'import fs from \'node:fs\';',
    'import {test} from \'node:test\';',
    `test('kills the runner', () => {process.kill(Number(fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8')), 'SIGKILL');});`,
    '',
  ].join('\n'));
  const sections = path.join(directory, 'sections.ndjson');
  const child = spawn(process.execPath, [RUNNER, '--jobs=1', first, second], {
    cwd: directory, stdio: 'ignore',
    env: {...process.env, [EXECUTION_SECTIONS_ENV]: sections},
  });
  fs.writeFileSync(pidFile, String(child.pid));
  await new Promise((resolve) => child.once('exit', resolve));
  const [run] = readExecutionRuns(sections);
  assert.equal(run.complete, false, 'the killed runner never wrote its end section');
  assert.deepEqual((run.settled ?? []).map((result) => [result.file, result.ok]),
    [[path.basename(first), true]], 'the file that settled before the kill keeps its verdict');
  assert.equal(run.envelope.node, process.version, 'the run records its own environment');
});

// Verif-3 Finding 3: a runner killed mid-retry MUST keep the already-completed
// retry attempts on disk so the spent automatic retry budget is never reset!
test('C (Finding 3): a kill mid-retry preserves completed retry attempts and blocks automatic re-run', async (t) => {
  const fixture = repositoryFixture(t);
  const pidFile = path.join(fixture.root, 'test-output', 'runner.pid');
  const markerC = path.join(fixture.root, 'test-output', 'c-ran');
  fs.mkdirSync(path.dirname(pidFile), {recursive: true});
  fs.writeFileSync(path.join(fixture.root, REPORT_FILE_A),
    'import assert from \'node:assert/strict\';\nimport {test} from \'node:test\';\n' +
    'test(\'a\', () => assert.ok(true));\n');
  fs.writeFileSync(path.join(fixture.root, REPORT_FILE_B),
    'import {test} from \'node:test\';\n' +
    'test(\'b\', () => process.kill(process.pid, \'SIGTERM\'));\n');
  fs.writeFileSync(path.join(fixture.root, REPORT_FILE_C), [
    'import fs from \'node:fs\';',
    'import {test} from \'node:test\';',
    `const marker = ${JSON.stringify(markerC)};`,
    `const pidFile = ${JSON.stringify(pidFile)};`,
    'test(\'c\', () => {',
    '  if (fs.existsSync(marker)) {',
    '    process.kill(Number(fs.readFileSync(pidFile, \'utf8\')), \'SIGKILL\');',
    '  }',
    '  fs.writeFileSync(marker, \'1\');',
    '  process.kill(process.pid, \'SIGTERM\');',
    '});',
    '',
  ].join('\n'));
  fixture.git('add', '.');
  fixture.git('commit', '-q', '-m', 'add retry kill tests');
  const sha = fixture.git('rev-parse', 'HEAD');
  const tree = fixture.git('rev-parse', 'HEAD^{tree}');
  const directory = retentionDirectory(fixture.root, sha, CONE_FILES);
  fs.mkdirSync(directory, {recursive: true});
  const sections = path.join(directory, 'sections.ndjson');
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify({
    sha, tree, label: 'cone', planned: [...CONE_FILES], retainedAt: Date.now(),
    envelope: describeEnvelope(fixture.root), reportDigest: null,
  }));
  const env = {...gitProcessEnvironment(), [EXECUTION_SECTIONS_ENV]: sections,
    [RETRY_FAILED_ONCE_ENV]: RETRY_FAILED_ONCE_ENABLED};
  delete env.NODE_TEST_CONTEXT;
  delete env.LAGRANGE_RETRY_LEDGER_FILE;
  const child = spawn(process.execPath, [RUNNER, '--jobs=1', ...CONE_FILES], {
    cwd: fixture.root, stdio: 'ignore', env,
  });
  fs.writeFileSync(pidFile, String(child.pid));
  await new Promise((resolve) => child.once('exit', resolve));
  const [run] = readExecutionRuns(sections);
  assert.equal(run.complete, false, 'runner was SIGKILLed during c\'s retry');
  const settledB = run.settled.find((entry) => entry.file === REPORT_FILE_B);
  assert.equal(settledB.ok, false);
  assert.equal(settledB.attempts.length, 2,
    'b\'s failed in-run retry was persisted in a FILE section before c killed the runner');

  const lines = [];
  const nextStatus = runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    head: () => sha,
    log: (line) => lines.push(line),
  }));
  assert.equal(nextStatus, 1, 'b spent its automatic retry budget; must not re-run automatically');
  assert.match(lines.join(''), /continuation-investigate/u, lines.join(''));
});

test('C: a unit cut short resumes only the files still outstanding, not the settled ones', (t) => {
  const fixture = repositoryFixture(t);
  const start = {
    kind: 'start', runId: 'cut-short', planned: fixture.files, argv: fixture.files,
    checkout: {head: fixture.sha, tree: fixture.tree, clean: true},
    envelope: describeEnvelope(fixture.root),
  };
  plantRetained(fixture, null, {sections: [start,
    {kind: 'file', runId: 'cut-short', result: passingResult(REPORT_FILE_A)},
    {kind: 'file', runId: 'cut-short', result: passingResult(REPORT_FILE_C)}]});
  const calls = [];
  const lines = [];
  const status = runDecision(conePlan(), FULL_CORPUS_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls), log: (line) => lines.push(line),
  }));
  assert.equal(status, 0, lines.join(''));
  assert.deepEqual(calls, [[REPORT_FILE_B]], 'only the interrupted file runs');
  const report = composedReport(fixture);
  assert.deepEqual(executionReportProblems(report, {
    sha: fixture.sha, tree: fixture.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  }).problems, []);
  assert.deepEqual(report.runs.map((run) => run.runId), ['cut-short', 'cont-1']);
});

test('C: repeated hard interruptions fold partial settled files atomically across rounds without ' +
  'repeating prior passes', (t) => {
  const fixture = repositoryFixture(t);
  const start0 = {
    kind: 'start', runId: 'cut-round-0', planned: fixture.files, argv: fixture.files,
    checkout: {head: fixture.sha, tree: fixture.tree, clean: true},
    envelope: describeEnvelope(fixture.root),
  };
  plantRetained(fixture, null, {sections: [start0,
    {kind: 'file', runId: 'cut-round-0', result: passingResult(REPORT_FILE_A)}]});

  const round1Calls = [];
  const HARD_KILL = new Error('simulated hard kill before settleRetention');
  assert.throws(() => runDecision(conePlan(), FULL_CORPUS_DECISION, runners(fixture, {
    runCone: (files, {env}) => {
      round1Calls.push([...files]);
      const directory = fixture.directory();
      const reportPath = path.join(directory, 'execution-report.json');
      assert.equal(fs.existsSync(reportPath), true,
        'cut-round-0 partial must already be folded into execution-report.json before round 1 runs');
      const foldedRaw = fs.readFileSync(reportPath, UTF8);
      const foldedReport = JSON.parse(foldedRaw);
      assert.deepEqual(foldedReport.runs.map((run) => run.runId), ['cut-round-0']);
      const state = readJson(path.join(directory, 'state.json'));
      assert.equal(state.reportDigest, createHash('sha256').update(foldedRaw).digest('hex'),
        'state.json.reportDigest matches the atomically folded execution-report.json');

      const sectionsFile = env[EXECUTION_SECTIONS_ENV];
      const start1 = {
        kind: 'start', runId: 'cut-round-1', planned: files, argv: files,
        checkout: {head: fixture.sha, tree: fixture.tree, clean: true},
        envelope: describeEnvelope(fixture.root),
      };
      fs.appendFileSync(sectionsFile, `${JSON.stringify(start1)}\n`, UTF8);
      fs.appendFileSync(sectionsFile, `${JSON.stringify({
        kind: 'file', runId: 'cut-round-1', result: passingResult(REPORT_FILE_B),
      })}\n`, UTF8);
      throw HARD_KILL;
    },
    log: () => {},
  })), /simulated hard kill/u);
  assert.deepEqual(round1Calls, [[REPORT_FILE_B, REPORT_FILE_C]],
    'round 1 runs only B and C, never repeating A');

  const round2Calls = [];
  const round2Status = runDecision(conePlan(), FULL_CORPUS_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, round2Calls),
    log: () => {},
  }));
  assert.equal(round2Status, 0, 'round 2 recovers cut-round-0 + cut-round-1 and passes C');
  assert.deepEqual(round2Calls, [[REPORT_FILE_C]],
    'round 2 runs only C, never repeating A or B');
  const report = composedReport(fixture);
  assert.deepEqual(executionReportProblems(report, {
    sha: fixture.sha, tree: fixture.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  }).problems, []);
  assert.deepEqual(report.runs.map((run) => run.runId), ['cut-round-0', 'cut-round-1', 'cont-1']);
});

test('C: a unit never started leaves every file unexecuted: the unit runs whole', (t) => {
  const fixture = repositoryFixture(t);
  plantRetained(fixture, null);
  const calls = [];
  runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls),
  }));
  assert.deepEqual(calls, [[...CONE_FILES]]);
});

test('every surface retains: the sections file lives in the retained place while the run is in flight', (t) => {
  const fixture = repositoryFixture(t);
  for (const [decision, runnerOverride] of [
    [CONE_DECISION, (seen) => ({runCone: sectionsRunner(fixture, [], {seen})})],
    [FULL_CORPUS_DECISION, (seen) => ({runFull: ({env}) => sectionsRunner(fixture, [],
      {seen})(fixture.files, {env})})],
  ]) {
    const seen = [];
    const bound = [];
    const record = (runner) => (...args) => {
      bound.push(fs.existsSync(path.join(path.dirname(args.at(-1).env[EXECUTION_SECTIONS_ENV]),
        'state.json')));
      return runner(...args);
    };
    const overrides = runnerOverride(seen);
    for (const key of Object.keys(overrides)) overrides[key] = record(overrides[key]);
    runDecision(conePlan(), decision, runners(fixture, overrides));
    assert.deepEqual(seen.map((file) => path.dirname(file)), [fixture.directory()]);
    assert.deepEqual(bound, [true]);
    fs.rmSync(path.dirname(fixture.directory()), {recursive: true, force: true});
  }
});

test('every surface retains a red outcome, keyed by candidate, environment and unit', (t) => {
  const fixture = repositoryFixture(t);
  plantOutputs(fixture);
  runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, [], {red: [REPORT_FILE_B]}),
  }));
  const directory = fixture.directory();
  assert.equal(path.dirname(path.dirname(directory)), path.join(fixture.root, '.git'));
  const state = readJson(path.join(directory, 'state.json'));
  const text = fs.readFileSync(path.join(directory, 'execution-report.json'), UTF8);
  assert.deepEqual(Object.keys(state).sort(), ['envelope', 'label', 'planned', 'reportDigest',
    'retainedAt', 'sha', 'tree']);
  assert.equal(state.reportDigest, createHash('sha256').update(text).digest('hex'));
  assert.deepEqual(state.envelope, describeEnvelope(fixture.root));
  assert.deepEqual(allFilesUnder(path.join(directory, 'outputs')), [
    'test/b.test.js.attempt-1.tap', 'test/b.test.js.attempt-1.tap.stderr',
    'test/b.test.js.tap', 'test/b.test.js.tap.stderr']);
  assert.equal(fixture.git('status', '--porcelain'), '', 'nothing inside the tree');
  const other = retentionDirectory(fixture.root, fixture.sha, [REPORT_FILE_A]);
  assert.notEqual(other, directory);
  const withEnvironment = retentionDirectory(fixture.root, fixture.sha, fixture.files,
    {env: {...process.env, TAP_TIMEOUT: 'another-environment'}});
  assert.notEqual(withEnvironment, directory);
});

test('only the newest twenty keys keep their retained evidence', (t) => {
  const fixture = repositoryFixture(t);
  const parent = path.dirname(fixture.directory());
  for (let index = 0; index < 21; index += 1) {
    const other = path.join(parent, index.toString(16).padStart(40, '0'));
    fs.mkdirSync(other, {recursive: true});
    fs.writeFileSync(path.join(other, 'state.json'), JSON.stringify({retainedAt: index + 1}));
  }
  runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, [], {red: [REPORT_FILE_B]}),
  }));
  const kept = fs.readdirSync(parent);
  assert.equal(kept.length, 20);
  assert.ok(kept.includes(path.basename(fixture.directory())));
  assert.ok(!kept.includes('0'.repeat(40)));
});

// ---- G: what invalidates evidence ----

const WHOLE_UNIT_INSTEAD = Object.freeze([
  ['tree-changed', (fixture) => plantRetained(fixture,
    redExecutionReport({sha: fixture.sha, tree: 'f'.repeat(40)}))],
  ['expired', (fixture) => plantRetained(fixture, redExecutionReport(fixture),
    {state: {retainedAt: Date.now() - DAY_MS - 1000}})],
  ['unreadable', (fixture) => {
    fs.writeFileSync(path.join(plantRetained(fixture, redExecutionReport(fixture)),
      'state.json'), '{');
  }],
  ['unreadable', (fixture) => {
    fs.appendFileSync(path.join(plantRetained(fixture, redExecutionReport(fixture)),
      'execution-report.json'), ' ');
  }],
  ['envelope-changed', (fixture) => {
    const envelope = describeEnvelope(fixture.root);
    envelope.node = 'v0.0.0';
    plantRetained(fixture, redExecutionReport(fixture), {state: {envelope}});
  }],
  ['complete', (fixture) => plantRetained(fixture, redExecutionReport({...fixture, red: []}))],
]);

for (const [reason, plant] of WHOLE_UNIT_INSTEAD) {
  test(`a retained red that is ${reason} runs the unit whole, not the failed file alone`, (t) => {
    const fixture = repositoryFixture(t);
    plant(fixture);
    const lines = [];
    const calls = [];
    runDecision(conePlan(), CONE_DECISION, runners(fixture, {
      runCone: sectionsRunner(fixture, calls, {red: [REPORT_FILE_B]}),
      log: (line) => lines.push(line),
    }));
    assert.deepEqual(calls, [[...CONE_FILES]]);
    assert.ok(lines.join('').includes(`continuation not used (${reason})`), lines.join(''));
    assert.ok(fs.readdirSync(path.dirname(fixture.directory()))
      .some((entry) => entry.startsWith(`replaced-${path.basename(fixture.directory())}-`)));
  });
}

test('another environment is another key: its evidence is never reached', (t) => {
  const fixture = repositoryFixture(t);
  plantRetained(fixture, redExecutionReport(fixture));
  const saved = process.env.TAP_TIMEOUT;
  process.env.TAP_TIMEOUT = 'changed-since-the-red-run';
  t.after(() => {
    if (saved === undefined) delete process.env.TAP_TIMEOUT;
    else process.env.TAP_TIMEOUT = saved;
  });
  const calls = [];
  runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls),
  }));
  assert.deepEqual(calls, [[...CONE_FILES]]);
});

// Includes all Verif-3 condition owners (push-gate-corpus-worktree,
// proof-machinery, placement-execution-report-relay, test-execution-delta).
for (const owner of [
  'scripts/test-execution-thermal.js', 'scripts/lab/placement-batches.js',
  'scripts/checks/wait-for-thermal-headroom.js',
  'scripts/lab/harnessd.js', 'scripts/lab/probe.js', 'scripts/run-classified-test-files.js',
  'scripts/test-execution-report.js',
  'scripts/test-execution-retention.js',
  'scripts/test-execution-continuation.js',
  'scripts/test-execution-sections.js',
  'scripts/test-execution-delta.js',
  'scripts/test-dispatch-gate.js',
  'scripts/run-test-files.js',
  'scripts/checks/push-gate-change-proof.js',
  'scripts/checks/push-gate-corpus-worktree.js',
  'scripts/checks/proof-machinery.js',
  'scripts/lab/placement-execution-report-relay.js',
  'scripts/publish-head.js',
  'scripts/checks/local-corpus-observation.js',
  'scripts/checks/local-corpus-execution.js',
]) {
  test(`a range that changes ${owner} cannot be cleared by the continuation it changed`, (t) => {
    const fixture = repositoryFixture(t);
    plantRetained(fixture, redExecutionReport(fixture));
    const lines = [];
    const calls = [];
    // Note: proof-machinery ranges route through provePredecessor in
    // push-gate-change-proof.js; for local-corpus-observation (non-machinery)
    // and direct executeWithContinuation, owners-changed still runs whole.
    const status = runDecision(conePlan(CONE_FILES, [ORDINARY_SOURCE, owner]), CONE_DECISION,
      runners(fixture, {
        runCone: sectionsRunner(fixture, calls),
        log: (line) => lines.push(line),
        write: (line) => lines.push(line),
      }));
    if (owner === 'scripts/checks/local-corpus-observation.js') {
      assert.deepEqual(calls, [[...CONE_FILES]]);
      assert.match(lines.join(''), /continuation not used \(owners-changed\)/u);
    } else {
      assert.equal(status, 1, 'proof machinery range requires predecessor admission');
      assert.deepEqual(calls, [], 'candidate runner never substitutes for predecessor');
    }
  });
}

test('a new tree with unknown delta runs the unit whole', (t) => {
  const fixture = repositoryFixture(t);
  plantRetained(fixture, redExecutionReport(fixture));
  const calls = [];
  runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    head: () => 'd'.repeat(40),
    runCone: sectionsRunner(fixture, calls),
  }));
  assert.deepEqual(calls, [[...CONE_FILES]]);
});

test('a loaded controller refuses typed, keeps the evidence untouched and runs nothing', (t) => {
  const fixture = repositoryFixture(t);
  const directory = plantRetained(fixture, redExecutionReport(fixture));
  const before = fs.readFileSync(path.join(directory, 'state.json'), UTF8);
  const lines = [];
  const status = runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    waitForLoad: () => ({waitedMs: 120000, load: 99, skipped: false}),
    log: (line) => lines.push(line),
  }));
  assert.equal(status, 1);
  assert.match(lines.join(''), /continuation-host-loaded/u);
  assert.equal(fs.readFileSync(path.join(directory, 'state.json'), UTF8), before);
  const calls = [];
  assert.equal(runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls),
  })), 0);
  assert.deepEqual(calls, [[REPORT_FILE_B]]);
});

// ---- the threshold escalates, it never invalidates ----

const MANY = Object.freeze(Array.from({length: 6}, (_, index) => `test/many-${index}.test.js`));

test('threshold: more outstanding files than the bound: no automatic re-run, typed, nothing discarded', (t) => {
  const fixture = repositoryFixture(t, MANY);
  const directory = plantRetained(fixture,
    redExecutionReport({...fixture, red: MANY, files: MANY}));
  const before = allFilesUnder(directory);
  const lines = [];
  const status = runDecision(conePlan(MANY), CONE_DECISION, runners(fixture, {
    log: (line) => lines.push(line),
  }));
  assert.equal(status, 1);
  assert.match(lines.join(''), /continuation-investigate: more than 5 files failed/u);
  for (const file of MANY) assert.ok(lines.join('').includes(file));
  assert.deepEqual(allFilesUnder(directory), before);
});

test('threshold: an explicit request with a reason re-runs exactly the outstanding set of any size', (t) => {
  const fixture = repositoryFixture(t, MANY);
  plantRetained(fixture, redExecutionReport({...fixture, red: MANY, files: MANY}));
  const calls = [];
  const lines = [];
  const status = withRerunRequest(fixture.root, fixture.sha, 'repaired the shared fixture',
    () => runDecision(conePlan(MANY), CONE_DECISION, runners(fixture, {
      runCone: sectionsRunner(fixture, calls), log: (line) => lines.push(line),
    })));
  assert.equal(status, 0);
  assert.deepEqual(calls, [[...MANY].sort()]);
  assert.match(lines.join(''), /explicit request to re-run the outstanding set, reason: repaired/u);
  const report = composedReport(fixture);
  assert.deepEqual(report.continuation.rounds.map((round) => [round.trigger, round.reason]),
    [['explicit', 'repaired the shared fixture']]);
  assert.deepEqual(executionReportProblems(report, {
    sha: fixture.sha, tree: fixture.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  }).problems, []);
});

test('re-continuation: a file that failed again is not re-run automatically; an explicit request after a repair re-runs it', (t) => {
  const fixture = repositoryFixture(t);
  plantRetained(fixture, redExecutionReport(fixture));
  const calls = [];
  const lines = [];
  const again = runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls, {red: [REPORT_FILE_B]}),
    log: (line) => lines.push(line),
  }));
  assert.equal(again, 1);
  assert.deepEqual(calls, [[REPORT_FILE_B]]);
  assert.match(lines.join(''), /failed again on a quiet re-run/u);
  const third = runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    log: (line) => lines.push(line),
  }));
  assert.equal(third, 1);
  assert.match(lines.join(''), /continuation-investigate/u);
  assert.deepEqual(calls, [[REPORT_FILE_B]]);
  const repaired = withRerunRequest(fixture.root, fixture.sha, 'fixed the race in b',
    () => runDecision(conePlan(), CONE_DECISION, runners(fixture, {
      runCone: sectionsRunner(fixture, calls), record: () => {},
    })));
  assert.equal(repaired, 0);
  assert.deepEqual(calls, [[REPORT_FILE_B], [REPORT_FILE_B]]);
  const report = composedReport(fixture);
  assert.deepEqual(report.continuation.rounds.map((round) => round.trigger),
    ['automatic', 'explicit']);
  const entry = executionReportProblems(report, {
    sha: fixture.sha, tree: fixture.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  }).qualification[0];
  assert.equal(entry.attempts.length, 3);
});

test('a continuation that is red again does not qualify: no receipt, the outstanding set stays', (t) => {
  const fixture = repositoryFixture(t);
  plantRetained(fixture, redExecutionReport({...fixture, red: [REPORT_FILE_B, REPORT_FILE_C]}));
  const lines = [];
  const status = runDecision(conePlan(), FULL_CORPUS_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, [], {red: [REPORT_FILE_B]}),
    writeScope: () => assert.fail('a red continuation proves nothing'),
    record: () => assert.fail('a red continuation records no receipt'),
    log: (line) => lines.push(line),
  }));
  assert.equal(status, 1);
  const report = composedReport(fixture);
  assert.ok(executionReportProblems(report, {
    sha: fixture.sha, tree: fixture.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  }).problems.length > 0);
  assert.throws(() => validatedExecution({
    proofId: CORPUS_FULL_PROOF, sha: fixture.sha, report, cwd: fixture.root,
  }));
  const lines2 = [];
  assert.equal(runDecision(conePlan(), FULL_CORPUS_DECISION, runners(fixture, {
    log: (line) => lines2.push(line),
  })), 1);
  assert.match(lines2.join(''), /continuation-investigate/u);
});

test('threshold: the explicit request is one invocation\'s, with pid, withdrawn on signal and ignored if owner pid died', async (t) => {
  const fixture = repositoryFixture(t, MANY);
  const stateOf = () => readJson(path.join(fixture.directory(), 'state.json'));
  assert.throws(() => withRerunRequest(fixture.root, fixture.sha, 'fixed b', () => 0),
    new RegExp(`continuation-request-refused: no retained evidence to re-run for ${fixture.sha}`, 'u'));
  const directory = plantRetained(fixture, redExecutionReport({...fixture, red: MANY,
    files: MANY}));
  for (const reason of ['', '   ']) {
    assert.throws(() => validateRerunRequest(fixture.root, fixture.sha, reason),
      /a request without a reason is no request/u);
  }
  assert.deepEqual(validateRerunRequest(fixture.root, fixture.sha, undefined), []);
  const seen = [];
  const loaded = withRerunRequest(fixture.root, fixture.sha, 'fixed b', () => {
    seen.push(stateOf().rerunRequest);
    return runDecision(conePlan(MANY), CONE_DECISION, runners(fixture, {
      waitForLoad: () => ({waitedMs: 120000, load: 99, skipped: false}),
    }));
  }, {now: 7});
  assert.equal(loaded, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].reason, 'fixed b');
  assert.equal(seen[0].at, 7);
  assert.equal(seen[0].pid, process.pid);
  assert.equal(seen[0].host, os.hostname());
  if (process.platform === 'linux') {
    assert.match(String(seen[0].pidStartTime), /^\d+$/u);
  }
  assert.equal(stateOf().rerunRequest, undefined);

  // Verif-3 Finding 4 (part 1): SIGTERM during child work withdraws the request cleanly!
  const readyFile = path.join(fixture.root, 'test-output', 'rerun-ready');
  fs.mkdirSync(path.dirname(readyFile), {recursive: true});
  const childScript = [
    'import {spawnSync} from \'node:child_process\';',
    'import fs from \'node:fs\';',
    `import {withRerunRequest} from ${JSON.stringify(RETENTION_MODULE)};`,
    `withRerunRequest(${JSON.stringify(fixture.root)}, ${JSON.stringify(fixture.sha)}, 'sigterm try', () => {`,
    `  fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');`,
    '  spawnSync(\'sleep\', [\'30\']);',
    '});',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
    cwd: fixture.root, stdio: 'ignore', detached: true,
  });
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(readyFile) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(fs.existsSync(readyFile), true, 'child entered withRerunRequest');
  assert.equal(stateOf().rerunRequest?.reason, 'sigterm try');
  process.kill(-child.pid, 'SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(stateOf().rerunRequest, undefined, 'SIGTERM withdrew the explicit request');

  // Verif-3 Finding 4 (part 2): even if killed by uncatchable SIGKILL, a
  // request whose owner PID is dead is ignored by the next invocation!
  const deadPid = child.pid;
  const staleState = stateOf();
  staleState.rerunRequest = {reason: 'sigkill stale', at: Date.now(), pid: deadPid};
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify(staleState));
  const lines = [];
  assert.equal(runDecision(conePlan(MANY), CONE_DECISION, runners(fixture, {
    log: (line) => lines.push(line),
  })), 1);
  assert.match(lines.join(''), /continuation-investigate/u,
    'dead-PID explicit request is ignored and runs nothing');
  assert.doesNotMatch(lines.join(''), /sigkill stale/u);

  // PID reuse / foreign host / EPERM hardening: even if PID is alive,
  // mismatched pidStartTime, foreign host, or PID 1 (EPERM) is ignored!
  for (const [label, forged] of [
    ['recycled pidStartTime', {
      reason: 'recycled pid', at: Date.now(), pid: process.pid, host: os.hostname(),
      pidStartTime: '999999999999',
    }],
    ['foreign host', {
      reason: 'foreign host', at: Date.now(), pid: process.pid, host: 'other-host.invalid',
    }],
    ['other-uid pid 1 (EPERM)', {
      reason: 'eperm pid 1', at: Date.now(), pid: 1, host: os.hostname(),
    }],
  ]) {
    const forgedState = stateOf();
    forgedState.rerunRequest = forged;
    fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify(forgedState));
    const out = [];
    assert.equal(runDecision(conePlan(MANY), CONE_DECISION, runners(fixture, {
      log: (line) => out.push(line),
    })), 1, label);
    assert.match(out.join(''), /continuation-investigate/u, `${label}: ignored`);
    assert.doesNotMatch(out.join(''), new RegExp(forged.reason, 'u'), `${label}: not applied`);
  }
});

for (const [unit, decision] of [['cone', CONE_DECISION], ['whole corpus', FULL_CORPUS_DECISION]]) {
  test(`a continued ${unit} whose runner exits 0 having settled less than it owed is red`, (t) => {
    const fixture = repositoryFixture(t);
    plantRetained(fixture, redExecutionReport({...fixture, red: [REPORT_FILE_B, REPORT_FILE_C]}));
    const calls = [];
    const lines = [];
    const status = runDecision(conePlan(), decision, runners(fixture, {
      runCone: (files, {env}) => {
        sectionsRunner(fixture, calls)([REPORT_FILE_B], {env});
        calls[calls.length - 1] = [...files];
        return 0;
      },
      writeScope: () => assert.fail('no proof scope for a refused continuation'),
      record: () => assert.fail('no receipt for a refused continuation'),
      log: (line) => lines.push(line),
    }));
    assert.deepEqual(calls, [[REPORT_FILE_B, REPORT_FILE_C]]);
    assert.equal(status, 1);
    assert.match(lines.join(''), /the continuation did not pass a continued file: test\/c\.test\.js/u);
    assert.ok(fs.existsSync(path.join(fixture.directory(), 'execution-report.json')));
  });
}

test('the retention key: one key for publish and check:daily; NODE_OPTIONS and untracked inputs bind it', (t) => {
  const fixture = repositoryFixture(t);
  const key = (env, root = fixture.root) => retentionDirectory(root, fixture.sha, fixture.files,
    {env});
  const daily = {...process.env};
  delete daily.LAGRANGE_RETRY_FAILED_ONCE;
  assert.equal(key({...daily, LAGRANGE_RETRY_FAILED_ONCE: '1'}), key(daily));
  assert.notEqual(key({...daily, NODE_OPTIONS: '--max-old-space-size=64'}), key(daily));
  const before = key(daily);
  for (const input of [IMPORT_GRAPH_PATH, MOVIELENS_DATA_RELATIVE_PATH]) {
    fs.mkdirSync(path.dirname(path.join(fixture.root, input)), {recursive: true});
    fs.writeFileSync(path.join(fixture.root, input), `${input}\n`);
    assert.notEqual(key(daily), before, `${input} is bound`);
    const envelope = describeEnvelope(fixture.root, daily);
    assert.equal(envelope.inputs[input], createHash('sha256').update(`${input}\n`).digest('hex'));
    fs.rmSync(path.join(fixture.root, input));
  }
  assert.equal(key(daily), before);
  assert.equal(describeEnvelope(fixture.root).host, os.hostname());
});

test('C: a unit cut short with more files outstanding than the bound resumes all of them automatically', (t) => {
  const fixture = repositoryFixture(t, MANY);
  plantRetained(fixture, null, {sections: [{
    kind: 'start', runId: 'killed', planned: MANY, argv: MANY,
    checkout: {head: fixture.sha, tree: fixture.tree, clean: true},
    envelope: describeEnvelope(fixture.root),
  }]});
  const calls = [];
  const status = runDecision(conePlan(MANY), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls),
  }));
  assert.equal(status, 0);
  assert.deepEqual(calls, [[...MANY].sort()]);
});

test('C: a re-run that was itself cut short is resumed, never read as a file that failed again', (t) => {
  const fixture = repositoryFixture(t);
  plantRetained(fixture, redExecutionReport(fixture), {
    sections: [{
      kind: 'start', runId: 'killed-rerun', planned: [REPORT_FILE_B], argv: [REPORT_FILE_B],
      checkout: {head: fixture.sha, tree: fixture.tree, clean: true},
      envelope: describeEnvelope(fixture.root),
    }],
  });
  const calls = [];
  const lines = [];
  const status = runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls), log: (line) => lines.push(line),
  }));
  assert.equal(status, 0, lines.join(''));
  assert.deepEqual(calls, [[REPORT_FILE_B]]);
  const report = composedReport(fixture);
  assert.deepEqual(executionReportProblems(report, {
    sha: fixture.sha, tree: fixture.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  }).problems, []);
  assert.deepEqual(report.runs.map((run) => run.runId), ['run-1', 'killed-rerun', 'cont-1']);
});

test('the real runner records a dirty checkout as not clean', (t) => {
  const fixture = repositoryFixture(t);
  fs.writeFileSync(path.join(fixture.root, 'test/real.test.js'),
    'import {test} from \'node:test\';\ntest(\'passes\', () => {});\n');
  fixture.git('add', '.');
  fixture.git('commit', '-q', '-m', 'a real test');
  const sha = fixture.git('rev-parse', 'HEAD');
  const checkoutOf = () => {
    const sections = path.join(fixture.root, 'test-output', `sections-${Date.now()}.ndjson`);
    const run = spawnSync(process.execPath, [RUNNER, '--jobs=1', 'test/real.test.js'], {
      cwd: fixture.root, encoding: UTF8,
      env: {...process.env, [EXECUTION_SECTIONS_ENV]: sections},
    });
    assert.equal(run.status, 0, run.stderr);
    return readExecutionRuns(sections)[0].checkout;
  };
  assert.deepEqual([checkoutOf().head, checkoutOf().clean], [sha, true]);
  fs.writeFileSync(path.join(fixture.root, REPORT_FILE_A), '// edited\n');
  assert.deepEqual([checkoutOf().head, checkoutOf().clean], [sha, false]);
});

test('a continuation round runs without the in-run retry, automatic and explicit alike', (t) => {
  const fixture = repositoryFixture(t);
  const exported = process.env[RETRY_FAILED_ONCE_ENV];
  process.env[RETRY_FAILED_ONCE_ENV] = RETRY_FAILED_ONCE_ENABLED;
  t.after(() => {
    if (exported === undefined) delete process.env[RETRY_FAILED_ONCE_ENV];
    else process.env[RETRY_FAILED_ONCE_ENV] = exported;
  });
  const switches = [];
  const runCone = (files, options) => {
    switches.push(options.env[RETRY_FAILED_ONCE_ENV] ?? null);
    return sectionsRunner(fixture, [], {red: [REPORT_FILE_B]})(files, options);
  };
  plantRetained(fixture, redExecutionReport(fixture));
  assert.equal(runDecision(conePlan(), CONE_DECISION, runners(fixture, {runCone})), 1);
  assert.equal(withRerunRequest(fixture.root, fixture.sha, 'repaired b', () =>
    runDecision(conePlan(), CONE_DECISION, runners(fixture, {runCone}))), 1);
  assert.deepEqual(switches, [null, null]);
});

test('a file whose in-run retry already failed is never re-run automatically', (t) => {
  const fixture = repositoryFixture(t);
  plantRetained(fixture, redExecutionReport({...fixture, retried: true}));
  const lines = [];
  assert.equal(runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    log: (line) => lines.push(line),
  })), 1);
  assert.match(lines.join(''), /continuation-investigate: .*spent its one automatic re-run/u);
  const calls = [];
  assert.equal(withRerunRequest(fixture.root, fixture.sha, 'repaired b', () =>
    runDecision(conePlan(), CONE_DECISION, runners(fixture, {
      runCone: sectionsRunner(fixture, calls),
    }))), 0);
  assert.deepEqual(calls, [[REPORT_FILE_B]]);
});

test('an automatic round whose runner retried a file anyway is refused, and the file asks for investigation', (t) => {
  const fixture = repositoryFixture(t);
  plantRetained(fixture, redExecutionReport(fixture));
  const calls = [];
  const retrying = (files, {env}) => {
    calls.push([...files]);
    const result = {...passingResult(REPORT_FILE_B), attempts: [
      {attempt: 1, ok: false, assertions: 2, reasons: [FIRST_FAILURE]},
      ...passingResult(REPORT_FILE_B).attempts.map((attempt) => ({...attempt, attempt: 2}))]};
    appendExecutionSection(env[EXECUTION_SECTIONS_ENV], {
      kind: SECTION_KIND.START, runId: 'retrying', planned: files, argv: files,
      checkout: {head: fixture.sha, tree: fixture.tree, clean: true},
    });
    appendExecutionSection(env[EXECUTION_SECTIONS_ENV], {
      kind: SECTION_KIND.END, runId: 'retrying', exitStatus: 0, results: [result],
    });
    return 0;
  };
  const lines = [];
  assert.equal(runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: retrying,
    writeScope: () => assert.fail('a pass past the budget proves nothing'),
    log: (line) => lines.push(line),
  })), 1);
  assert.match(lines.join(''), /spent its automatic re-run budget/u);
  assert.equal(runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    log: (line) => lines.push(line),
  })), 1);
  assert.match(lines.join(''), /continuation-investigate/u);
  assert.deepEqual(calls, [[REPORT_FILE_B]]);
});

// Verif-3 Finding 1: ANY failed non-test obligation (with OR without
// outstanding test files) refuses continuation (`obligation-outstanding`) and
// runs the unit whole!
for (const [label, mutate, expectedReason] of [
  ['a failed command naming no obligation', (report) => {
    delete report.commands[0].obligation;
  }, 'untyped-outcome'],
  ['a failed test execution whose runs failed nothing', (report) => {
    report.runs[0].results[1] = passingResult(REPORT_FILE_B);
  }, 'untyped-outcome'],
  ['a failed checkout-integrity obligation and no outstanding file', (report) => {
    report.runs[0].results[1] = passingResult(REPORT_FILE_B);
    Object.assign(report.runs[0], {exitStatus: 0});
    Object.assign(report.commands[0], {exitStatus: 0});
    report.commands.push({label: 'gate', argv: [], exitStatus: 1,
      obligation: 'checkout-integrity'});
  }, 'obligation-outstanding'],
  ['a failed checkout-integrity obligation alongside a failed test file (Finding 1)', (report) => {
    report.commands.push({label: 'gate', argv: [], exitStatus: 1,
      obligation: 'checkout-integrity'});
  }, 'obligation-outstanding'],
  ['a failed injection-links obligation alongside a failed test file (Finding 1)', (report) => {
    report.commands.push({label: 'gate', argv: [], exitStatus: 1,
      obligation: 'injection-links'});
  }, 'obligation-outstanding'],
  ['a failed static obligation alongside a failed test file (Finding 1)', (report) => {
    report.commands.push({label: 'static', argv: [], exitStatus: 1,
      obligation: 'static-check'});
  }, 'obligation-outstanding'],
]) {
  test(`${label}: the unit runs whole`, (t) => {
    const fixture = repositoryFixture(t);
    const report = redExecutionReport(fixture);
    mutate(report);
    plantRetained(fixture, report);
    const calls = [];
    const lines = [];
    assert.equal(runDecision(conePlan(), CONE_DECISION, runners(fixture, {
      runCone: sectionsRunner(fixture, calls), log: (line) => lines.push(line),
    })), 0);
    assert.deepEqual(calls, [[...CONE_FILES]]);
    assert.ok(lines.join('').includes(`continuation not used (${expectedReason})`),
      lines.join(''));
  });
}

test('a prepared exact checkout keys the commit\'s generated inputs, not the controller\'s copy', (t) => {
  const fixture = repositoryFixture(t);
  const key = (prepared) => retentionDirectory(fixture.root, fixture.sha, CONE_FILES,
    {prepared});
  const before = [key(true), key(false)];
  fs.mkdirSync(path.dirname(path.join(fixture.root, IMPORT_GRAPH_PATH)), {recursive: true});
  fs.writeFileSync(path.join(fixture.root, IMPORT_GRAPH_PATH), '{"another":"graph"}\n');
  assert.equal(key(true), before[0]);
  assert.notEqual(key(false), before[1]);
  fs.mkdirSync(path.dirname(path.join(fixture.root, MOVIELENS_DATA_RELATIVE_PATH)),
    {recursive: true});
  fs.writeFileSync(path.join(fixture.root, MOVIELENS_DATA_RELATIVE_PATH), '1\t2\t3\n');
  assert.notEqual(key(true), before[0]);
});

test('a failed round names only the files it left outstanding', (t) => {
  const fixture = repositoryFixture(t);
  plantRetained(fixture, redExecutionReport(fixture));
  const passing = sectionsRunner(fixture, []);
  const lines = [];
  assert.equal(runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: (files, options) => passing(files, options) || 1,
    log: (line) => lines.push(line),
  })), 1);
  assert.match(lines.join(''), /the authority refused the continued report/u);
  assert.doesNotMatch(lines.join(''), /failed again/u);
});

// ---- Bounded green cone evidence separation & invalidation ----

test('a passing cone deletes corpus-continuation and retains bounded green cone evidence', (t) => {
  const fixture = repositoryFixture(t);
  const greenDir = coneEvidenceDirectory(fixture.root, fixture.sha, fixture.files);
  assert.equal(path.basename(path.dirname(greenDir)), 'lagrange-cone-evidence');
  assert.equal(path.basename(greenDir), path.basename(fixture.directory()));

  // Seed 21 older green cone directories to verify pruning to RETENTION_KEEP = 20.
  const greenParent = path.dirname(greenDir);
  for (let index = 0; index < 21; index += 1) {
    const other = path.join(greenParent, index.toString(16).padStart(40, '0'));
    fs.mkdirSync(other, {recursive: true});
    fs.writeFileSync(path.join(other, 'state.json'), JSON.stringify({retainedAt: index + 1}));
  }

  const calls = [];
  assert.equal(runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, calls),
  })), 0);
  assert.equal(fs.existsSync(fixture.directory()), false,
    'lagrange-corpus-continuation directory is still removed on green cone');
  assert.equal(fs.existsSync(greenDir), true,
    'clean admitted cone writes green evidence under lagrange-cone-evidence');
  const state = readJson(path.join(greenDir, 'state.json'));
  const text = fs.readFileSync(path.join(greenDir, 'execution-report.json'), UTF8);
  assert.deepEqual(Object.keys(state).sort(), ['envelope', 'label', 'planned', 'reportDigest',
    'retainedAt', 'sha', 'tree']);
  assert.equal(state.sha, fixture.sha);
  assert.equal(state.tree, fixture.tree);
  assert.equal(state.reportDigest, createHash('sha256').update(text).digest('hex'));
  const kept = fs.readdirSync(greenParent);
  assert.equal(kept.length, 20, 'lagrange-cone-evidence is pruned to 20 newest entries');
  assert.ok(kept.includes(path.basename(greenDir)));
  assert.ok(!kept.includes('0'.repeat(40)));
});

test('full-corpus and dirty cone runs never write to lagrange-cone-evidence', (t) => {
  const fixture = repositoryFixture(t);
  const greenDir = coneEvidenceDirectory(fixture.root, fixture.sha, fixture.files);
  const greenParent = path.dirname(greenDir);

  assert.equal(runDecision(conePlan(), FULL_CORPUS_DECISION, runners(fixture, {
    runFull: wholeRunner(fixture, []),
  })), 0);
  assert.equal(fs.existsSync(greenParent), false, 'full-corpus never writes green cone evidence');

  // Uncommitted edit makes the checkout dirty -> cone must NOT retain green cone evidence.
  fs.writeFileSync(path.join(fixture.root, REPORT_FILE_A), '// dirty\n');
  assert.equal(runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, []),
  })), 0);
  assert.equal(fs.existsSync(greenDir), false, 'dirty passing cone never writes green evidence');
});

test('invalidateRetainedUnits moves aside matching entries in both retention and green cone dirs', (t) => {
  const fixture = repositoryFixture(t);
  const greenDir = coneEvidenceDirectory(fixture.root, fixture.sha, fixture.files);
  assert.equal(runDecision(conePlan(), CONE_DECISION, runners(fixture, {
    runCone: sectionsRunner(fixture, []),
  })), 0);
  assert.equal(fs.existsSync(greenDir), true);
  // Also plant a retained red directory for the same SHA.
  plantRetained(fixture, redExecutionReport(fixture));
  assert.equal(fs.existsSync(fixture.directory()), true);

  const moved = invalidateRetainedUnits(fixture.root, fixture.sha, {now: 12345});
  assert.equal(moved.length, 2, 'moves aside both corpus-continuation and cone-evidence entries');
  assert.equal(fs.existsSync(fixture.directory()), false);
  assert.equal(fs.existsSync(greenDir), false);
  assert.ok(moved.some((entry) => entry.includes('lagrange-corpus-continuation') &&
    path.basename(entry).startsWith(`replaced-${path.basename(fixture.directory())}-12345`)));
  assert.ok(moved.some((entry) => entry.includes('lagrange-cone-evidence') &&
    path.basename(entry).startsWith(`replaced-${path.basename(greenDir)}-12345`)));
});

// ---- Adversarial delta validation regressions (D1, D3) ----

function makeDeltaReportFixture({
  shaA, treeA, shaB, treeB, shaM, treeM, commands, runs, deltaContinuation,
}) {
  return buildExecutionReport({
    candidate: {sha: shaM, tree: treeM, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'delta-adversarial'},
    commands,
    planned: [...CONE_FILES],
    runs,
    deltaContinuation: {
      fromSha: shaB, fromTree: treeB,
      priorCommits: [{sha: shaA, tree: treeA}, {sha: shaB, tree: treeB}],
      of: '9'.repeat(64), changedPaths: [ORDINARY_SOURCE], invalidatedFiles: [REPORT_FILE_B],
      reusedFiles: [
        {file: REPORT_FILE_A, fromSha: shaA, fromTree: treeA, runId: 'run-A',
          dependencyDigest: '1'.repeat(64)},
        {file: REPORT_FILE_C, fromSha: shaB, fromTree: treeB, runId: 'run-B',
          dependencyDigest: '2'.repeat(64)},
      ],
      executedFiles: [REPORT_FILE_B],
      rounds: [{trigger: 'automatic', runs: ['run-M']}],
      ...deltaContinuation,
    },
  });
}

test('D1: validator refuses 2-parent conflicting reuse [run-A fail, run-B pass] under both policies', () => {
  const [shaA, treeA, shaB, treeB, shaM, treeM] = ['a', '1', 'b', '2', 'c', '3']
    .map((ch) => ch.repeat(40));
  const baseRuns = [
    {runId: 'run-A', checkout: {head: shaA, tree: treeA, clean: true}, complete: true,
      exitStatus: 1, planned: [...CONE_FILES],
      results: [passingResult(REPORT_FILE_A), passingResult(REPORT_FILE_B),
        failedResult(REPORT_FILE_C)]},
    {runId: 'run-B', checkout: {head: shaB, tree: treeB, clean: true}, complete: true,
      exitStatus: 0, planned: [...CONE_FILES],
      results: CONE_FILES.map((file) => passingResult(file))},
    {runId: 'run-M', checkout: {head: shaM, tree: treeM, clean: true}, complete: true,
      exitStatus: 0, planned: [REPORT_FILE_B], results: [passingResult(REPORT_FILE_B)]},
  ];
  const variants = [
    // Independent cone runs without mergeParents.
    makeDeltaReportFixture({
      shaA, treeA, shaB, treeB, shaM, treeM, runs: baseRuns,
      commands: [
        {label: 'cone', argv: [], exitStatus: 1, obligation: 'test-execution', runs: ['run-A']},
        {label: 'cone', argv: [], exitStatus: 0, obligation: 'test-execution', runs: ['run-B']},
        {label: 'delta-continuation', argv: [], exitStatus: 0, obligation: 'test-execution',
          runs: ['run-M']},
      ],
    }),
    // Diamond merge with mergeParents where run-B was itself a delta-continuation.
    makeDeltaReportFixture({
      shaA, treeA, shaB, treeB, shaM, treeM, runs: baseRuns,
      commands: [
        {label: 'cone', argv: [], exitStatus: 1, obligation: 'test-execution', runs: ['run-A']},
        {label: 'delta-continuation', argv: [], exitStatus: 0, obligation: 'test-execution',
          runs: ['run-B']},
        {label: 'delta-continuation', argv: [], exitStatus: 0, obligation: 'test-execution',
          runs: ['run-M']},
      ],
      deltaContinuation: {mergeParents: [shaA, shaB]},
    }),
  ];
  for (const report of variants) {
    for (const retryPolicy of [RETRY_POLICY.REFUSE, RETRY_POLICY.ADMIT_QUALIFIED]) {
      const checked = executionReportProblems(report, {
        sha: shaM, tree: treeM, retryPolicy, allowDelta: true,
      });
      assert.ok(checked.problems.some((problem) =>
        problem.detail.includes(`cannot prove prior pass for reused file: ${REPORT_FILE_C}`)),
      `must refuse conflicting reuse under ${retryPolicy}: ${JSON.stringify(checked.problems)}`);
    }
  }
});

test('D1: validator refuses reordered [run-C2 (shaB, fail), run-C1 (shaA, pass)] cross-commit reuse', () => {
  const [shaA, treeA, shaB, treeB, shaM, treeM] = ['a', '1', 'b', '2', 'c', '3']
    .map((ch) => ch.repeat(40));
  for (const c1Label of ['cone', 'delta-continuation']) {
    const report = makeDeltaReportFixture({
      shaA, treeA, shaB, treeB, shaM, treeM,
      commands: [
        {label: 'delta-continuation', argv: [], exitStatus: 1, obligation: 'test-execution',
          runs: ['run-C2']},
        {label: c1Label, argv: [], exitStatus: 0, obligation: 'test-execution', runs: ['run-C1']},
        {label: 'delta-continuation', argv: [], exitStatus: 0, obligation: 'test-execution',
          runs: ['run-M']},
      ],
      runs: [
        {runId: 'run-C2', checkout: {head: shaB, tree: treeB, clean: true}, complete: true,
          exitStatus: 1, planned: [...CONE_FILES],
          results: [passingResult(REPORT_FILE_A), passingResult(REPORT_FILE_B),
            failedResult(REPORT_FILE_C)]},
        {runId: 'run-C1', checkout: {head: shaA, tree: treeA, clean: true}, complete: true,
          exitStatus: 0, planned: [...CONE_FILES],
          results: CONE_FILES.map((file) => passingResult(file))},
        {runId: 'run-M', checkout: {head: shaM, tree: treeM, clean: true}, complete: true,
          exitStatus: 0, planned: [REPORT_FILE_B], results: [passingResult(REPORT_FILE_B)]},
      ],
      deltaContinuation: {
        fromSha: shaB, fromTree: treeB,
        reusedFiles: [
          {file: REPORT_FILE_A, fromSha: shaA, fromTree: treeA, runId: 'run-C1',
            dependencyDigest: '1'.repeat(64)},
          {file: REPORT_FILE_C, fromSha: shaA, fromTree: treeA, runId: 'run-C1',
            dependencyDigest: '2'.repeat(64)},
        ],
      },
    });
    for (const retryPolicy of [RETRY_POLICY.REFUSE, RETRY_POLICY.ADMIT_QUALIFIED]) {
      const checked = executionReportProblems(report, {
        sha: shaM, tree: treeM, retryPolicy, allowDelta: true,
      });
      assert.ok(checked.problems.some((problem) =>
        problem.detail.includes(`cannot prove prior pass for reused file: ${REPORT_FILE_C}`)),
      `must refuse reordered reuse (${c1Label}/${retryPolicy}): ${JSON.stringify(checked.problems)}`);
    }
  }
});

test('D3: same-commit [F]->[P] retry on C1 consumes automatic budget and blocks C2 automatic retry', () => {
  const [sha1, tree1, sha2, tree2] = ['a', '1', 'b', '2'].map((ch) => ch.repeat(40));
  const buildReport = (round) => buildExecutionReport({
    candidate: {sha: sha2, tree: tree2, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'delta-budget'},
    commands: [
      {label: 'cone', argv: [], exitStatus: 1, obligation: 'test-execution', runs: ['r1']},
      {label: 'continuation', argv: [], exitStatus: 0, obligation: 'test-execution', runs: ['r2']},
      {label: 'delta-continuation', argv: [], exitStatus: 0, obligation: 'test-execution',
        runs: ['r3']},
    ],
    planned: [...CONE_FILES],
    runs: [
      {runId: 'r1', checkout: {head: sha1, tree: tree1, clean: true}, complete: true, exitStatus: 1,
        argv: [...CONE_FILES], planned: [...CONE_FILES],
        results: [failedResult(REPORT_FILE_A), passingResult(REPORT_FILE_B),
          passingResult(REPORT_FILE_C)]},
      {runId: 'r2', checkout: {head: sha1, tree: tree1, clean: true}, complete: true, exitStatus: 0,
        argv: [REPORT_FILE_A], planned: [REPORT_FILE_A], results: [passingResult(REPORT_FILE_A)]},
      {runId: 'r3', checkout: {head: sha2, tree: tree2, clean: true}, complete: true, exitStatus: 0,
        argv: [REPORT_FILE_A], planned: [REPORT_FILE_A], results: [passingResult(REPORT_FILE_A)]},
    ],
    deltaContinuation: {
      fromSha: sha1, fromTree: tree1, priorCommits: [{sha: sha1, tree: tree1}],
      of: '9'.repeat(64), changedPaths: [ORDINARY_SOURCE], invalidatedFiles: [],
      reusedFiles: [
        {file: REPORT_FILE_B, fromSha: sha1, fromTree: tree1, runId: 'r1',
          dependencyDigest: '1'.repeat(64)},
        {file: REPORT_FILE_C, fromSha: sha1, fromTree: tree1, runId: 'r1',
          dependencyDigest: '2'.repeat(64)},
      ],
      executedFiles: [REPORT_FILE_A],
      rounds: [round],
    },
  });

  const automatic = executionReportProblems(buildReport({trigger: 'automatic', runs: ['r3']}), {
    sha: sha2, tree: tree2, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
  });
  assert.ok(automatic.problems.some((problem) =>
    problem.detail.includes(`spent its automatic re-run budget: ${REPORT_FILE_A}`)),
  `expected automatic budget refusal, got: ${JSON.stringify(automatic.problems)}`);

  // Positive control: explicit human-reasoned round is still admitted.
  const explicit = executionReportProblems(
    buildReport({trigger: 'explicit', reason: 'verified race fix', runs: ['r3']}), {
      sha: sha2, tree: tree2, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
    });
  assert.deepEqual(explicit.problems, []);
});

test('Finding 2: interrupted seed never disappears across delta planning, reuse, validation, ' +
  'continuationPlan, and independent per-seed retry budgets', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-seed-preservation-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execGit(args, {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  }).trim();
  const write = (rel, body) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), {recursive: true});
    fs.writeFileSync(abs, body, UTF8);
  };
  const fileA = 'test/query/a.test.js';
  const fileB = 'test/raft/b.test.js';
  const seal = {
    schemaVersion: 1, importGraphSchemaVersion: 1,
    sourceDigest: '1'.repeat(64), producerInputDigest: '2'.repeat(64),
    resolverStateDigest: '3'.repeat(64), snapshotDigest: '4'.repeat(64),
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  write('.gitignore', 'test-output/\n.tap/\n');
  write('package.json', JSON.stringify({type: 'module', scripts: {'test:all': 'true'}}));
  write('src/query/a.js', 'export const a = 1;\n');
  write('src/raft/b.js', 'export const b = 1;\n');
  write('src/sentinel/a.js', 'export const sa = 1;\n');
  write('src/sentinel/b.js', 'export const sb = 1;\n');
  write(SENTINEL_TEST, '// sentinel\n');
  const spineTest = 'test/utils/spine.test.js';
  write(spineTest, '// spine\n');
  write(fileA, 'import "../../src/query/a.js";\n');
  write(fileB, 'import "../../src/raft/b.js";\n');
  write('test/shards/subsystem-classes.json', JSON.stringify({
    schemaVersion: 1, observations: {},
    classes: {
      [fileA]: 'query-sql', [fileB]: 'storage-raft',
      [spineTest]: 'runtime-primitives', [SENTINEL_TEST]: 'test-infrastructure',
    },
  }));
  write('test/shards/convergence-probes.txt', '\n');
  write('test/shards/primary-classes.json', `${JSON.stringify(buildPrimaryManifest(root))}\n`);
  write('test/shards/safety-spine.json', JSON.stringify({tests: [spineTest]}));
  write('test/shards/impact-contracts.json', `${JSON.stringify(SENTINEL_REGISTRY)}\n`);
  write('test/manifests/developer-smoke-proof-manifest.json', JSON.stringify({
    commands: [{id: 'smoke', executable: 'npx', argv: ['tap', fileA]}],
  }));
  write('test/shards/impact-graph-seal.json', JSON.stringify(seal));
  write(IMPORT_GRAPH_PATH, JSON.stringify({
    ...seal, importers: {'src/query/a.js': [fileA], 'src/raft/b.js': [fileB]},
  }));
  git('add', '-A');
  git('commit', '-qm', 'base');
  const sha1 = git('rev-parse', 'HEAD');
  const tree1 = git('rev-parse', 'HEAD^{tree}');
  write('src/raft/b.js', 'export const b = 2;\n');
  git('add', '-A');
  git('commit', '-qm', 'change b');
  const sha2 = git('rev-parse', 'HEAD');
  const tree2 = git('rev-parse', 'HEAD^{tree}');

  const seedRun = (runId, head, tree, seed, complete, passed, attempts) => ({
    runId, checkout: {head, tree, clean: true}, complete,
    exitStatus: complete ? (passed ? 0 : 1) : null,
    argv: [`--seed=${seed}`, fileA], planned: [fileA],
    ...(complete ? {
      results: passed === null ? [] : [{
        ...(passed ? passingResult(fileA) : failedResult(fileA)),
        ...(attempts ? {attempts} : {}),
        invocation: buildInvocationIdentity({candidateSha: head, file: fileA, seed}),
      }],
    } : {settled: []}),
  });
  const bRun = (runId, head, tree) => ({
    runId, checkout: {head, tree, clean: true}, complete: true, exitStatus: 0,
    argv: [fileB], planned: [fileB],
    results: [{
      ...passingResult(fileB),
      invocation: buildInvocationIdentity({candidateSha: head, file: fileB}),
    }],
  });
  const makePriorReport = (r1Complete, seed2Attempts) => buildExecutionReport({
    candidate: {sha: sha1, tree: tree1, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'seed-preserve'},
    commands: [
      {label: 'cone', argv: ['node'], exitStatus: 1, obligation: 'test-execution',
        runs: ['r1', 'r2', 'r3']},
    ],
    planned: [fileA, fileA, fileB],
    runs: [
      seedRun('r1', sha1, tree1, 1, r1Complete, null),
      seedRun('r2', sha1, tree1, 2, true, true, seed2Attempts),
      bRun('r3', sha1, tree1),
    ],
  });

  // 1. Planning: interrupted seed=1 (AND omitted-in-completed-run seed=1) stays required
  //    even when seed=2 passes on the same unchanged file.
  for (const r1Complete of [false, true]) {
    const prior = makePriorReport(r1Complete);
    const verdict = evaluateCandidateDelta({
      root, priorReport: prior, priorSha: sha1, priorTree: tree1, toSha: sha2,
      planned: [fileA, fileB], continuationOwners: [],
    });
    assert.equal(verdict.outcome, 'continue',
      `expected continue for r1Complete=${r1Complete}: ${JSON.stringify(verdict)}`);
    assert.deepEqual(verdict.files, [fileA, fileB]);
    assert.deepEqual(verdict.failed, [fileA]);
    assert.equal(verdict.reusedFiles.length, 1);
    assert.equal(verdict.reusedFiles[0].file, fileA);
    assert.equal(verdict.reusedFiles[0].invocation?.seed, '2');
    assert.deepEqual(
      verdict.executedInvocations.map((i) => ({file: i.file, seed: i.seed})),
      [{file: fileA, seed: '1'}, {file: fileB, seed: null}],
    );
  }

  // 2. Admission: valid recovery executes seed=1 + B and reuses seed=2 (planned=3, executed=3).
  const priorInterrupted = makePriorReport(false, [
    {attempt: 1, ok: false, assertions: 0, status: null, signal: 'SIGTERM',
      failureClass: 'infra_interruption', reasons: ['worker interrupted before verdict']},
    {attempt: 2, ok: true, assertions: 4, status: 0, reasons: []},
  ]);
  const plannedDelta = evaluateCandidateDelta({
    root, priorReport: priorInterrupted, priorSha: sha1, priorTree: tree1, toSha: sha2,
    planned: [fileA, fileA, fileB], continuationOwners: [],
  });
  // Seed 2 spent an in-run retry, but seed 1 has independent retry budget -> still 'continue'.
  assert.equal(plannedDelta.outcome, 'continue');
  assert.deepEqual(plannedDelta.spent, []);

  const deltaContinued = {
    report: priorInterrupted, round: {trigger: 'automatic'},
    fromSha: sha1, fromTree: tree1, of: 'd'.repeat(64),
    changedPaths: plannedDelta.changedPaths, invalidatedFiles: plannedDelta.invalidatedFiles,
    reusedFiles: plannedDelta.reusedFiles, executedFiles: plannedDelta.files,
    executedInvocations: plannedDelta.executedInvocations,
    planned: [fileA, fileA, fileB],
  };
  const composedInput = deltaContinuedReportInput({
    candidate: {sha: sha2, tree: tree2, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'seed-preserve'},
    commands: [{label: 'cone', argv: ['node'], exitStatus: 0, obligation: 'test-execution',
      runs: ['d1', 'd2']}],
    planned: [fileA, fileB],
    runs: [seedRun('d1', sha2, tree2, 1, true, true), bRun('d2', sha2, tree2)],
  }, deltaContinued, sha2);
  const validReport = buildExecutionReport(composedInput);
  const opts = {
    sha: sha2, tree: tree2, allowDelta: true, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  };
  const okCheck = executionReportProblems(validReport, opts);
  assert.deepEqual(okCheck.problems, []);
  assert.equal(okCheck.summary.planned, 3);
  assert.equal(okCheck.summary.executed, 3);

  // 3. Adversarial: dropping interrupted seed=1, executing wrong seed=2, or untyped reuse fail.
  const droppedSeed1 = structuredClone(validReport);
  droppedSeed1.runs = droppedSeed1.runs.filter((r) => r.runId !== 'd1');
  droppedSeed1.deltaContinuation.executedFiles = [fileB];
  droppedSeed1.deltaContinuation.executedInvocations = [
    {file: fileB, stage: 'test', purpose: 'verification', seed: null, repetition: 1,
      parameters: []},
  ];
  droppedSeed1.deltaContinuation.rounds = [{trigger: 'automatic', runs: ['d2']}];
  const droppedCheck = executionReportProblems(droppedSeed1, opts);
  assert.ok(droppedCheck.problems.some((p) => p.detail.includes('seed=1')),
    `dropped interrupted seed=1 must be rejected: ${JSON.stringify(droppedCheck.problems)}`);

  const wrongSeed = structuredClone(validReport);
  wrongSeed.runs = wrongSeed.runs.map((r) =>
    (r.runId === 'd1' ? seedRun('d1', sha2, tree2, 2, true, true) : r));
  const wrongSeedCheck = executionReportProblems(wrongSeed, opts);
  assert.ok(wrongSeedCheck.problems.length > 0,
    'executing seed=2 instead of interrupted seed=1 must be refused');

  const untypedReuse = structuredClone(validReport);
  delete untypedReuse.deltaContinuation.reusedFiles[0].invocation;
  const untypedCheck = executionReportProblems(untypedReuse, opts);
  assert.ok(untypedCheck.problems.some((p) => p.detail.includes('multi-invocation')),
    `untyped reuse on multi-seed file must be refused: ${JSON.stringify(untypedCheck.problems)}`);

  // 4. In-progress delta continuationPlan: interrupted seed=1 in deltaRuns stays outstanding.
  const inProgressDelta = structuredClone(validReport);
  inProgressDelta.commands[1].exitStatus = 1;
  inProgressDelta.runs = inProgressDelta.runs.map((r) =>
    (r.runId === 'd1' ? seedRun('d1', sha2, tree2, 1, false, null) : r));
  const resume = continuationPlan(inProgressDelta, {
    sha: sha2, tree: tree2, planned: inProgressDelta.planned, allowDelta: true,
  });
  assert.equal(resume.outcome, 'continue',
    `interrupted seed=1 in deltaRuns must stay outstanding: ${JSON.stringify(resume)}`);
  assert.deepEqual(resume.interrupted, [fileA]);
  assert.ok(resume.invocations.some((id) => id.file === fileA && id.seed === '1'));
});
