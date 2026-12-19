// Regression witnesses for cross-commit delta semantic invocation identity
// preservation across planning, reuse, composite merge, validation, retry
// budgets, and continuation resumption (Finding 2 + G1-G4).
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {IMPORT_GRAPH_PATH} from '../../scripts/checks/impact-proof-cone-constants.js';
import {runClassifiedCone} from '../../scripts/checks/push-gate-change-proof.js';
import {buildManifest as buildPrimaryManifest}
  from '../../scripts/checks/test-primary-classification.js';
import {runClassifiedTestFiles} from '../../scripts/run-classified-test-files.js';
import {
  deltaContinuedReportInput, evaluateCandidateDelta, evaluateCompositeMergeDelta,
} from '../../scripts/test-execution-delta.js';
import {buildInvocationIdentity} from '../../scripts/test-execution-invocation-plan.js';
import {parseInvocationCliFlags} from '../../scripts/test-execution-invocation-dispatch.js';
import {
  EXECUTION_SECTIONS_ENV, RETRY_POLICY, buildExecutionReport, continuationPlan,
  executionReportProblems, outstandingObligations, readExecutionReport, readExecutionRuns,
} from '../../scripts/test-execution-report.js';
import {
  continuedReportInput, executeWithContinuation,
} from '../../scripts/test-execution-retention.js';
import {failedResult, passingResult} from './execution-report-fixture.js';
import {SENTINEL_REGISTRY, SENTINEL_TEST} from './sentinel-impact-registry-fixture.js';

const UTF8 = 'utf8';
const FILE_A = 'test/query/a.test.js';
const FILE_B = 'test/raft/b.test.js';
const FILE_C = 'test/query/c.test.js';
const SPINE_TEST = 'test/utils/spine.test.js';

function createDeltaSeedRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-seed-identity-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execGit(args, {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  }).trim();
  const write = (rel, body) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), {recursive: true});
    fs.writeFileSync(abs, body, UTF8);
  };
  const seal = {
    schemaVersion: 1, importGraphSchemaVersion: 1,
    sourceDigest: '1'.repeat(64), producerInputDigest: '2'.repeat(64),
    resolverStateDigest: '3'.repeat(64), snapshotDigest: '4'.repeat(64),
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  write('.gitignore', 'test-output/\n.tap/\n');
  write('package.json', JSON.stringify({type: 'module', scripts: {'test:all': 'true'}}));
  write('src/query/a.js', 'export const a = 1;\n');
  write('src/raft/b.js', 'export const b = 1;\n');
  write('src/query/c.js', 'export const c = 1;\n');
  write('src/sentinel/a.js', 'export const sa = 1;\n');
  write('src/sentinel/b.js', 'export const sb = 1;\n');
  write(SENTINEL_TEST, '// sentinel\n');
  write(SPINE_TEST, '// spine\n');
  write(FILE_A, 'import "../../src/query/a.js";\n');
  write(FILE_B, 'import "../../src/raft/b.js";\n');
  write(FILE_C, 'import "../../src/query/c.js";\n');
  write('test/shards/subsystem-classes.json', JSON.stringify({
    schemaVersion: 1, observations: {},
    classes: {
      [FILE_A]: 'query-sql', [FILE_B]: 'storage-raft', [FILE_C]: 'query-sql',
      [SPINE_TEST]: 'runtime-primitives', [SENTINEL_TEST]: 'test-infrastructure',
    },
  }));
  write('test/shards/convergence-probes.txt', '\n');
  write('test/shards/primary-classes.json', `${JSON.stringify(buildPrimaryManifest(root))}\n`);
  write('test/shards/safety-spine.json', JSON.stringify({tests: [SPINE_TEST]}));
  write('test/shards/impact-contracts.json', `${JSON.stringify(SENTINEL_REGISTRY)}\n`);
  write('test/manifests/developer-smoke-proof-manifest.json', JSON.stringify({
    commands: [{id: 'smoke', executable: 'npx', argv: ['tap', FILE_A]}],
  }));
  write('test/shards/impact-graph-seal.json', JSON.stringify(seal));
  write(IMPORT_GRAPH_PATH, JSON.stringify({
    ...seal,
    importers: {
      'src/query/a.js': [FILE_A],
      'src/raft/b.js': [FILE_B],
      'src/query/c.js': [FILE_C],
    },
  }));
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-qm', message);
    return {sha: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}')};
  };
  return {root, git, write, commit};
}

function makeSeedRun(runId, head, tree, file, seed, complete, passed, attempts) {
  const argv = seed === null ? [file] : [`--seed=${seed}`, file];
  const invocation = buildInvocationIdentity({candidateSha: head, file, seed});
  return {
    runId, checkout: {head, tree, clean: true}, complete,
    exitStatus: complete ? (passed === true ? 0 : 1) : null,
    argv, planned: [file],
    ...(complete ? {
      results: passed === null ? [] : [{
        ...(passed ? passingResult(file) : failedResult(file)),
        ...(attempts ? {attempts} : {}),
        invocation,
      }],
    } : {settled: []}),
  };
}

test('Finding 2: interrupted or omitted seed never disappears across planning, reuse, ' +
  'validation, continuationPlan, and independent per-seed retry budgets', (t) => {
  const {root, write, commit} = createDeltaSeedRepo(t);
  const c1 = commit('base');
  write('src/raft/b.js', 'export const b = 2;\n');
  const c2 = commit('change b');

  const makePriorReport = (r1Complete, seed2Attempts) => buildExecutionReport({
    candidate: {sha: c1.sha, tree: c1.tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'seed-preserve'},
    commands: [{
      label: 'cone', argv: ['node'], exitStatus: 1, obligation: 'test-execution',
      runs: ['r1', 'r2', 'r3'],
    }],
    planned: [FILE_A, FILE_A, FILE_B],
    runs: [
      makeSeedRun('r1', c1.sha, c1.tree, FILE_A, 1, r1Complete, null),
      makeSeedRun('r2', c1.sha, c1.tree, FILE_A, 2, true, true, seed2Attempts),
      makeSeedRun('r3', c1.sha, c1.tree, FILE_B, null, true, true),
    ],
  });

  // 1. Both interrupted (complete=false) and omitted (complete=true, results=[]) seed=1 survive.
  for (const r1Complete of [false, true]) {
    const verdict = evaluateCandidateDelta({
      root, priorReport: makePriorReport(r1Complete), priorSha: c1.sha, priorTree: c1.tree,
      toSha: c2.sha, planned: [FILE_A, FILE_B], continuationOwners: [],
    });
    assert.equal(verdict.outcome, 'continue');
    assert.deepEqual(verdict.files, [FILE_A, FILE_B]);
    assert.deepEqual(verdict.failed, [FILE_A]);
    assert.equal(verdict.reusedFiles.length, 1);
    assert.equal(verdict.reusedFiles[0].invocation?.seed, '2');
    assert.deepEqual(
      verdict.executedInvocations.map((i) => ({file: i.file, seed: i.seed})),
      [{file: FILE_A, seed: '1'}, {file: FILE_B, seed: null}],
    );
  }

  // 2. Per-seed budget isolation + valid admission (planned=3, executed=3).
  const priorInterrupted = makePriorReport(false, [
    {attempt: 1, ok: false, assertions: 0, status: null, signal: 'SIGTERM',
      failureClass: 'infra_interruption', reasons: ['worker interrupted before verdict']},
    {attempt: 2, ok: true, assertions: 4, status: 0, reasons: []},
  ]);
  const plannedDelta = evaluateCandidateDelta({
    root, priorReport: priorInterrupted, priorSha: c1.sha, priorTree: c1.tree,
    toSha: c2.sha, planned: [FILE_A, FILE_A, FILE_B], continuationOwners: [],
  });
  assert.equal(plannedDelta.outcome, 'continue');
  assert.deepEqual(plannedDelta.spent, []);

  const deltaContinued = {
    report: priorInterrupted, round: {trigger: 'automatic'},
    fromSha: c1.sha, fromTree: c1.tree, of: 'd'.repeat(64),
    changedPaths: plannedDelta.changedPaths, invalidatedFiles: plannedDelta.invalidatedFiles,
    reusedFiles: plannedDelta.reusedFiles, executedFiles: plannedDelta.files,
    executedInvocations: plannedDelta.executedInvocations,
    planned: [FILE_A, FILE_A, FILE_B],
  };
  const validReport = buildExecutionReport(deltaContinuedReportInput({
    candidate: {sha: c2.sha, tree: c2.tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'seed-preserve'},
    commands: [{
      label: 'cone', argv: ['node'], exitStatus: 0, obligation: 'test-execution',
      runs: ['d1', 'd2'],
    }],
    planned: [FILE_A, FILE_B],
    runs: [
      makeSeedRun('d1', c2.sha, c2.tree, FILE_A, 1, true, true),
      makeSeedRun('d2', c2.sha, c2.tree, FILE_B, null, true, true),
    ],
  }, deltaContinued, c2.sha));
  const opts = {
    sha: c2.sha, tree: c2.tree, allowDelta: true, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  };
  const okCheck = executionReportProblems(validReport, opts);
  assert.deepEqual(okCheck.problems, []);
  assert.equal(okCheck.summary.planned, 3);
  assert.equal(okCheck.summary.executed, 3);

  // 3. Adversarial controls: dropped seed=1, wrong seed=2, untyped multi-seed reuse.
  const dropped = structuredClone(validReport);
  dropped.runs = dropped.runs.filter((r) => r.runId !== 'd1');
  dropped.deltaContinuation.executedFiles = [FILE_B];
  dropped.deltaContinuation.executedInvocations = [
    {file: FILE_B, stage: 'test', purpose: 'verification', seed: null, repetition: 1,
      parameters: []},
  ];
  dropped.deltaContinuation.rounds = [{trigger: 'automatic', runs: ['d2']}];
  assert.ok(executionReportProblems(dropped, opts).problems.some(
    (p) => p.detail.includes('seed=1'),
  ));

  const wrongSeed = structuredClone(validReport);
  wrongSeed.runs = wrongSeed.runs.map((r) =>
    (r.runId === 'd1' ? makeSeedRun('d1', c2.sha, c2.tree, FILE_A, 2, true, true) : r));
  assert.ok(executionReportProblems(wrongSeed, opts).problems.length > 0);

  const untyped = structuredClone(validReport);
  delete untyped.deltaContinuation.reusedFiles[0].invocation;
  assert.ok(executionReportProblems(untyped, opts).problems.some(
    (p) => p.detail.includes('multi-invocation'),
  ));

  // 4. In-progress delta continuationPlan keeps interrupted seed=1 outstanding.
  const inProgress = structuredClone(validReport);
  inProgress.commands[1].exitStatus = 1;
  inProgress.runs = inProgress.runs.map((r) =>
    (r.runId === 'd1' ? makeSeedRun('d1', c2.sha, c2.tree, FILE_A, 1, false, null) : r));
  const resume = continuationPlan(inProgress, {
    sha: c2.sha, tree: c2.tree, planned: inProgress.planned, allowDelta: true,
  });
  assert.equal(resume.outcome, 'continue');
  assert.deepEqual(resume.interrupted, [FILE_A]);
  assert.ok(resume.invocations.some((id) => id.file === FILE_A && id.seed === '1'));
});

test('G1: 2-step delta chain preserves unlaunched priorDelta.executedInvocations seed', (t) => {
  const {root, write, commit} = createDeltaSeedRepo(t);
  const c0 = commit('c0');
  write('src/raft/b.js', 'export const b = 2;\n');
  const c1 = commit('c1');
  write('src/query/c.js', 'export const c = 2;\n');
  const c2 = commit('c2');

  // C1 declared executedInvocations=[FILE_B seed=1, FILE_B seed=2], but ONLY seed=1 launched.
  const c1Report = buildExecutionReport({
    candidate: {sha: c1.sha, tree: c1.tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'g1'},
    commands: [
      {label: 'cone', argv: ['node'], exitStatus: 1, obligation: 'test-execution',
        runs: ['c0-a', 'c0-b1', 'c0-b2', 'c0-c']},
      {label: 'delta-continuation', argv: ['node'], exitStatus: 0, obligation: 'test-execution',
        runs: ['c1-b1']},
    ],
    planned: [FILE_A, FILE_B, FILE_B, FILE_C],
    runs: [
      makeSeedRun('c0-a', c0.sha, c0.tree, FILE_A, null, true, true),
      makeSeedRun('c0-b1', c0.sha, c0.tree, FILE_B, 1, true, false),
      makeSeedRun('c0-b2', c0.sha, c0.tree, FILE_B, 2, true, false),
      makeSeedRun('c0-c', c0.sha, c0.tree, FILE_C, null, true, true),
      makeSeedRun('c1-b1', c1.sha, c1.tree, FILE_B, 1, true, true),
    ],
    deltaContinuation: {
      fromSha: c0.sha, fromTree: c0.tree, priorCommits: [{sha: c0.sha, tree: c0.tree}],
      of: 'a'.repeat(64), changedPaths: ['src/raft/b.js'], invalidatedFiles: [FILE_B],
      reusedFiles: [
        {file: FILE_A, fromSha: c0.sha, fromTree: c0.tree, runId: 'c0-a',
          dependencyDigest: '1'.repeat(64)},
        {file: FILE_C, fromSha: c0.sha, fromTree: c0.tree, runId: 'c0-c',
          dependencyDigest: '2'.repeat(64)},
      ],
      executedFiles: [FILE_B],
      executedInvocations: [
        {file: FILE_B, stage: 'test', purpose: 'verification', seed: '1', repetition: 1,
          parameters: []},
        {file: FILE_B, stage: 'test', purpose: 'verification', seed: '2', repetition: 1,
          parameters: []},
      ],
      rounds: [{trigger: 'automatic', runs: ['c1-b1']}],
    },
  });

  const verdict = evaluateCandidateDelta({
    root, priorReport: c1Report, priorSha: c1.sha, priorTree: c1.tree, toSha: c2.sha,
    planned: [FILE_A, FILE_B, FILE_B, FILE_C], continuationOwners: [],
  });
  assert.equal(verdict.outcome, 'continue');
  assert.ok(verdict.files.includes(FILE_B), 'unlaunched seed=2 keeps FILE_B in executedFiles');
  assert.ok(verdict.failed.includes(FILE_B), 'unlaunched seed=2 stays recorded as failed');
  assert.ok(
    verdict.executedInvocations.some((i) => i.file === FILE_B && i.seed === '2'),
    'unlaunched FILE_B [seed=2] must not vanish across C0->C1->C2',
  );
  assert.ok(
    verdict.reusedFiles.some((e) => e.file === FILE_B && e.invocation?.seed === '1'),
    'settled FILE_B [seed=1] may still be reused explicitly',
  );
});

test('G2 & G3: composite merge keeps reusedFiles disjoint from invalidatedFiles and ' +
  'accepts structured planned / plannedInvocations', (t) => {
  const {root, git, write, commit} = createDeltaSeedRepo(t);
  commit('base');
  git('checkout', '-qb', 'branch-p2');
  write('src/raft/b.js', 'export const b = 2;\n');
  const p2 = commit('p2 edits b');

  git('checkout', '-q', 'main');
  write('src/query/a.js', 'export const a = 2;\n');
  const p1 = commit('p1 edits a');

  git('merge', '--no-ff', '-q', 'branch-p2', '-m', 'merge p1+p2');
  const m = {sha: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}')};

  const p1Report = buildExecutionReport({
    candidate: {sha: p1.sha, tree: p1.tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'p1'},
    commands: [{
      label: 'cone', argv: ['node'], exitStatus: 0, obligation: 'test-execution',
      runs: ['p1-a1', 'p1-a2', 'p1-b', 'p1-s'],
    }],
    planned: [FILE_A, FILE_A, FILE_B, SPINE_TEST],
    runs: [
      makeSeedRun('p1-a1', p1.sha, p1.tree, FILE_A, 1, true, true),
      makeSeedRun('p1-a2', p1.sha, p1.tree, FILE_A, 2, true, true),
      makeSeedRun('p1-b', p1.sha, p1.tree, FILE_B, null, true, true),
      makeSeedRun('p1-s', p1.sha, p1.tree, SPINE_TEST, null, true, true),
    ],
  });
  const p2Report = buildExecutionReport({
    candidate: {sha: p2.sha, tree: p2.tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'p2'},
    commands: [{
      label: 'cone', argv: ['node'], exitStatus: 1, obligation: 'test-execution',
      runs: ['p2-a1', 'p2-a2', 'p2-b', 'p2-s'],
    }],
    planned: [FILE_A, FILE_A, FILE_B, SPINE_TEST],
    runs: [
      makeSeedRun('p2-a1', p2.sha, p2.tree, FILE_A, 1, false, null),
      makeSeedRun('p2-a2', p2.sha, p2.tree, FILE_A, 2, true, true),
      makeSeedRun('p2-b', p2.sha, p2.tree, FILE_B, null, true, true),
      makeSeedRun('p2-s', p2.sha, p2.tree, SPINE_TEST, null, true, true),
    ],
  });

  // G3: structured planned objects work cleanly on evaluateCompositeMergeDelta.
  const structuredPlanned = [
    {file: FILE_A, seed: '1'},
    {file: FILE_A, seed: '2'},
    {file: FILE_B, seed: null},
    {file: SPINE_TEST, seed: null},
  ];
  const verdict = evaluateCompositeMergeDelta({
    root,
    parentReports: [
      {priorSha: p1.sha, priorTree: p1.tree, priorReport: p1Report},
      {priorSha: p2.sha, priorTree: p2.tree, priorReport: p2Report},
    ],
    toSha: m.sha,
    planned: structuredPlanned,
    plannedInvocations: structuredPlanned,
    continuationOwners: [],
  });
  assert.equal(verdict.outcome, 'continue', `unexpected merge verdict: ${JSON.stringify(verdict)}`);

  // G2: no file may appear in both reusedFiles and invalidatedFiles.
  const invalidatedSet = new Set(verdict.invalidatedFiles);
  assert.deepEqual(
    verdict.reusedFiles.filter((entry) => invalidatedSet.has(entry.file)),
    [],
    'reusedFiles must be strictly disjoint from invalidatedFiles',
  );
  assert.ok(verdict.files.includes(FILE_A) && verdict.files.includes(SPINE_TEST));
  assert.deepEqual(verdict.reusedFiles.map((e) => e.file), [FILE_B]);

  // Execute the planner's own merge plan and confirm executionReportProblems accepts it.
  const deltaContinued = {
    report: verdict.report, round: {trigger: 'automatic'},
    fromSha: verdict.fromSha, fromTree: verdict.fromTree,
    priorCommits: verdict.priorCommits, mergeParents: verdict.mergeParents,
    of: 'e'.repeat(64), changedPaths: verdict.changedPaths,
    invalidatedFiles: verdict.invalidatedFiles, reusedFiles: verdict.reusedFiles,
    executedFiles: verdict.files, executedInvocations: verdict.executedInvocations,
    planned: [FILE_A, FILE_A, FILE_B, SPINE_TEST],
  };
  const mergeReport = buildExecutionReport(deltaContinuedReportInput({
    candidate: {sha: m.sha, tree: m.tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'merge-ok'},
    commands: [{
      label: 'cone', argv: ['node'], exitStatus: 0, obligation: 'test-execution',
      runs: ['m-a1', 'm-a2', 'm-s'],
    }],
    planned: verdict.files,
    runs: [
      makeSeedRun('m-a1', m.sha, m.tree, FILE_A, 1, true, true),
      makeSeedRun('m-a2', m.sha, m.tree, FILE_A, 2, true, true),
      makeSeedRun('m-s', m.sha, m.tree, SPINE_TEST, null, true, true),
    ],
  }, deltaContinued, m.sha));
  const mergeCheck = executionReportProblems(mergeReport, {
    sha: m.sha, tree: m.tree, allowDelta: true, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  });
  assert.deepEqual(mergeCheck.problems, []);
  assert.equal(mergeCheck.summary.planned, 4);
  assert.equal(mergeCheck.summary.executed, 4);
});

test('G4: outstandingObligations aligns with authority when a later complete run omits ' +
  'a planned seed after an earlier pass', () => {
  const sha = 'f'.repeat(40);
  const tree = '9'.repeat(40);
  const report = buildExecutionReport({
    candidate: {sha, tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'g4'},
    commands: [{
      label: 'cone', argv: ['node'], exitStatus: 0, obligation: 'test-execution',
      runs: ['d1', 'd3'],
    }],
    planned: [FILE_B],
    runs: [
      makeSeedRun('d1', sha, tree, FILE_B, 1, true, true),
      makeSeedRun('d3', sha, tree, FILE_B, 1, true, null),
    ],
  });
  const out = outstandingObligations(report, {sha});
  assert.deepEqual(out.files, [FILE_B]);
  assert.deepEqual(out.unexecuted, [FILE_B]);
  assert.ok(out.invocations.some((id) => id.file === FILE_B && id.seed === '1'));
});

test('P0-A dispatch: runClassifiedCone produces distinct runner args and env for ' +
  'seed 1 vs seed 2 and spawns both when both are requested', () => {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({args, cmd, env: opts?.env, input: opts?.input});
    return {status: 0};
  };
  const status1 = runClassifiedCone([FILE_A], {
    env: {}, invocations: [{file: FILE_A, seed: '1'}], spawn,
  });
  const status2 = runClassifiedCone([FILE_A], {
    env: {}, invocations: [{file: FILE_A, seed: '2'}], spawn,
  });
  assert.equal(status1, 0);
  assert.equal(status2, 0);
  assert.equal(calls.length, 2);
  assert.notDeepEqual(calls[0].args, calls[1].args,
    'seed 1 and seed 2 must produce distinct runner argv');
  assert.ok(calls[0].args.includes('--seed=1'));
  assert.ok(calls[1].args.includes('--seed=2'));
  assert.equal(calls[0].env.LAGRANGE_TEST_SEED, '1');
  assert.equal(calls[1].env.LAGRANGE_TEST_SEED, '2');

  calls.length = 0;
  const bothStatus = runClassifiedCone([FILE_A], {
    env: {},
    invocations: [{file: FILE_A, seed: '1'}, {file: FILE_A, seed: '2'}],
    spawn,
  });
  assert.equal(bothStatus, 0);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes('--seed=1'));
  assert.ok(calls[1].args.includes('--seed=2'));

  calls.length = 0;
  const plainStatus = runClassifiedCone([FILE_A], {
    env: {LAGRANGE_TEST_SEED: 'stale-99'}, spawn,
  });
  assert.equal(plainStatus, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['scripts/run-classified-test-files.js', '--stdin']);
  assert.equal(calls[0].env.LAGRANGE_TEST_SEED, undefined,
    'plain unseeded dispatch must strip stale LAGRANGE_TEST_SEED');

  calls.length = 0;
  const mixedStatus = runClassifiedCone([FILE_A, FILE_B], {
    env: {LAGRANGE_TEST_SEED: 'stale-99'},
    invocations: [{file: FILE_A, seed: '1'}, {file: FILE_B, seed: null}],
    spawn,
  });
  assert.equal(mixedStatus, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].env.LAGRANGE_TEST_SEED, '1');
  assert.equal(calls[1].env.LAGRANGE_TEST_SEED, undefined,
    'unseeded sibling group must not inherit stale LAGRANGE_TEST_SEED');

  for (const badArgv of [
    ['--seed=   ', FILE_A],
    ['--stage=   ', FILE_A],
    ['--purpose=   ', FILE_A],
    ['--seed', '--jobs=1', FILE_A],
    ['--repetition=0', FILE_A],
    ['--repetition=abc', FILE_A],
  ]) {
    assert.throws(() => parseInvocationCliFlags(badArgv), /requires a value|positive integer/u);
  }
});

test('P0-A end-to-end interrupted-seed witness: executeWithContinuation resumes only ' +
  'interrupted seed 2 through real runClassifiedTestFiles + run-test-files.js', (t) => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-interrupted-seed-'));
  t.after(() => fs.rmSync(tempRoot, {recursive: true, force: true}));
  const git = (...args) => execGit(args, {
    cwd: tempRoot, encoding: UTF8, env: gitProcessEnvironment(),
  }).trim();
  const seedLogPath = path.join(tempRoot, 'observed-seeds.log');
  const testRel = 'test/unit/interrupted-seed-witness.test.js';
  const write = (rel, body) => {
    const abs = path.join(tempRoot, rel);
    fs.mkdirSync(path.dirname(abs), {recursive: true});
    fs.writeFileSync(abs, body, UTF8);
  };
  write(testRel, [
    'import fs from "node:fs";',
    'const seedVal = String(process.env.LAGRANGE_TEST_SEED ?? "none") + "\\n";',
    `fs.appendFileSync(${JSON.stringify(seedLogPath)}, seedVal);`,
    'process.stdout.write("TAP version 13\\nok 1 - observed seed\\n1..1\\n");',
  ].join('\n'));
  write('scripts/run-test-files.js', '');
  fs.rmSync(path.join(tempRoot, 'scripts'), {recursive: true, force: true});
  fs.symlinkSync(path.join(repoRoot, 'scripts'), path.join(tempRoot, 'scripts'));
  fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(tempRoot, 'node_modules'));
  write('test/shards/primary-classes.json', JSON.stringify({
    classes: {[testRel]: 'unit'},
  }));
  write('test/shards/resource-classes.json', JSON.stringify({
    classes: {[testRel]: 'ordinary'},
  }));
  write('notes.md', 'v1\n');
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', testRel, 'test/shards/primary-classes.json', 'test/shards/resource-classes.json', 'notes.md');
  git('commit', '-m', 'c1');
  const c1Sha = git('rev-parse', 'HEAD');
  const c1Tree = git('rev-parse', 'HEAD^{tree}');
  const reportFile = path.join(tempRoot, 'test-output', 'proof-gate', 'execution-report.json');
  const capturedRunArgs = [];
  const baseEnv = {...process.env, LAGRANGE_SKIP_THERMAL_GATE: '1', LAGRANGE_PLACEMENT: 'local'};
  const reportedRun = ({checkoutRoot, reportRoot, fullCorpus, plan, sha, sectionsFile,
    continued, deltaContinued}, runFn) => {
    const runEnv = {...baseEnv, ...(sectionsFile ? {[EXECUTION_SECTIONS_ENV]: sectionsFile} : {})};
    const exitStatus = runFn(runEnv);
    const runs = sectionsFile ? readExecutionRuns(sectionsFile) : [];
    const baseInput = {
      candidate: {sha, tree: git('rev-parse', `${sha}^{tree}`), clean: true, identity: null},
      producer: {kind: 'push-gate', id: 'e2e-seed'},
      commands: [{
        label: 'cone', argv: ['node'], exitStatus, obligation: 'test-execution',
        runs: runs.map((run) => run.runId),
      }],
      planned: [testRel],
      runs,
    };
    let reportInput = baseInput;
    if (continued) reportInput = continuedReportInput(baseInput, continued, sha);
    else if (deltaContinued) {
      reportInput = deltaContinuedReportInput(baseInput, deltaContinued, sha);
    }
    const report = buildExecutionReport(reportInput);
    fs.mkdirSync(path.dirname(reportFile), {recursive: true});
    fs.writeFileSync(reportFile, JSON.stringify(report), UTF8);
    void checkoutRoot; void reportRoot; void fullCorpus; void plan;
    return exitStatus;
  };
  const now = () => 1_750_000_000_000;
  // Pipe child runner stdout/stderr so nested run-test-files.js lines never
  // corrupt the outer TAP stream while still exercising real child execution.
  const pipedSpawn = (command, args, opts) => spawnSync(command, args, {...opts, stdio: 'pipe'});
  // Round 1 on c1: seed=1 runs and passes via real runner; seed=2 is interrupted (omitted).
  const initialStatus = executeWithContinuation({
    checkoutRoot: tempRoot, reportRoot: tempRoot, reportFile, sha: c1Sha,
    plan: {changedPaths: ['notes.md']}, env: baseEnv, prepared: false,
    now, waitForLoad: () => ({skipped: true}), log: () => {},
    runCone: () => assert.fail('initial round runs unit.run'),
  }, reportedRun, {
    fullCorpus: false, allowDelta: false, label: 'cone', planned: [testRel], outputs: null,
    run: (runEnv) => {
      const s1 = runClassifiedTestFiles([testRel], {
        root: tempRoot, env: runEnv, write: () => {}, spawn: pipedSpawn,
        invocations: [{file: testRel, seed: '1'}],
      });
      assert.equal(s1, 0);
      // Append an incomplete/interrupted START section for seed=2 (no END, no result).
      const sectionsPath = runEnv[EXECUTION_SECTIONS_ENV];
      fs.appendFileSync(sectionsPath, JSON.stringify({
        kind: 'start', runId: 'interrupted-seed-2',
        argv: ['scripts/run-test-files.js', '--jobs=1', '--seed=2', testRel],
        invocationContext: {stage: 'test', purpose: 'verification', seed: '2', repetition: 1, parameters: []},
        checkout: {head: c1Sha, tree: c1Tree, clean: true},
        planned: [testRel],
      }) + '\n', UTF8);
      return 1;
    },
  });
  assert.equal(initialStatus, 1);
  assert.deepEqual(fs.readFileSync(seedLogPath, UTF8).trim().split('\n'), ['1']);

  // Round 2 on same commit c1: automatic continuation must launch ONLY seed=2 through
  // real runClassifiedTestFiles -> scripts/run-test-files.js --seed=2.
  const resumedStatus = executeWithContinuation({
    checkoutRoot: tempRoot, reportRoot: tempRoot, reportFile, sha: c1Sha,
    plan: {changedPaths: ['notes.md']}, env: baseEnv, prepared: false,
    now, waitForLoad: () => ({skipped: true}), log: () => {},
    runCone: (files, opts) => {
      capturedRunArgs.push({files, invocations: opts?.invocations});
      return runClassifiedTestFiles(files, {
        root: tempRoot, env: opts.env, write: () => {}, spawn: pipedSpawn,
        invocations: opts?.invocations,
      });
    },
  }, reportedRun, {
    fullCorpus: false, allowDelta: false, label: 'cone', planned: [testRel], outputs: null,
    run: () => assert.fail('must continue retained state, not restart whole unit'),
  });
  assert.equal(resumedStatus, 0);
  assert.equal(capturedRunArgs.length, 1);
  assert.equal(capturedRunArgs[0].invocations.length, 1);
  assert.equal(capturedRunArgs[0].invocations[0].seed, '2');
  // Real test file observed seed 1 in Round 1 and ONLY seed 2 in Round 2 (never re-ran seed 1).
  assert.deepEqual(fs.readFileSync(seedLogPath, UTF8).trim().split('\n'), ['1', '2']);
  const finalReport = readExecutionReport(reportFile);
  const check = executionReportProblems(finalReport, {
    sha: c1Sha, tree: c1Tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  });
  assert.deepEqual(check.problems, []);
  assert.equal(check.summary.planned, 2);
  assert.equal(check.summary.executed, 2);

  // P0A-2: non-seed semantic context (--stage=canary) strips stale LAGRANGE_TEST_SEED.
  const canaryStatus = runClassifiedTestFiles([testRel], {
    root: tempRoot,
    env: {...baseEnv, LAGRANGE_TEST_SEED: 'stale-99'},
    write: () => {},
    spawn: pipedSpawn,
    invocations: [{file: testRel, stage: 'canary', seed: null}],
  });
  assert.equal(canaryStatus, 0);
  assert.deepEqual(fs.readFileSync(seedLogPath, UTF8).trim().split('\n'), ['1', '2', 'none']);
});
