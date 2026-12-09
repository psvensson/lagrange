// Discriminating unit tests for Testing Apparatus Phase 2 — Track D1:
//   1. Schema / duration fidelity, nested-env stripping, subtest identity separation,
//      and relayed lab timing validation.
//   2. All 4 repeat classifications (necessary_retry, environment_qualification,
//      deliberate_independent_reproduction, unnecessary_duplicate) + required_reverification
//      with real Git dependency-digest and proof-machinery currency.
//   3. All 5 adversarial acceptance invariants (unaccounted obligations, invalid reuse
//      claims, stale dependency reuses, self-admitted proof machinery, interrupted/superseded
//      claimed green).
//   4. Duration-weighted cost ranking beating raw count ranking, explicit
//      unmeasuredDurationCount, deduplication across sources, multi-source ingestion & CLI.
//   5. Backwards compatibility with lagrange-test-execution-report/v1 & proof-authority.js
//      and proof-machinery / continuation-owner registration.

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {
  IMPORT_GRAPH_PATH, IMPORT_GRAPH_SEAL_PATH,
} from '../../scripts/checks/impact-proof-cone-constants.js';
import {proofMachineryChanges} from '../../scripts/checks/proof-machinery.js';
import {
  AUDIT_PROBLEM, CENSUS_REPORT_SCHEMA, DIMENSION, SORT_MODE, SUB_REASON,
  auditCensusInvariants, buildExecutionCensusReport, canonicalItemKey, classifyExecutionRepeat,
  evaluateDependencyCurrency, formatExecutionCensusSummary, ingestExecutionObservations,
  isQualifyingPass, parseCensusCliArgs,
} from '../../scripts/execution-census/census.js';
import {
  PLACEMENT_EXECUTION_REPORT_PREFIX, relayExecutionReportLines,
} from '../../scripts/lab/placement-execution-report-relay.js';
import {CORPUS_FULL_PROOF, validatedExecution} from '../../scripts/proof-authority.js';
import {dependencyDigest, treeBlobs} from '../../scripts/test-execution-delta.js';
import {
  EXECUTION_REPORT_SCHEMA, EXECUTION_SECTIONS_ENV, SECTION_KIND, buildExecutionReport,
  executionReportProblems, fileResultRecord, openExecutionSections, readAuditSections,
  readExecutionRuns, readReuseSections, writeExecutionReport,
} from '../../scripts/test-execution-report.js';
import {CONTINUATION_OWNERS} from '../../scripts/test-execution-retention.js';
import {
  ATTEMPT_TRIGGER, CENSUS_EVENT_KIND, CENSUS_EVENT_SCHEMA, EXECUTION_CENSUS_FILE_ENV,
  EXECUTION_CONTEXT_ENV, EXECUTION_ITEM_KIND, EXECUTION_RUNNER_KIND_ENV, EXECUTION_SURFACE,
  EXECUTION_VERDICT, PROOF_OBLIGATION, REPEAT_CLASS, REUSE_MODE, RUNNER_KIND,
  appendAuditSection, appendCensusEvent, appendReuseSection, archiveExecutionReportToCensus,
  buildTimedFileResultRecord, describeEnvelope, describeInvocationContext, envelopeFingerprint,
  envelopeForDeltaComparison, readInvocationContext, resolveCensusJournalPath, resolveRunnerKind,
  serializeInvocationContext,
} from '../../scripts/test-execution-sections.js';

const UTF8 = 'utf8';
const RUNNER = fileURLToPath(new URL('../../scripts/run-test-files.js', import.meta.url));
const SEAL_FIELDS = Object.freeze({
  sourceDigest: '1'.repeat(64),
  producerInputDigest: '2'.repeat(64),
  resolverStateDigest: '3'.repeat(64),
  snapshotDigest: '4'.repeat(64),
});

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, content, UTF8);
  return full;
}

function createGitFixture(t, prefix = 'census-fixture-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execGit(args, {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Census Fixture');
  git('config', 'user.email', 'census@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFile(root, '.gitignore', '.tap/\ntest-output/\n');
  return {
    root,
    git,
    commit(message) {
      git('add', '-A');
      git('commit', '-q', '-m', message);
      return {
        sha: git('rev-parse', 'HEAD'),
        tree: git('rev-parse', 'HEAD^{tree}'),
      };
    },
  };
}

function writeSealedGraph(root, importers) {
  writeFile(root, IMPORT_GRAPH_SEAL_PATH, JSON.stringify({
    schemaVersion: 1, importGraphSchemaVersion: 1, ...SEAL_FIELDS,
  }));
  writeFile(root, IMPORT_GRAPH_PATH, JSON.stringify({
    schemaVersion: 1, ...SEAL_FIELDS, importers,
  }));
}

function makeObs(overrides = {}) {
  const itemKind = overrides.itemKind ?? EXECUTION_ITEM_KIND.TEST_FILE;
  const id = overrides.id ?? 'test/alpha.test.js';
  const subtestPattern = overrides.subtestPattern ?? null;
  const runner = {
    kind: RUNNER_KIND.LOCAL_CONTROLLER, host: 'host-a',
    platform: 'linux', arch: 'x64', node: 'v22.12.0',
    ...(overrides.runner ?? {}),
  };
  const envelope = overrides.envelope ?? {
    node: runner.node, host: runner.host, platform: runner.platform, arch: runner.arch,
    runnerKind: runner.kind, lockInstalledDigest: 'a'.repeat(64), inputs: {}, env: {},
  };
  return {
    source: 'test-fixture',
    dedupKey: null,
    timestamp: '2026-12-09T10:00:00.000Z',
    order: 0,
    itemKind,
    id,
    subtestPattern,
    itemKey: canonicalItemKey({itemKind, id, subtestPattern}),
    sha: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    clean: true,
    surface: EXECUTION_SURFACE.AUTHOR_VERIFICATION,
    invocationId: 'inv-1',
    runId: 'run-1',
    actor: 'author-1',
    verifier: null,
    runner,
    envelope,
    envFingerprint: envelopeFingerprint(envelope),
    verdict: EXECUTION_VERDICT.PASS,
    complete: true,
    superseded: false,
    assertions: 4,
    attempt: 1,
    trigger: ATTEMPT_TRIGGER.INITIAL,
    force: false,
    durationMs: 100,
    cpuMs: 40,
    obligations: [PROOF_OBLIGATION.CHANGED_TEST],
    ...overrides,
  };
}

// ===========================================================================
// Group 1: Schema / duration fidelity, nested-env stripping, subtest identity
// ===========================================================================

test('Group 1a: envelope runnerKind fail-closed, delta comparison, fingerprint, and context validation', (t) => {
  const fixture = createGitFixture(t);
  writeFile(fixture.root, 'test/a.test.js', 'export const x = 1;\n');
  fixture.commit('initial');

  assert.equal(resolveRunnerKind({}), RUNNER_KIND.LOCAL_CONTROLLER);
  assert.equal(resolveRunnerKind({GITHUB_ACTIONS: 'true'}), RUNNER_KIND.GITHUB_HOSTED);
  assert.equal(
    resolveRunnerKind({GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted'}),
    RUNNER_KIND.GCP_SELF_HOSTED,
  );
  assert.equal(
    resolveRunnerKind({[EXECUTION_RUNNER_KIND_ENV]: RUNNER_KIND.LAB_SSH}),
    RUNNER_KIND.LAB_SSH,
  );
  assert.throws(
    () => resolveRunnerKind({[EXECUTION_RUNNER_KIND_ENV]: 'unknown-runner'}),
    /invalid LAGRANGE_EXECUTION_RUNNER_KIND/u,
  );

  const envA = describeEnvelope(fixture.root, {[EXECUTION_RUNNER_KIND_ENV]: RUNNER_KIND.LAB_SSH});
  assert.equal(envA.platform, process.platform);
  assert.equal(envA.arch, process.arch);
  assert.equal(envA.runnerKind, RUNNER_KIND.LAB_SSH);
  const deltaEnv = envelopeForDeltaComparison(envA);
  assert.equal(deltaEnv.platform, process.platform);
  assert.equal(deltaEnv.arch, process.arch);
  assert.equal(deltaEnv.runnerKind, RUNNER_KIND.LAB_SSH);
  assert.equal(Object.hasOwn(deltaEnv.inputs, IMPORT_GRAPH_PATH), false);

  const fp1 = envelopeFingerprint({b: 2, a: {y: 1, x: 2}});
  const fp2 = envelopeFingerprint({a: {x: 2, y: 1}, b: 2});
  assert.equal(fp1, fp2, 'envelopeFingerprint is canonical across key order');
  assert.match(fp1, /^[0-9a-f]{64}$/u);

  const ctx = describeInvocationContext({surface: EXECUTION_SURFACE.PUBLICATION, lane: 'ordinary'},
    {});
  const roundTripped = readInvocationContext({
    [EXECUTION_CONTEXT_ENV]: serializeInvocationContext(ctx),
  });
  assert.equal(roundTripped.surface, EXECUTION_SURFACE.PUBLICATION);
  assert.equal(roundTripped.lane, 'ordinary');
  assert.throws(() => readInvocationContext({[EXECUTION_CONTEXT_ENV]: '{bad-json'}),
    /invalid LAGRANGE_EXECUTION_CONTEXT/u);
  assert.throws(() => describeInvocationContext({surface: 'bogus-surface'}, {}),
    /invalid execution surface/u);

  assert.equal(resolveCensusJournalPath(fixture.root, {[EXECUTION_CENSUS_FILE_ENV]: 'off'}), null);
  const defaultPath = resolveCensusJournalPath(fixture.root, {});
  assert.ok(defaultPath.endsWith(path.join('.git', 'lagrange-execution-census', 'events.ndjson')));
});

test('Group 1b: attempt timing fidelity (explicit null, never fabricated 0), audit/reuse sections, and relay validation', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'census-timing-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));

  const untimed = fileResultRecord({file: 'test/u.test.js', ok: true, assertions: 2});
  assert.equal(untimed.attempts[0].durationMs, null, 'absent duration stays explicit null');
  assert.equal(untimed.attempts[0].startedAt, null);
  assert.equal(untimed.attempts[0].finishedAt, null);
  assert.equal(untimed.attempts[0].cpuUserMs, null);
  assert.equal(untimed.attempts[0].cpuSystemMs, null);
  assert.equal(untimed.attempts[0].trigger, null);

  const zeroMs = buildTimedFileResultRecord('test/z.test.js', {
    ok: true, assertions: 1, elapsedMs: 0,
    startedAt: '2026-12-09T10:00:00.000Z', finishedAt: '2026-12-09T10:00:00.000Z',
  }, {
    retry: {ok: true, assertions: 1, elapsedMs: 17, cpuUserMs: 5, cpuSystemMs: 2},
  });
  assert.equal(zeroMs.attempts[0].durationMs, 0, 'legitimate 0ms is preserved');
  assert.equal(zeroMs.attempts[1].durationMs, 17);
  assert.equal(zeroMs.attempts[1].cpuUserMs, 5);
  assert.equal(zeroMs.attempts[1].cpuSystemMs, 2);
  assert.equal(zeroMs.attempts[1].trigger, ATTEMPT_TRIGGER.IN_RUN_RETRY);

  const sections = openExecutionSections(path.join(scratch, 'sections.ndjson'));
  appendAuditSection(sections, {
    id: 'eslint', verdict: EXECUTION_VERDICT.PASS, durationMs: 320,
    startedAt: '2026-12-09T10:00:00.000Z', finishedAt: '2026-12-09T10:00:00.320Z',
  });
  appendReuseSection(sections, {
    id: 'test/a.test.js', reuseMode: REUSE_MODE.DELTA_CONTINUATION,
    fromSha: 'a'.repeat(40), dependencyDigest: 'f'.repeat(64),
  });
  assert.throws(
    () => appendReuseSection(sections, {id: 'test/a.test.js', reuseMode: 'invented-mode'}),
    /invalid reuseMode/u,
  );
  assert.equal(readAuditSections(sections).length, 1);
  assert.equal(readReuseSections(sections).length, 1);

  const relaySections = openExecutionSections(path.join(scratch, 'relayed.ndjson'));
  const sha = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const goodStart = {
    kind: SECTION_KIND.START, runId: 'lab-1', startedAt: '2026-12-09T10:00:00.000Z',
    checkout: {head: sha, tree, clean: true}, planned: ['test/a.test.js'],
    envelope: {node: 'v22.12.0', host: 'lab-host'},
  };
  const badEnd = {
    kind: SECTION_KIND.END, runId: 'lab-1', exitStatus: 0, durationMs: -5,
    results: [{file: 'test/a.test.js', ok: true, assertions: 1, attempts: [{durationMs: -1}]}],
  };
  const goodEnd = {
    kind: SECTION_KIND.END, runId: 'lab-1', exitStatus: 0, durationMs: 42,
    finishedAt: '2026-12-09T10:00:00.042Z',
    results: [buildTimedFileResultRecord('test/a.test.js', {
      ok: true, assertions: 2, elapsedMs: 40,
      startedAt: '2026-12-09T10:00:00.001Z', finishedAt: '2026-12-09T10:00:00.041Z',
    })],
  };
  const appended = relayExecutionReportLines([
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(goodStart)}`,
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(badEnd)}`,
    `${PLACEMENT_EXECUTION_REPORT_PREFIX}${JSON.stringify(goodEnd)}`,
  ], relaySections);
  assert.equal(appended, 2, 'invalid negative timing section dropped; valid start+end relayed');
  const [relayedRun] = readExecutionRuns(relaySections);
  assert.equal(relayedRun.envelope.runnerKind, RUNNER_KIND.LAB_SSH);
  assert.equal(relayedRun.durationMs, 42);
  assert.equal(relayedRun.results[0].attempts[0].durationMs, 40);
});

test('Group 1c: nested-env stripping in run-test-files.js and subtest vs test-file identity separation', (t) => {
  const fixture = createGitFixture(t, 'census-runner-');
  const probe = 'test/env-probe.test.js';
  writeFile(fixture.root, probe, [
    'import assert from \'node:assert/strict\';',
    'import {test} from \'node:test\';',
    'test(\'nested runner env vars are stripped\', () => {',
    `  assert.equal(process.env.${EXECUTION_SECTIONS_ENV}, undefined);`,
    `  assert.equal(process.env.${EXECUTION_CONTEXT_ENV}, undefined);`,
    `  assert.equal(process.env.${EXECUTION_CENSUS_FILE_ENV}, undefined);`,
    '});',
    '',
  ].join('\n'));
  fixture.commit('add env probe');

  const sectionsFile = path.join(fixture.root, 'test-output', 'sections.ndjson');
  const censusFile = path.join(fixture.root, 'test-output', 'census.ndjson');
  const ctx = describeInvocationContext({
    surface: EXECUTION_SURFACE.AUTHOR_VERIFICATION, lane: 'ordinary', jobs: 1,
    obligationMap: {[probe]: [PROOF_OBLIGATION.CHANGED_TEST]},
  }, {});
  const env = {
    ...gitProcessEnvironment(),
    [EXECUTION_SECTIONS_ENV]: sectionsFile,
    [EXECUTION_CONTEXT_ENV]: serializeInvocationContext(ctx),
    [EXECUTION_CENSUS_FILE_ENV]: censusFile,
  };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [RUNNER, '--jobs=1', probe], {
    cwd: fixture.root, env, encoding: UTF8, timeout: 30000,
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const [recordedRun] = readExecutionRuns(sectionsFile);
  assert.equal(recordedRun.complete, true);
  assert.equal(recordedRun.jobs, 1);
  assert.equal(recordedRun.lane, 'ordinary');
  assert.equal(recordedRun.invocation.surface, EXECUTION_SURFACE.AUTHOR_VERIFICATION);
  assert.equal(typeof recordedRun.durationMs, 'number');
  assert.equal(typeof recordedRun.results[0].attempts[0].durationMs, 'number');
  assert.equal(fs.existsSync(censusFile), true, 'runner wrote census journal event');

  // Subtest identity separation: test-file vs test-subtest never collide.
  const fullKey = canonicalItemKey({itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: probe});
  const subA = canonicalItemKey({
    itemKind: EXECUTION_ITEM_KIND.TEST_SUBTEST, id: probe, subtestPattern: '^case-a$',
  });
  const subB = canonicalItemKey({
    itemKind: EXECUTION_ITEM_KIND.TEST_SUBTEST, id: probe, subtestPattern: '^case-b$',
  });
  assert.notEqual(fullKey, subA);
  assert.notEqual(subA, subB);
  assert.equal(subA, `${EXECUTION_ITEM_KIND.TEST_SUBTEST}:${probe}#^case-a$`);
});

// ===========================================================================
// Group 2: 4-Way Repeat Classifier + required_reverification (real Git deps)
// ===========================================================================

test('Group 2: all 4 repeat classes and required_reverification with real Git dependency digests', (t) => {
  const fixture = createGitFixture(t, 'census-classify-');
  writeFile(fixture.root, 'src/a.js', 'export const a = 1;\n');
  writeFile(fixture.root, 'src/b.js', 'export const b = 1;\n');
  writeFile(fixture.root, 'test/a.test.js', 'import {a} from \'../src/a.js\';\nexport {a};\n');
  writeFile(fixture.root, 'test/b.test.js', 'import {b} from \'../src/b.js\';\nexport {b};\n');
  writeSealedGraph(fixture.root, {
    'src/a.js': ['test/a.test.js'],
    'src/b.js': ['test/b.test.js'],
  });
  const c1 = fixture.commit('c1');

  // c2 edits only src/b.js: test/b.test.js dependency digest changes, test/a.test.js is unchanged!
  writeFile(fixture.root, 'src/b.js', 'export const b = 2;\n');
  const c2 = fixture.commit('c2');

  // c3 edits a proof-machinery file: must require reverification for everything!
  writeFile(fixture.root, 'scripts/execution-census/census.js', '// changed machinery\n');
  const c3 = fixture.commit('c3');

  const depA = evaluateDependencyCurrency({
    root: fixture.root, fromSha: c1.sha, toSha: c2.sha,
    itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: 'test/a.test.js',
  });
  assert.equal(depA.changed, false);
  assert.equal(depA.detail, SUB_REASON.DEPENDENCY_DIGEST_UNCHANGED);

  const depB = evaluateDependencyCurrency({
    root: fixture.root, fromSha: c1.sha, toSha: c2.sha,
    itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: 'test/b.test.js',
  });
  assert.equal(depB.changed, true);
  assert.equal(depB.detail, SUB_REASON.DEPENDENCY_DIGEST_CHANGED);

  const depMachinery = evaluateDependencyCurrency({
    root: fixture.root, fromSha: c2.sha, toSha: c3.sha,
    itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: 'test/a.test.js',
  });
  assert.equal(depMachinery.changed, true);
  assert.equal(depMachinery.machineryChanged, true);
  assert.equal(depMachinery.detail, SUB_REASON.PROOF_MACHINERY_CHANGED);

  // 1) Initial
  const firstPassA = makeObs({id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, runId: 'r1'});
  const cInitial = classifyExecutionRepeat(firstPassA, {
    lastPass: null, lastAttempt: null, allAttempts: [],
  }, {root: fixture.root});
  assert.equal(cInitial.repeatClass, REPEAT_CLASS.INITIAL);

  // 2) necessary_retry: in-run retry, lab failover, recovery after failure/interruption
  const failedAttempt = makeObs({
    id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, verdict: EXECUTION_VERDICT.FAIL, runId: 'r0',
  });
  const inRunRetry = makeObs({
    id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, attempt: 2,
    trigger: ATTEMPT_TRIGGER.IN_RUN_RETRY, runId: 'r0',
  });
  assert.equal(classifyExecutionRepeat(inRunRetry, {
    lastPass: null, lastAttempt: failedAttempt, allAttempts: [failedAttempt],
  }, {root: fixture.root}).repeatClass, REPEAT_CLASS.NECESSARY_RETRY);

  const labFailover = makeObs({
    id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, trigger: ATTEMPT_TRIGGER.LAB_FAILOVER,
  });
  const rFailover = classifyExecutionRepeat(labFailover, {
    lastPass: firstPassA, lastAttempt: firstPassA, allAttempts: [firstPassA],
  }, {root: fixture.root});
  assert.equal(rFailover.repeatClass, REPEAT_CLASS.NECESSARY_RETRY);
  assert.equal(rFailover.subReason, SUB_REASON.LAB_FAILOVER);

  // Fresh failure after an earlier pass invalidates lastPass -> next attempt is necessary_retry.
  const freshFail = makeObs({
    id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, verdict: EXECUTION_VERDICT.FAIL, runId: 'r2',
  });
  const recovery = makeObs({id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, runId: 'r3'});
  assert.equal(classifyExecutionRepeat(recovery, {
    lastPass: firstPassA, lastAttempt: freshFail, allAttempts: [firstPassA, freshFail],
  }, {root: fixture.root}).repeatClass, REPEAT_CLASS.NECESSARY_RETRY);

  // 3) required_reverification: changed dep digest, proof machinery, dirty tree, git unavailable
  const passB1 = makeObs({id: 'test/b.test.js', sha: c1.sha, tree: c1.tree, runId: 'rb1'});
  const passB2 = makeObs({id: 'test/b.test.js', sha: c2.sha, tree: c2.tree, runId: 'rb2'});
  const rDepChanged = classifyExecutionRepeat(passB2, {
    lastPass: passB1, lastAttempt: passB1, allAttempts: [passB1],
  }, {root: fixture.root});
  assert.equal(rDepChanged.repeatClass, REPEAT_CLASS.REQUIRED_REVERIFICATION);
  assert.equal(rDepChanged.subReason, SUB_REASON.DEPENDENCY_DIGEST_CHANGED);

  const passA3 = makeObs({id: 'test/a.test.js', sha: c3.sha, tree: c3.tree, runId: 'ra3'});
  const rMachinery = classifyExecutionRepeat(passA3, {
    lastPass: firstPassA, lastAttempt: firstPassA, allAttempts: [firstPassA],
  }, {root: fixture.root});
  assert.equal(rMachinery.repeatClass, REPEAT_CLASS.REQUIRED_REVERIFICATION);
  assert.equal(rMachinery.subReason, SUB_REASON.PROOF_MACHINERY_CHANGED);

  const dirtyObs = makeObs({id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, clean: false});
  assert.equal(classifyExecutionRepeat(dirtyObs, {
    lastPass: firstPassA, lastAttempt: firstPassA, allAttempts: [firstPassA],
  }, {root: fixture.root}).repeatClass, REPEAT_CLASS.REQUIRED_REVERIFICATION);

  const unknownGitObs = makeObs({id: 'test/a.test.js', sha: 'f'.repeat(40), tree: 'e'.repeat(40)});
  assert.equal(classifyExecutionRepeat(unknownGitObs, {
    lastPass: firstPassA, lastAttempt: firstPassA, allAttempts: [firstPassA],
  }, {root: fixture.root}).subReason, SUB_REASON.GIT_UNAVAILABLE);

  // 4) environment_qualification: different runner.kind / envFingerprint naming differing dimensions
  const ciObs = makeObs({
    id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, surface: EXECUTION_SURFACE.HOSTED_CI,
    runner: {kind: RUNNER_KIND.GITHUB_HOSTED, host: 'gh-1', platform: 'linux', arch: 'arm64'},
  });
  const rEnv = classifyExecutionRepeat(ciObs, {
    lastPass: firstPassA, lastAttempt: firstPassA, allAttempts: [firstPassA],
  }, {root: fixture.root});
  assert.equal(rEnv.repeatClass, REPEAT_CLASS.ENVIRONMENT_QUALIFICATION);
  assert.ok(rEnv.differingDimensions.includes(DIMENSION.RUNNER_KIND));
  assert.ok(rEnv.differingDimensions.includes(DIMENSION.ARCH));

  // 5) deliberate_independent_reproduction: distinct verifier actor or explicit force
  const reviewerObs = makeObs({
    id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, surface: EXECUTION_SURFACE.INDEPENDENT_REVIEW,
    invocationId: 'inv-rev-1', verifier: 'subagent:rev-1', actor: 'subagent:rev-1',
  });
  const rReview = classifyExecutionRepeat(reviewerObs, {
    lastPass: firstPassA, lastAttempt: firstPassA, allAttempts: [firstPassA],
  }, {root: fixture.root});
  assert.equal(rReview.repeatClass, REPEAT_CLASS.DELIBERATE_INDEPENDENT_REPRODUCTION);
  assert.equal(rReview.subReason, SUB_REASON.INDEPENDENT_VERIFIER);

  // Same verifier re-running without --force -> unnecessary_duplicate!
  const sameReviewerAgain = makeObs({
    id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, surface: EXECUTION_SURFACE.INDEPENDENT_REVIEW,
    invocationId: 'inv-rev-2', verifier: 'subagent:rev-1', actor: 'subagent:rev-1',
  });
  assert.equal(classifyExecutionRepeat(sameReviewerAgain, {
    lastPass: reviewerObs, lastAttempt: reviewerObs, allAttempts: [firstPassA, reviewerObs],
  }, {root: fixture.root}).repeatClass, REPEAT_CLASS.UNNECESSARY_DUPLICATE);

  const forcedObs = makeObs({
    id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, invocationId: 'inv-force', force: true,
  });
  assert.equal(classifyExecutionRepeat(forcedObs, {
    lastPass: firstPassA, lastAttempt: firstPassA, allAttempts: [firstPassA],
  }, {root: fixture.root}).subReason, SUB_REASON.EXPLICIT_FORCE);

  // 6) unnecessary_duplicate: all 3 sub-reasons
  const dupOverlap = makeObs({
    id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, invocationId: firstPassA.invocationId,
  });
  assert.equal(classifyExecutionRepeat(dupOverlap, {
    lastPass: firstPassA, lastAttempt: firstPassA, allAttempts: [firstPassA],
  }, {root: fixture.root}).subReason, SUB_REASON.SAME_INVOCATION_OVERLAP);

  const dupCrossSurface = makeObs({
    id: 'test/a.test.js', sha: c1.sha, tree: c1.tree,
    surface: EXECUTION_SURFACE.PUBLICATION, invocationId: 'inv-pub-1',
  });
  assert.equal(classifyExecutionRepeat(dupCrossSurface, {
    lastPass: firstPassA, lastAttempt: firstPassA, allAttempts: [firstPassA],
  }, {root: fixture.root}).subReason, SUB_REASON.SAME_SHA_CROSS_SURFACE);

  const dupCrossCommit = makeObs({
    id: 'test/a.test.js', sha: c2.sha, tree: c2.tree, invocationId: 'inv-c2',
  });
  const rDupCommit = classifyExecutionRepeat(dupCrossCommit, {
    lastPass: firstPassA, lastAttempt: firstPassA, allAttempts: [firstPassA],
  }, {root: fixture.root});
  assert.equal(rDupCommit.repeatClass, REPEAT_CLASS.UNNECESSARY_DUPLICATE);
  assert.equal(rDupCommit.subReason, SUB_REASON.CROSS_COMMIT_UNCHANGED_DEPS);
});

// ===========================================================================
// Group 3: All 5 Adversarial Acceptance Invariants
// ===========================================================================

test('Group 3: all 5 adversarial acceptance invariants reject invalid evidence and admit clean reuse', (t) => {
  const fixture = createGitFixture(t, 'census-invariants-');
  writeFile(fixture.root, 'src/a.js', 'export const a = 1;\n');
  writeFile(fixture.root, 'src/b.js', 'export const b = 1;\n');
  writeFile(fixture.root, 'test/a.test.js', 'import {a} from \'../src/a.js\';\nexport {a};\n');
  writeFile(fixture.root, 'test/b.test.js', 'import {b} from \'../src/b.js\';\nexport {b};\n');
  writeSealedGraph(fixture.root, {
    'src/a.js': ['test/a.test.js'],
    'src/b.js': ['test/b.test.js'],
  });
  const c1 = fixture.commit('c1');
  writeFile(fixture.root, 'src/b.js', 'export const b = 2;\n');
  const c2 = fixture.commit('c2');
  writeFile(fixture.root, 'scripts/execution-census/census.js', '// touched\n');
  const c3 = fixture.commit('c3');

  // Non-qualifying observations never pass isQualifyingPass:
  assert.equal(isQualifyingPass(makeObs({verdict: EXECUTION_VERDICT.FAIL})), false);
  assert.equal(isQualifyingPass(makeObs({assertions: 0})), false);
  assert.equal(isQualifyingPass(makeObs({complete: false})), false);
  assert.equal(isQualifyingPass(makeObs({clean: false})), false);
  assert.equal(isQualifyingPass(makeObs({superseded: true})), false);

  const blobsC2 = treeBlobs(fixture.root, c2.sha);
  const digestA = dependencyDigest(['src/a.js', 'test/a.test.js'], blobsC2);

  // Positive control: clean pass on c1 + valid unchanged-dep reuse of test/a.test.js on c2.
  const cleanObs = [
    makeObs({id: 'test/a.test.js', sha: c1.sha, tree: c1.tree, invocationId: 'i1', runId: 'r1'}),
    makeObs({id: 'test/b.test.js', sha: c2.sha, tree: c2.tree, invocationId: 'i2', runId: 'r2'}),
  ];
  const validAudit = auditCensusInvariants({
    root: fixture.root,
    observations: cleanObs,
    reuseClaims: [{
      invocationId: 'i2', sha: c2.sha, tree: c2.tree, itemKind: EXECUTION_ITEM_KIND.TEST_FILE,
      id: 'test/a.test.js', itemKey: 'test-file:test/a.test.js',
      reuseMode: REUSE_MODE.DELTA_CONTINUATION, fromSha: c1.sha, fromTree: c1.tree,
      originRunId: 'r1', dependencyDigest: digestA, producerKind: 'push-gate',
    }],
    reportRecords: [{
      invocationId: 'i2', sha: c2.sha, tree: c2.tree, claimedGreen: true, superseded: false,
      producerKind: 'push-gate', planned: ['test/a.test.js', 'test/b.test.js'],
      runs: [{runId: 'r2', complete: true}], changedPaths: ['src/b.js'],
      deltaContinuation: {fromSha: c1.sha}, reusedProofs: [],
    }],
  });
  assert.equal(validAudit.ok, true, JSON.stringify(validAudit));

  // Adversarial suite triggering ALL 5 invariants simultaneously:
  const badAudit = auditCensusInvariants({
    root: fixture.root,
    observations: [
      // Only a subtest ran for test/subonly.test.js (never satisfies test-file obligation!)
      makeObs({
        itemKind: EXECUTION_ITEM_KIND.TEST_SUBTEST, id: 'test/subonly.test.js',
        subtestPattern: '^only-one$', sha: c2.sha, tree: c2.tree, invocationId: 'inv-bad',
      }),
      // Zero-assertion pass & dirty pass (invalid reuse origins)
      makeObs({
        id: 'test/zero.test.js', sha: c1.sha, tree: c1.tree, assertions: 0, runId: 'r-zero',
      }),
      makeObs({
        id: 'test/dirty.test.js', sha: c1.sha, tree: c1.tree, clean: false, runId: 'r-dirty',
      }),
      // Clean pass of test/b.test.js at c1 (now stale at c2!)
      makeObs({id: 'test/b.test.js', sha: c1.sha, tree: c1.tree, runId: 'r-b1'}),
      // Clean pass of test/a.test.js at c2 (machinery changed at c3!)
      makeObs({id: 'test/a.test.js', sha: c2.sha, tree: c2.tree, runId: 'r-a2'}),
    ],
    reuseClaims: [
      {
        invocationId: 'inv-bad', sha: c2.sha, tree: c2.tree,
        itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: 'test/zero.test.js',
        itemKey: 'test-file:test/zero.test.js', reuseMode: REUSE_MODE.DELTA_CONTINUATION,
        fromSha: c1.sha, fromTree: c1.tree, originRunId: 'r-zero',
      },
      {
        invocationId: 'inv-bad', sha: c2.sha, tree: c2.tree,
        itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: 'test/dirty.test.js',
        itemKey: 'test-file:test/dirty.test.js', reuseMode: REUSE_MODE.DELTA_CONTINUATION,
        fromSha: c1.sha, fromTree: c1.tree, originRunId: 'r-dirty',
      },
      {
        invocationId: 'inv-bad', sha: c2.sha, tree: c2.tree,
        itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: 'test/b.test.js',
        itemKey: 'test-file:test/b.test.js', reuseMode: REUSE_MODE.DELTA_CONTINUATION,
        fromSha: c1.sha, fromTree: c1.tree, originRunId: 'r-b1',
      },
      {
        invocationId: 'inv-c3', sha: c3.sha, tree: c3.tree,
        itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: 'test/a.test.js',
        itemKey: 'test-file:test/a.test.js', reuseMode: REUSE_MODE.DELTA_CONTINUATION,
        fromSha: c2.sha, fromTree: c2.tree, originRunId: 'r-a2', producerKind: 'push-gate',
      },
    ],
    reportRecords: [{
      invocationId: 'inv-bad', sha: c2.sha, tree: c2.tree, claimedGreen: true, superseded: false,
      producerKind: 'push-gate', planned: ['test/subonly.test.js', 'test/missing.test.js'],
      runs: [{runId: 'r-trunc', complete: false}], changedPaths: [], deltaContinuation: null,
      reusedProofs: [],
    }],
  });

  assert.equal(badAudit.ok, false);
  assert.equal(badAudit.unaccountedObligations.length, 2, 'subtest + missing both unaccounted');
  assert.equal(badAudit.invalidReuseClaims.length, 2, 'zero-assertion + dirty reuses rejected');
  assert.ok(badAudit.invalidReuseClaims.every(
    (entry) => entry.detail === AUDIT_PROBLEM.REUSE_NON_QUALIFYING));
  assert.equal(badAudit.staleDependencyReuses.length, 1, 'changed dependency invalidates reuse');
  assert.equal(badAudit.selfAdmittedProofMachinery.length, 1, 'proof machinery refuses self-admission');
  assert.equal(badAudit.interruptedClaimedGreen.length, 1, 'truncated run claimed green flagged');
});

// ===========================================================================
// Group 4: Duration-Weighted Cost Ranking, Unmeasured Count, Multi-Source & CLI
// ===========================================================================

test('Group 4: duration-weighted ranking beats raw count, tracks unmeasuredDurationCount, deduplicates & parses CLI', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'census-rank-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));

  const sha = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const obs = [];
  // Heavy test: 1 initial (120s) + 1 unnecessary duplicate (120s).
  obs.push(makeObs({
    id: 'test/heavy.test.js', sha, tree, durationMs: 120000, cpuMs: 90000,
    surface: EXECUTION_SURFACE.AUTHOR_VERIFICATION, invocationId: 'inv-h1', runId: 'rh1',
    timestamp: '2026-12-09T10:00:00.000Z',
  }));
  obs.push(makeObs({
    id: 'test/heavy.test.js', sha, tree, durationMs: 120000, cpuMs: 90000,
    surface: EXECUTION_SURFACE.PUBLICATION, invocationId: 'inv-h2', runId: 'rh2',
    timestamp: '2026-12-09T10:05:00.000Z',
  }));
  // Fast test: 1 initial (50ms) + 10 unnecessary duplicates (50ms each = 500ms total).
  for (let idx = 0; idx < 11; idx += 1) {
    obs.push(makeObs({
      id: 'test/fast.test.js', sha, tree, durationMs: 50, cpuMs: 10,
      surface: idx === 0 ? EXECUTION_SURFACE.AUTHOR_VERIFICATION : EXECUTION_SURFACE.PUBLICATION,
      invocationId: `inv-f-${idx}`, runId: `rf-${idx}`,
      timestamp: new Date(Date.parse('2026-12-09T10:00:00.000Z') + idx * 1000).toISOString(),
    }));
  }
  // Unmeasured test: explicit null duration (must NOT become 0 in unmeasuredDurationCount).
  obs.push(makeObs({
    id: 'test/unmeasured.test.js', sha, tree, durationMs: null, cpuMs: null,
    invocationId: 'inv-u1', runId: 'ru1', timestamp: '2026-12-09T10:10:00.000Z',
  }));

  const rankedByMs = buildExecutionCensusReport({observations: obs, sort: SORT_MODE.DUPLICATE_MS});
  assert.equal(rankedByMs.schema, CENSUS_REPORT_SCHEMA);
  assert.equal(rankedByMs.topRepeatedItems[0].id, 'test/heavy.test.js',
    '1x 120s duplicate ranks above 10x 50ms duplicates');
  assert.equal(rankedByMs.topRepeatedItems[1].id, 'test/fast.test.js');
  assert.equal(rankedByMs.totals.unnecessaryDuplicateMs, 120500);
  assert.equal(rankedByMs.totals.repeatedWorkerMs, 120500);
  assert.equal(rankedByMs.totals.totalWorkerMs, 240550);
  assert.equal(rankedByMs.totals.unmeasuredDurationCount, 1);
  assert.equal(rankedByMs.byClass[REPEAT_CLASS.UNNECESSARY_DUPLICATE].count, 11);
  assert.equal(rankedByMs.byClass[REPEAT_CLASS.UNNECESSARY_DUPLICATE].workerMs, 120500);
  assert.ok(rankedByMs.crossSurfaceMatrix.some((e) =>
    e.fromSurface === EXECUTION_SURFACE.AUTHOR_VERIFICATION &&
    e.toSurface === EXECUTION_SURFACE.PUBLICATION));

  const rankedByCount = buildExecutionCensusReport({observations: obs, sort: SORT_MODE.COUNT});
  assert.equal(rankedByCount.topRepeatedItems[0].id, 'test/fast.test.js');
  assert.match(formatExecutionCensusSummary(rankedByMs), /unnecessaryDuplicateMs=120500/u);

  // Multi-source ingestion & runId deduplication (journal + archived execution-report + receipt + quest log + acceptance)
  const journal = path.join(scratch, 'events.ndjson');
  const reportFile = path.join(scratch, 'execution-report.json');
  const env = {[EXECUTION_CENSUS_FILE_ENV]: journal};
  const sharedRun = {
    runId: 'shared-run-1', complete: true, exitStatus: 0, durationMs: 250,
    startedAt: '2026-12-09T11:00:00.000Z', finishedAt: '2026-12-09T11:00:00.250Z',
    checkout: {head: sha, tree, clean: true}, planned: ['test/a.test.js'],
    results: [buildTimedFileResultRecord('test/a.test.js', {ok: true, assertions: 3, elapsedMs: 210})],
  };
  const execReport = buildExecutionReport({
    candidate: {sha, tree, clean: true}, producer: {kind: 'publish', id: 'p1'},
    commands: [{label: 'cone', exitStatus: 0}], planned: ['test/a.test.js'], runs: [sharedRun],
  });
  writeExecutionReport(reportFile, execReport);
  appendCensusEvent(scratch, {eventKind: CENSUS_EVENT_KIND.RUN, ...sharedRun}, env);
  archiveExecutionReportToCensus(
    scratch, reportFile, {surface: EXECUTION_SURFACE.PUBLICATION}, env);

  const receiptFile = writeFile(scratch, 'q.receipt.json', JSON.stringify({
    schema: 'test-receipt/1', quest: 'q1', status: 'pass', generatedAt: '2026-12-09T11:01:00.000Z',
    receipts: [{
      id: 'sub1', passed: true, testFile: 'test/a.test.js',
      testNamePattern: '^one$', durationMs: 33, assertions: 1,
    }],
  }));
  const questLog = writeFile(scratch, 'solve/quests/q1/log.ndjson', `${JSON.stringify({
    ts: '2026-12-09T11:02:00.000Z', type: 'verification', verifier: 'subagent:v1',
    verdict: 'approve', at: sha, candidateDigest: 'c'.repeat(64), text: 'verified',
  })}\n`);
  const acceptanceFile = writeFile(scratch, 'acc.report.json', JSON.stringify({
    schemaVersion: 1, timestamp: '2026-12-09T11:03:00.000Z', passed: true,
    manifest: {id: 'smoke'},
    commands: [{
      id: 'cmd1', status: 'PASS',
      startedAt: '2026-12-09T11:03:00.000Z', finishedAt: '2026-12-09T11:03:00.500Z',
    }],
  }));

  const ingested = ingestExecutionObservations({
    cwd: scratch, includeDefaultSources: false,
    inputs: [journal, reportFile, receiptFile, questLog, acceptanceFile],
  });
  const testFileObs = ingested.observations.filter((o) => o.id === 'test/a.test.js' &&
    o.itemKind === EXECUTION_ITEM_KIND.TEST_FILE);
  assert.equal(testFileObs.length, 1, 'same runId across journal + report is deduplicated once');
  assert.ok(ingested.observations.some((o) =>
    o.itemKey === 'test-subtest:test/a.test.js#^one$' && o.durationMs === 33));
  assert.ok(ingested.observations.some((o) =>
    o.itemKey === 'manifest-command:smoke:cmd1' && o.durationMs === 500));
  assert.equal(ingested.verifications.length, 1);
  assert.equal(ingested.verifications[0].verifier, 'subagent:v1');

  const cli = parseCensusCliArgs([
    '--sha', sha, '--surface', EXECUTION_SURFACE.PUBLICATION,
    '--sort', SORT_MODE.REPEATED_MS, '--top', '5', '--input', journal, '--json',
  ]);
  assert.equal(cli.sha, sha);
  assert.equal(cli.top, 5);
  assert.equal(cli.json, true);
  assert.throws(() => parseCensusCliArgs(['--surface', 'nope']), /invalid --surface/u);
});

// ===========================================================================
// Group 5: Backwards Compatibility & Proof-Machinery / Continuation Ownership
// ===========================================================================

test('Group 5: extended execution-report/v1 remains 100% compatible with proof-authority.js and machinery rules', (t) => {
  const fixture = createGitFixture(t, 'census-compat-');
  writeFile(fixture.root, 'test/a.test.js', 'export const a = 1;\n');
  writeFile(fixture.root, 'test/b.test.js', 'export const b = 1;\n');
  const {sha, tree} = fixture.commit('corpus files');

  const files = ['test/a.test.js', 'test/b.test.js'];
  const report = buildExecutionReport({
    candidate: {sha, tree, clean: true, identity: null},
    producer: {kind: 'publish', id: 'compat-1'},
    commands: [{label: 'full-corpus', exitStatus: 0}],
    planned: files,
    runs: [{
      runId: 'compat-run-1', complete: true, exitStatus: 0,
      startedAt: '2026-12-09T12:00:00.000Z', finishedAt: '2026-12-09T12:00:01.000Z',
      durationMs: 1000, jobs: 2, lane: 'ordinary',
      invocation: {surface: EXECUTION_SURFACE.PUBLICATION, invocationId: 'inv-compat'},
      checkout: {head: sha, tree, clean: true},
      envelope: describeEnvelope(fixture.root),
      argv: files, planned: files,
      results: files.map((file) => buildTimedFileResultRecord(file, {
        ok: true, assertions: 3, elapsedMs: 450,
        startedAt: '2026-12-09T12:00:00.050Z', finishedAt: '2026-12-09T12:00:00.500Z',
      })),
    }],
    invocation: {surface: EXECUTION_SURFACE.PUBLICATION, invocationId: 'inv-compat'},
    audits: [{id: 'lint', verdict: EXECUTION_VERDICT.PASS, durationMs: 200}],
    reuses: [],
    timing: {startedAt: '2026-12-09T12:00:00.000Z', finishedAt: '2026-12-09T12:00:01.000Z',
      durationMs: 1000},
  });

  assert.equal(report.schema, EXECUTION_REPORT_SCHEMA);
  const checked = executionReportProblems(report, {sha, tree});
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(Object.keys(checked.summary).sort(), [
    'assertions', 'commands', 'executed', 'passedOnRetry', 'planned', 'reusedProofs', 'runs',
  ], 'summaryOf keys remain 100% backwards-compatible');

  const validated = validatedExecution({
    proofId: CORPUS_FULL_PROOF, sha, report, cwd: fixture.root,
  });
  assert.equal(validated.summary.planned, 2);
  assert.equal(validated.summary.executed, 2);
  assert.equal(validated.summary.assertions, 6);

  // Proof-machinery and continuation-owner registration:
  assert.equal(proofMachineryChanges(['scripts/execution-census/census.js']).length, 1);
  assert.equal(proofMachineryChanges(['scripts/execution-census/classify.js']).length, 1);
  assert.equal(proofMachineryChanges(['scripts/execution-census/ingest.js']).length, 1);
  assert.ok(CONTINUATION_OWNERS.includes('scripts/execution-census/census.js'));
  assert.equal(CENSUS_EVENT_SCHEMA, 'lagrange-execution-census-event/v1');
});
