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
  PLACEMENT_EXECUTION_REPORT_PREFIX,
  PLACEMENT_MIN_PLAN_MS,
  placementScript,
  relayExecutionReportLines,
  runLabTest,
  runPlacedTestFiles,
  startRemoteShard,
} from '../../scripts/lab/probe.js';
import {
  OUTCOME, PROOF, recordProof, resolveProof,
} from '../../scripts/proof-authority.js';
import {corpusNeeded} from '../../scripts/checks/canary-corpus-needed.js';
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

  // Copy the working-tree probe.js into the controller commit so the test
  // exercises the exact candidate under test before it is committed.
  fs.copyFileSync(
    path.join(REPO_ROOT, 'scripts/lab/probe.js'),
    path.join(controller, 'scripts/lab/probe.js'),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, 'scripts/lab/placement-execution-report-relay.js'),
    path.join(controller, 'scripts/lab/placement-execution-report-relay.js'),
  );
  fs.writeFileSync(path.join(controller, IMPORT_GRAPH_PRODUCER), PRODUCER_STUB);
  git(controller, 'config', 'user.email', 'relay-test@example.invalid');
  git(controller, 'config', 'user.name', 'Relay Test');
  git(controller, 'add', 'scripts/lab/placement-execution-report-relay.js');
  git(controller, 'commit', '-qam', 'relay candidate');
  const sha = git(controller, 'rev-parse', 'HEAD');
  const tree = git(controller, 'rev-parse', `${sha}^{tree}`);

  const env = gitProcessEnvironment();
  delete env.NODE_TEST_CONTEXT;
  delete env[EXECUTION_SECTIONS_ENV];
  delete env.LAGRANGE_PLACEMENT;
  delete env.LAGRANGE_PLACEMENT_FILES;
  delete env.LAGRANGE_PLACEMENT_COMMIT;
  delete env.LAGRANGE_SOLVER_LANDING;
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

test('distributed placed shards relay sections under relative report path, requeue dropped-relay files, and pass corpus-full-v1 authority plus canary parity', async (t) => {
  const {scratch, controller, env, machine, sha, tree, basis} = createRelayFixture(t);
  const relativeSectionsPath = 'test-output/reports/placed-relative-sections.ndjson';
  const expectedSectionsFile = openExecutionSections(path.join(controller, relativeSectionsPath));
  const placedEnv = {...env, [EXECUTION_SECTIONS_ENV]: relativeSectionsPath};

  // 1. Relative LAGRANGE_EXECUTION_REPORT in runPlacedTestFiles resolves against deps.root,
  //    AND a dropped-relay shard that only printed stdout "ok <file>" requeues that file.
  const secondFile = 'test/address/address-dropped-relay.test.js';
  const checkout = {head: sha, tree, clean: true};
  const fallbackRan = [];
  const relayedLine = (section) => `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(section)}`;
  const validStart = relayedLine({
    kind: SECTION_KIND.START,
    runId: 'remote-ok-1',
    checkout,
    argv: ['scripts/run-test-files.js', REMOTE_PASS_TEST],
    planned: [REMOTE_PASS_TEST],
  });
  const validEnd = relayedLine({
    kind: SECTION_KIND.END,
    runId: 'remote-ok-1',
    exitStatus: 0,
    results: [{file: REMOTE_PASS_TEST, ok: true, assertions: 4,
      attempts: [{attempt: 1, ok: true, assertions: 4, reasons: []}]}],
  });
  let remoteCall = 0;
  const status = await runPlacedTestFiles([REMOTE_PASS_TEST, secondFile], {
    root: controller,
    env: placedEnv,
    write: () => {},
    planCosts: (files) => files.map((file) => ({
      file, ms: PLACEMENT_MIN_PLAN_MS, jobs: 1, lane: 'ordinary',
    })),
    runLocal: (files) => {
      fallbackRan.push(...files);
      const localRunId = 'controller-fallback-1';
      relayExecutionReportLines([
        relayedLine({
          kind: SECTION_KIND.START, runId: localRunId, checkout,
          argv: ['scripts/run-test-files.js', ...files], planned: [...files],
        }),
        relayedLine({
          kind: SECTION_KIND.END, runId: localRunId, exitStatus: 0,
          results: files.map((file) => ({
            file, ok: true, assertions: 2,
            attempts: [{attempt: 1, ok: true, assertions: 2, reasons: []}],
          })),
        }),
      ], expectedSectionsFile);
      return 0;
    },
    lastGreen: () => true,
    commitAt: () => sha,
    checkBase: () => basis,
    discover: async () => ({
      machines: [machine, {...machine, name: 'worker-b', gapsKey: 'worker-b'}],
      record: async () => {},
    }),
    controllerHeadroom: () => ({fit: false, reason: 'force-remote'}),
    runRemote: (shard) => {
      remoteCall += 1;
      const isDropped = shard.files.includes(secondFile) && !shard.files.includes(REMOTE_PASS_TEST);
      const log = isDropped ?
        `ok ${secondFile} (1 assertions, 5ms)\n` :
        (shard.files.includes(secondFile) ?
          `ok ${REMOTE_PASS_TEST} (4 assertions, 5ms)\nok ${secondFile} (1 assertions, 5ms)\n${validStart}\n${validEnd}\n` :
          `ok ${REMOTE_PASS_TEST} (4 assertions, 5ms)\n${validStart}\n${validEnd}\n`);
      return {
        machine: shard.machine,
        abort: () => {},
        done: Promise.resolve({status: isDropped ? 143 : 0, log, errors: '', reason: null}),
      };
    },
  });

  assert.equal(status, 0);
  assert.ok(remoteCall >= 1);
  assert.deepEqual(fallbackRan, [secondFile],
    'file whose remote shard printed ok on stdout without complete relayed sections must re-run on controller');
  const runs = readExecutionRuns(expectedSectionsFile);
  assert.equal(runs.length, 2,
    'relative LAGRANGE_EXECUTION_REPORT must resolve against deps.root and hold both remote + fallback runs');

  // 2. End-to-end authority + canary parity on a compact bare remote fixture.
  const parityRepo = path.join(scratch, 'parity-repo');
  const bareRemote = path.join(scratch, 'origin.git');
  fs.mkdirSync(parityRepo, {recursive: true});
  git(scratch, 'init', '--bare', '--quiet', bareRemote);
  git(parityRepo, 'init', '--quiet');
  git(parityRepo, 'config', 'user.email', 'relay-parity@example.invalid');
  git(parityRepo, 'config', 'user.name', 'Relay Parity');
  fs.writeFileSync(path.join(parityRepo, 'subject.txt'), 'parity\n');
  git(parityRepo, 'add', 'subject.txt');
  git(parityRepo, 'commit', '--quiet', '-m', 'parity commit');
  git(parityRepo, 'remote', 'add', 'origin', bareRemote);
  git(parityRepo, 'push', '--quiet', 'origin', 'HEAD:main');
  const paritySha = git(parityRepo, 'rev-parse', 'HEAD');
  const parityTree = git(parityRepo, 'rev-parse', `${paritySha}^{tree}`);
  const parityRuns = runs.map((run) => ({
    ...run,
    checkout: {head: paritySha, tree: parityTree, clean: true},
  }));
  const report = buildExecutionReport({
    candidate: {sha: paritySha, tree: parityTree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'distributed-parity'},
    commands: [{label: 'full-corpus', argv: ['node'], exitStatus: 0}],
    planned: [REMOTE_PASS_TEST, secondFile],
    runs: parityRuns,
  });
  const recorded = recordProof({
    proofId: PROOF.CORPUS_FULL,
    sha: paritySha,
    cwd: parityRepo,
    report,
    completedAt: '2026-12-03T03:00:00.000Z',
    now: Date.parse('2026-12-03T03:00:00.000Z'),
    producer: {kind: 'push-gate', id: 'distributed-parity'},
    subjectFiles: [REMOTE_PASS_TEST, secondFile],
  });
  assert.equal(recorded.outcome, OUTCOME.PROVEN, recorded.because);
  const resolved = resolveProof({proofId: PROOF.CORPUS_FULL, sha: paritySha, cwd: parityRepo});
  assert.equal(resolved.outcome, OUTCOME.PROVEN);
  const decision = corpusNeeded({
    sha: paritySha,
    resolve: ({sha: lookupSha}) => resolveProof(
      {proofId: PROOF.CORPUS_FULL, sha: lookupSha, cwd: parityRepo}).outcome === OUTCOME.PROVEN,
  });
  assert.equal(decision.needed, false, 'canary must see needed=false once distributed corpus-full-v1 is recorded');
});
