/**
 * Proves the remote-shard LAGRANGE_EXECUTION_REPORT relay in scripts/lab/probe.js:
 * - Placed remote shards write start/end execution sections inside their
 *   detached worktree at HEAD and relay them back into the controller's
 *   LAGRANGE_EXECUTION_REPORT file cleanly (passing executionReportProblems
 *   with zero planned-file-not-executed or run-other-checkout problems).
 * - Unset LAGRANGE_EXECUTION_REPORT is a clean no-op with zero relay noise.
 * - Malformed or truncated remote section lines are dropped safely and never
 *   fabricate a passing section.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {PROOF_CHECKOUT_GENERATORS} from '../../scripts/checks/proof-checkout-preparation.js';
import {
  EXECUTION_REPORT_CONFLICT_ERROR,
  createLiveExecutionReportRelay,
} from '../../scripts/lab/placement-execution-report-relay.js';
import {
  PLACEMENT_EXECUTION_REPORT_PREFIX,
  PLACEMENT_MIN_PLAN_MS,
  placementScript,
  relayExecutionReportLines,
  runLabTest,
  runPlacedTestFiles,
  startRemoteShard,
} from '../../scripts/lab/probe.js';
import {
  EXECUTION_PROBLEM,
  EXECUTION_SECTIONS_ENV,
  SECTION_KIND,
  buildExecutionReport,
  describeCheckout,
  executionReportProblems,
  openExecutionSections,
  readExecutionRuns,
} from '../../scripts/test-execution-report.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MINUTE = 60_000;
const FIXTURE_HOLDER = Object.freeze({purpose: 'relay-proof', expectedMs: 2 * MINUTE});
const REMOTE_PASS_TEST = 'test/address/address-round-trip.property.test.js';
const IMPORT_GRAPH_PRODUCER = PROOF_CHECKOUT_GENERATORS[0].producer;
const PRODUCER_STUB = 'process.exit(0);\n';
const CANDIDATE_ENTRYPOINTS = Object.freeze([
  'scripts/lab/harnessd.js',
  'scripts/lab/probe.js',
  'scripts/lab/placement-worker.js',
  'scripts/lab/placement-subreaper.py',
  'scripts/run-test-files.js',
  'scripts/run-classified-test-files.js',
]);
const RELATIVE_IMPORT_SPECIFIER =
  /(?:(?:from|import)\s+|import\s*\(\s*)['"](\.\.?\/[^'"]+)['"]/gu;
const JS_MODULE_EXTENSIONS = Object.freeze(['.js', '.mjs']);

function collectCandidateClosure(entrypoints) {
  const seen = new Set();
  const queue = [...entrypoints];
  while (queue.length > 0) {
    const relative = queue.shift();
    if (seen.has(relative)) continue;
    seen.add(relative);
    if (!JS_MODULE_EXTENSIONS.some((ext) => relative.endsWith(ext))) continue;
    const absolute = path.join(REPO_ROOT, relative);
    const source = fs.readFileSync(absolute, 'utf8');
    for (const match of source.matchAll(RELATIVE_IMPORT_SPECIFIER)) {
      const targetAbsolute = path.resolve(path.dirname(absolute), match[1]);
      if (!fs.existsSync(targetAbsolute)) {
        throw new Error(`unresolved relative import ${match[1]} from ${relative}`);
      }
      const targetRelative = path.relative(REPO_ROOT, targetAbsolute).split(path.sep).join('/');
      if (!seen.has(targetRelative)) queue.push(targetRelative);
    }
  }
  return [...seen].sort();
}

function git(cwd, ...args) {
  const result = spawnGit(args, {cwd, encoding: 'utf8', env: gitProcessEnvironment()});
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function createRelayFixture(t) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-exec-report-relay-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const controller = path.join(scratch, 'controller');
  const remoteNode = path.join(scratch, 'remote');
  const labLockDir = path.join(scratch, 'lab-locks');
  fs.mkdirSync(labLockDir, {recursive: true});

  git(scratch, 'clone', '-q', '--shared', REPO_ROOT, remoteNode);
  git(scratch, 'clone', '-q', '--shared', REPO_ROOT, controller);
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(remoteNode, 'node_modules'));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(controller, 'node_modules'));
  const basis = git(remoteNode, 'rev-parse', 'HEAD');

  // Copy the working-tree relay entrypoints and their full transitive local
  // import closure into the controller commit so the test exercises the exact
  // candidate (including newly added modules such as placement-timing.js)
  // before it is committed.
  const candidateFiles = collectCandidateClosure(CANDIDATE_ENTRYPOINTS);
  for (const relative of candidateFiles) {
    const destination = path.join(controller, relative);
    fs.mkdirSync(path.dirname(destination), {recursive: true});
    fs.copyFileSync(path.join(REPO_ROOT, relative), destination);
  }
  fs.writeFileSync(path.join(controller, IMPORT_GRAPH_PRODUCER), PRODUCER_STUB);
  git(controller, 'config', 'user.email', 'relay-test@example.invalid');
  git(controller, 'config', 'user.name', 'Relay Test');
  git(controller, 'add', ...candidateFiles);
  git(controller, 'commit', '-qam', 'relay candidate');
  const sha = git(controller, 'rev-parse', 'HEAD');
  const tree = git(controller, 'rev-parse', `${sha}^{tree}`);

  const env = gitProcessEnvironment();
  delete env.NODE_TEST_CONTEXT;
  delete env[EXECUTION_SECTIONS_ENV];
  delete env.LAGRANGE_PLACEMENT;
  delete env.LAGRANGE_PLACEMENT_FILES;
  delete env.LAGRANGE_PLACEMENT_COMMIT;
  env.LAB_LOCK_DIR = labLockDir;

  const machine = {
    name: 'worker-a',
    sshTarget: null,
    repoPath: remoteNode,
    repoHead: basis,
    nodeMajor: '',
    factor: 1,
    speed: 1,
    cores: 4,
    memKiB: 16 * 1024 * 1024,
    tier: 0,
    gaps: new Set(),
    gapsKey: 'worker-a',
  };
  return {scratch, controller, remoteNode, env, machine, sha, tree, basis};
}

test('placed remote shard relays start and end sections under LAGRANGE_EXECUTION_REPORT ' +
  'and passes executionReportProblems cleanly', async (t) => {
  const {scratch, controller, env, machine, sha, tree, basis} = createRelayFixture(t);
  const sectionsFile = openExecutionSections(path.join(scratch, 'controller-sections.ndjson'));
  const relayedLines = [];
  const placedEnv = {...env, [EXECUTION_SECTIONS_ENV]: sectionsFile};

  const status = await runPlacedTestFiles([REMOTE_PASS_TEST], {
    env: placedEnv,
    write: (line) => relayedLines.push(line),
    planCosts: (files) => files.map((file) => ({
      file, ms: PLACEMENT_MIN_PLAN_MS, jobs: 1, lane: 'ordinary',
    })),
    runLocal: () => {
      throw new Error('expected remote placement, not local fallback');
    },
    runLocalChild: () => {
      throw new Error('expected remote placement for single file');
    },
    lastGreen: () => true,
    commitAt: () => sha,
    checkBase: () => basis,
    discover: async () => ({
      machines: [machine],
      record: async () => {},
    }),
    controllerHeadroom: () => ({fit: false, reason: 'force-remote'}),
    runRemote: (shard, options) => startRemoteShard(shard, {
      ...options,
      root: controller,
      env: placedEnv,
    }),
  });

  assert.equal(status, 0, relayedLines.join('\n'));
  assert.equal(
    relayedLines.some((line) => line.includes(PLACEMENT_EXECUTION_REPORT_PREFIX)),
    false,
    'raw execution-report relay prefix lines must not leak into stdout',
  );

  const runs = readExecutionRuns(sectionsFile);
  assert.equal(runs.length, 1, 'controller sections file received one complete remote run');
  assert.equal(runs[0].complete, true, 'both start and end sections were relayed');
  assert.equal(runs[0].checkout?.head, sha);
  assert.equal(runs[0].checkout?.clean, true);
  assert.equal(runs[0].results.length, 1);
  assert.equal(runs[0].results[0].file, REMOTE_PASS_TEST);
  assert.equal(runs[0].results[0].ok, true);
  assert.ok(runs[0].results[0].assertions > 0);

  const checkout = describeCheckout(controller);
  const report = buildExecutionReport({
    candidate: {sha: checkout.head, tree: checkout.tree, clean: checkout.clean},
    producer: {kind: 'relay-test', id: 'test-1'},
    commands: [{label: 'placed-unit', exitStatus: 0}],
    planned: [REMOTE_PASS_TEST],
    runs,
  });
  const validation = executionReportProblems(report, {sha, tree});
  assert.deepEqual(validation.problems, [],
    'relayed remote execution report passes authority validation with zero problems');
  assert.equal(validation.summary.executed, 1);
  assert.equal(validation.summary.planned, 1);
});

test('relayExecutionReportLines accepts valid SECTION_KIND.FILE sections (including retry ' +
  'attempts) and drops malformed file sections safely', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-exec-report-file-relay-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const sectionsFile = openExecutionSections(path.join(scratch, 'sections.ndjson'));
  const sha = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const runId = 'remote-run-interrupted-retry';
  const start = {
    kind: SECTION_KIND.START,
    runId,
    checkout: {head: sha, tree, clean: true},
    planned: ['test/a.test.js', 'test/b.test.js', 'test/c.test.js'],
  };
  const passA = {
    kind: SECTION_KIND.FILE,
    runId,
    result: {file: 'test/a.test.js', ok: true, assertions: 2,
      attempts: [{attempt: 1, ok: true, assertions: 2, reasons: []}]},
  };
  const failB1 = {
    kind: SECTION_KIND.FILE,
    runId,
    result: {file: 'test/b.test.js', ok: false, assertions: 1,
      attempts: [{attempt: 1, ok: false, assertions: 1, reasons: ['fail 1']}]},
  };
  const failB2 = {
    kind: SECTION_KIND.FILE,
    runId,
    result: {file: 'test/b.test.js', ok: false, assertions: 1,
      attempts: [
        {attempt: 1, ok: false, assertions: 1, reasons: ['fail 1']},
        {attempt: 2, ok: false, assertions: 1, reasons: ['fail 2']},
      ]},
  };
  const lines = [
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(start)}`,
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(passA)}`,
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(failB1)}`,
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(failB2)}`,
    // Malformed FILE sections must be dropped safely:
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify({kind: SECTION_KIND.FILE, runId})}`,
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify({
      kind: SECTION_KIND.FILE, runId, result: {file: '', ok: true, attempts: [{}]},
    })}`,
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify({
      kind: SECTION_KIND.FILE, runId, result: {file: 'test/c.test.js', ok: 'yes', attempts: [{}]},
    })}`,
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify({
      kind: SECTION_KIND.FILE, runId, result: {file: 'test/c.test.js', ok: true, attempts: []},
    })}`,
  ];
  const appended = relayExecutionReportLines(lines, sectionsFile);
  assert.equal(appended, 4, 'start + 3 valid file sections accepted; 4 malformed dropped');
  const [run] = readExecutionRuns(sectionsFile);
  assert.equal(run.complete, false, 'truncated remote shard has no end section');
  assert.equal(run.settled.length, 2, 'retry file section upserted in place without duplication');
  const settledB = run.settled.find((entry) => entry.file === 'test/b.test.js');
  assert.equal(settledB.ok, false);
  assert.equal(settledB.attempts.length, 2, 'spent retry budget preserved across remote relay');
});

test('unset LAGRANGE_EXECUTION_REPORT is a clean no-op with zero relay lines', async (t) => {
  const {controller, env, machine, sha, basis} = createRelayFixture(t);
  const started = startRemoteShard(
    {machine, files: [REMOTE_PASS_TEST]},
    {sha, deadlineMs: 5 * MINUTE, root: controller, env, holder: FIXTURE_HOLDER,
      forward: {checkBase: basis}},
  );
  const outcome = await started.done;
  assert.equal(outcome.status, 0, outcome.log + outcome.errors);
  assert.equal(
    outcome.log.includes(PLACEMENT_EXECUTION_REPORT_PREFIX),
    false,
    'no execution report relay lines emitted when LAGRANGE_EXECUTION_REPORT is unset',
  );
});

test('malformed and truncated remote execution sections are ignored safely and never ' +
  'fabricate a passing run', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-exec-report-malformed-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const sectionsFile = openExecutionSections(path.join(scratch, 'sections.ndjson'));
  const sha = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const validStart = {
    kind: SECTION_KIND.START,
    runId: 'remote-run-truncated',
    checkout: {head: sha, tree, clean: true},
    planned: [REMOTE_PASS_TEST],
  };

  const lines = [
    'ordinary log line',
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(validStart)}`,
    // Truncated JSON end section (e.g., dropped SSH connection mid-line)
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}{"kind":"end","runId":"remote-run-truncated","exitSt`,
    // Invalid JSON
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}not-json`,
    // Missing required fields for end section (no exitStatus / results)
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify({kind: 'end', runId: 'remote-run-truncated'})}`,
    // Unknown section kind
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify({kind: 'bogus', runId: 'remote-run-truncated'})}`,
    // Non-object payload
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}["array"]`,
  ];

  const appended = relayExecutionReportLines(lines, sectionsFile);
  assert.equal(appended, 1, 'only the valid start section is appended');

  const runs = readExecutionRuns(sectionsFile);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].complete, false, 'truncated end section never becomes a complete run');

  const report = buildExecutionReport({
    candidate: {sha, tree, clean: true},
    producer: {kind: 'relay-test', id: 'malformed-1'},
    commands: [{label: 'placed', exitStatus: 0}],
    planned: [REMOTE_PASS_TEST],
    runs,
  });
  const validation = executionReportProblems(report, {sha, tree});
  const problemCodes = validation.problems.map((entry) => entry.code);
  assert.ok(problemCodes.includes(EXECUTION_PROBLEM.RUN_TRUNCATED),
    'authority flags truncated run');
  assert.ok(problemCodes.includes(EXECUTION_PROBLEM.PLANNED_FILE_NOT_EXECUTED),
    'authority refuses to count truncated remote file as executed');
});

async function invokeRemoteLabTestFixture({basis, controller, labEnv, machine, sha}) {
  const written = [];
  const status = await runLabTest({
    plan: [{resourceClass: 'ordinary', files: [REMOTE_PASS_TEST]}],
    costs: [{file: REMOTE_PASS_TEST, ms: 5000, jobs: 1}],
    commit: {sha, gitRoot: controller, release: () => {}},
    checkBase: basis,
    on: machine.name,
    root: controller,
    env: labEnv,
    write: (line) => written.push(line),
  }, {
    discover: async () => ({fleet: [{machine}], machines: [machine], held: []}),
    runRemote: (shard, options) => startRemoteShard(shard, {
      ...options,
      root: controller,
      env: labEnv,
    }),
    runLocalChild: () => {
      throw new Error('expected remote machine run');
    },
    commitAt: () => sha,
  });
  return {status, written};
}

test('runLabTest relays remote execution sections and strips relay frames from output',
  async (t) => {
    const {scratch, controller, env, machine, sha, tree, basis} = createRelayFixture(t);
    const sectionsFile = openExecutionSections(path.join(scratch, 'lab-test-sections.ndjson'));
    const labEnv = {...env, [EXECUTION_SECTIONS_ENV]: sectionsFile};
    const {status, written} = await invokeRemoteLabTestFixture({
      basis, controller, labEnv, machine, sha,
    });

    assert.equal(status, 0, written.join('\n'));
    assert.equal(
      written.some((line) => line.includes(PLACEMENT_EXECUTION_REPORT_PREFIX)),
      false,
      'runLabTest suppresses raw relay prefix lines from streamed stdout',
    );
    const runs = readExecutionRuns(sectionsFile);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].complete, true);
    const report = buildExecutionReport({
      candidate: {sha, tree, clean: true},
      producer: {kind: 'lab-test', id: 'lab-1'},
      commands: [{label: 'lab-test', exitStatus: 0}],
      planned: [REMOTE_PASS_TEST],
      runs,
    });
    assert.deepEqual(executionReportProblems(report, {sha, tree}).problems, []);
  });

test('runLabTest resolves relative LAGRANGE_EXECUTION_REPORT against root and starts relay on a ' +
  'fresh line', async (t) => {
  const {controller, env, machine, sha, tree, basis} = createRelayFixture(t);
  const relativeSectionsPath = 'test-output/reports/relative-lab-sections.ndjson';
  const resolvedSectionsFile = openExecutionSections(path.join(controller, relativeSectionsPath));
  const labEnv = {...env, [EXECUTION_SECTIONS_ENV]: relativeSectionsPath};

  // Verify the generated remote shell script separates relayed sections with a leading newline.
  const renderedScript = placementScript([REMOTE_PASS_TEST]);
  assert.match(renderedScript, /printf '\\n'; sed /u,
    'relay line emits a leading newline before sed so non-newline-terminated stdout never glues');

  const {status, written} = await invokeRemoteLabTestFixture({
    basis, controller, labEnv, machine, sha,
  });

  assert.equal(status, 0, written.join('\n'));
  const runs = readExecutionRuns(resolvedSectionsFile);
  assert.equal(runs.length, 1, 'relative path resolved against root receives relayed remote run');
  assert.equal(runs[0].complete, true);
  const report = buildExecutionReport({
    candidate: {sha, tree, clean: true},
    producer: {kind: 'lab-test-relative', id: 'lab-rel-1'},
    commands: [{label: 'lab-test', exitStatus: 0}],
    planned: [REMOTE_PASS_TEST],
    runs,
  });
  assert.deepEqual(executionReportProblems(report, {sha, tree}).problems, []);
});

test('relay deduplicates only canonically identical replay and rejects conflicting duplicates',
  (t) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-exec-report-conflict-'));
    t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
    const sectionsFile = openExecutionSections(path.join(scratch, 'sections.ndjson'));
    const sha = 'a'.repeat(40);
    const tree = 'b'.repeat(40);
    const runId = 'remote-run-dedup-conflict';
    const start = {
      kind: SECTION_KIND.START,
      runId,
      checkout: {head: sha, tree, clean: true},
      planned: ['test/a.test.js'],
    };
    const startSameDifferentKeyOrder = {
      planned: ['test/a.test.js'],
      checkout: {clean: true, tree, head: sha},
      runId,
      kind: SECTION_KIND.START,
    };
    const passA = {
      kind: SECTION_KIND.FILE,
      runId,
      result: {file: 'test/a.test.js', ok: true, assertions: 5,
        attempts: [{attempt: 1, ok: true, assertions: 5, reasons: []}]},
    };
    const conflictFile = {
      kind: SECTION_KIND.FILE,
      runId,
      result: {file: 'test/a.test.js', ok: false, assertions: 5,
        attempts: [{attempt: 1, ok: false, assertions: 5, reasons: ['diverged']}]},
    };
    const conflictStart = {
      ...start,
      planned: ['test/a.test.js', 'test/other.test.js'],
    };
    const endPass = {
      kind: SECTION_KIND.END,
      runId,
      exitStatus: 0,
      results: [passA.result],
    };
    const endConflict = {
      kind: SECTION_KIND.END,
      runId,
      exitStatus: 1,
      results: [passA.result],
    };

    const relay = createLiveExecutionReportRelay(sectionsFile);
    assert.equal(relay.onLine(`${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(start)}`), true);
    assert.equal(
      relay.onLine(`${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(startSameDifferentKeyOrder)}`),
      false,
      'canonically identical replay is deduplicated cleanly',
    );
    assert.equal(relay.onLine(`${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(passA)}`), true);
    assert.equal(relay.onLine(`${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(passA)}`), false);
    assert.equal(relay.onLine(`${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(endPass)}`), true);
    assert.equal(relay.count(), 3);

    assert.throws(
      () => relay.onLine(`${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(conflictStart)}`),
      new RegExp(EXECUTION_REPORT_CONFLICT_ERROR, 'u'),
      'conflicting duplicate START payload must be rejected',
    );
    assert.throws(
      () => relay.onLine(`${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(conflictFile)}`),
      new RegExp(EXECUTION_REPORT_CONFLICT_ERROR, 'u'),
      'conflicting duplicate FILE payload must be rejected',
    );
    assert.throws(
      () => relay.onLine(`${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(endConflict)}`),
      new RegExp(EXECUTION_REPORT_CONFLICT_ERROR, 'u'),
      'conflicting duplicate END payload must be rejected',
    );
    const sameOkDiffAssertions = {
      kind: SECTION_KIND.FILE,
      runId,
      result: {file: 'test/a.test.js', ok: true, assertions: 99,
        attempts: [{attempt: 1, ok: true, assertions: 99, reasons: []}]},
    };
    const batchFile = openExecutionSections(path.join(scratch, 'batch-sections.ndjson'));
    assert.throws(
      () => relayExecutionReportLines([
        `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(passA)}`,
        `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(sameOkDiffAssertions)}`,
      ], batchFile),
      new RegExp(EXECUTION_REPORT_CONFLICT_ERROR, 'u'),
      'relayExecutionReportLines rejects same-ok conflicting assertion count',
    );
  });
