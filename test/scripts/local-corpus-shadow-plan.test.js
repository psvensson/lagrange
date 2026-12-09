// Track D3 tests: strictly read-only incremental local corpus shadow planner,
// local-corpus sidecars/timing, and false-negative reconciliation oracle.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {IMPACT_CONTRACTS_PATH, MOVIELENS_DATA_RELATIVE_PATH, SAFETY_SPINE_PATH} from '../../scripts/checks/change-selection-constants.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {IMPORT_GRAPH_PATH, IMPORT_GRAPH_SEAL_PATH} from '../../scripts/checks/impact-proof-cone-constants.js';
import {executeLocalCorpus} from '../../scripts/checks/local-corpus-execution.js';
import {LOCAL_CORPUS_STATE, LOCAL_CORPUS_SUFFIX} from '../../scripts/checks/local-corpus-observation.js';
import {buildManifest as buildPrimaryManifest} from '../../scripts/checks/test-primary-classification.js';
import {CONVERGENCE_PROBES_SHARD_PATH, PRIMARY_CLASS_MANIFEST_PATH} from '../../scripts/checks/test-primary-classification-constants.js';
import {RESOURCE_CLASS_EXCLUSIVE, RESOURCE_CLASS_EXTERNAL_TOOLCHAIN, RESOURCE_CLASS_SHARD_PATHS} from '../../scripts/checks/test-resource-classification-constants.js';
import {OBSERVATION_KIND_DIRECTORY, OBSERVATION_KIND_ENV, OBSERVATION_KIND_FILE, SUBSYSTEM_MANIFEST_PATH} from '../../scripts/checks/test-subsystem-classification-constants.js';
import {SHADOW_GLOBAL_REFUSAL, SHADOW_OBLIGATION_REASON, SHADOW_PLAN_SCHEMA, SHADOW_RECONCILIATION_SCHEMA, formatShadowPlanSummary, planLocalCorpusShadow, reconcileLocalCorpusShadow} from '../../scripts/execution-census/local-corpus-shadow-plan.js';
import {TEST_EXECUTION_OBLIGATION} from '../../scripts/test-execution-continuation.js';
import {collectInvalidatedTests, dependencyDigest, indexBlobsByDirectory, invertImporters, testClosurePaths, treeBlobs} from '../../scripts/test-execution-delta.js';
import {EXECUTION_REPORT_SCHEMA, EXECUTION_SECTIONS_ENV, SECTION_KIND, appendExecutionSection} from '../../scripts/test-execution-report.js';
import {describeEnvelope} from '../../scripts/test-execution-sections.js';
import {failedResult, passingResult} from './execution-report-fixture.js';
import {SENTINEL_REGISTRY, SENTINEL_TEST} from './sentinel-impact-registry-fixture.js';

const G = SHADOW_GLOBAL_REFUSAL;
const R = SHADOW_OBLIGATION_REASON;
const UTF8 = 'utf8';
const NOW = 1_760_000_000_000;
const QUIET_HOST = Object.freeze({waitedMs: 0, load: 0.1, skipped: false});
const CLI_SCRIPT = path.resolve('scripts/execution-census/local-corpus-shadow-plan.js');
const GATE_CHECKS = Object.freeze([
  'checkout-preparation', 'gate-command', 'injection-links', 'checkout-integrity',
]);
const SEAL_DIGESTS = Object.freeze({
  schemaVersion: 1,
  importGraphSchemaVersion: 1,
  sourceDigest: '1'.repeat(64),
  producerInputDigest: '2'.repeat(64),
  resolverStateDigest: '3'.repeat(64),
  snapshotDigest: '4'.repeat(64),
});

const TEST_SPINE = 'test/query/spine.test.js';
const TEST_ALPHA = 'test/query/alpha.test.js';
const TEST_BETA = 'test/raft/beta.test.js';
const TEST_GAMMA = 'test/raft/gamma.test.js';
const TEST_PINNED_ENV = 'test/raft/pinned-env.test.js';
const TEST_COUPLED = 'test/transport/coupled-witness.test.js';
const TEST_CONTRACT = 'test/raft/contract-witness.test.js';
const SRC_ALPHA = 'src/query/alpha.js';
const SRC_BETA = 'src/raft/beta.js';
const SRC_GAMMA = 'src/raft/gamma.js';
const SRC_SHARED = 'src/utils/shared.js';
const SRC_WRITER = 'src/cdc/writer.js';
const SRC_READER = 'src/transport/reader.js';
const SRC_CONTRACT = 'src/cli/spec.js';
const DOC_OBSERVED = 'docs/observed-fixture.md';

const BASE_TESTS = Object.freeze([
  TEST_SPINE, TEST_ALPHA, TEST_BETA, TEST_GAMMA, TEST_PINNED_ENV, TEST_COUPLED, TEST_CONTRACT,
]);

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, content, UTF8);
}

function writeTapTiming(root, file, ms) {
  writeFile(root, path.join('.tap/test-results', `${file}.tap`),
    `TAP version 14\nok 1 - ${file}\n1..1\n# time=${ms}ms\n`);
}

function writeGraphFiles(root, importers, seal = SEAL_DIGESTS) {
  writeFile(root, IMPORT_GRAPH_SEAL_PATH, `${JSON.stringify(seal, null, 2)}\n`);
  writeFile(root, IMPORT_GRAPH_PATH, `${JSON.stringify({
    schemaVersion: 1,
    sourceDigest: seal.sourceDigest,
    producerInputDigest: seal.producerInputDigest,
    resolverStateDigest: seal.resolverStateDigest,
    snapshotDigest: seal.snapshotDigest,
    importers,
  }, null, 2)}\n`);
}

function shadowRepoFixture(t, {
  extraTests = {}, extraClasses = {}, extraObservations = {}, extraShards = {}, timings = {},
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-corpus-shadow-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execGit(args, {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Shadow Fixture');
  git('config', 'user.email', 'shadow@example.invalid');
  git('config', 'commit.gpgsign', 'false');

  writeFile(root, '.gitignore', 'test-output/\n.tap/\ndata/\n');
  writeFile(root, 'package.json', `${JSON.stringify({
    name: 'shadow-fixture', version: '1.0.0', type: 'module',
    scripts: {'test:all': 'node scripts/run-classified-test-files.js --primary unit'},
  }, null, 2)}\n`);
  writeFile(root, 'package-lock.json', `${JSON.stringify({
    name: 'shadow-fixture', version: '1.0.0', lockfileVersion: 3,
    packages: {'': {name: 'shadow-fixture', version: '1.0.0'}},
  }, null, 2)}\n`);
  writeFile(root, MOVIELENS_DATA_RELATIVE_PATH, '1\t1\t5\t999\n');

  writeFile(root, SRC_SHARED, 'export const shared = 1;\n');
  writeFile(root, SRC_ALPHA, 'export const alpha = 1;\n');
  writeFile(root, SRC_BETA, 'import {shared} from \'../utils/shared.js\';\nexport const beta = shared;\n');
  writeFile(root, SRC_GAMMA, 'import {shared} from \'../utils/shared.js\';\nexport const gamma = shared;\n');
  writeFile(root, SRC_WRITER, 'export const writer = 1;\n');
  writeFile(root, SRC_READER, 'export const reader = 1;\n');
  writeFile(root, SRC_CONTRACT, 'export const spec = 1;\n');
  writeFile(root, DOC_OBSERVED, 'observed v1\n');
  writeFile(root, 'docs/watched/entry.md', 'watched v1\n');
  writeFile(root, 'src/sentinel/a.js', 'export const a = 1;\n');
  writeFile(root, 'src/sentinel/b.js', 'export const b = 1;\n');
  writeFile(root, SENTINEL_TEST, '// sentinel test\n');

  writeFile(root, TEST_SPINE, '// safety spine test\n');
  writeFile(root, TEST_ALPHA, 'import {alpha} from \'../../src/query/alpha.js\';\nexport {alpha};\n');
  writeFile(root, TEST_BETA, 'import {beta} from \'../../src/raft/beta.js\';\nexport {beta};\n');
  writeFile(root, TEST_GAMMA, 'import {gamma} from \'../../src/raft/gamma.js\';\nexport {gamma};\n');
  writeFile(root, TEST_PINNED_ENV, '// pinned CI env observer\n');
  writeFile(root, TEST_COUPLED, '// zero-import coupled pair witness\n');
  writeFile(root, TEST_CONTRACT, '// zero-import impact contract witness\n');
  for (const [rel, body] of Object.entries(extraTests)) writeFile(root, rel, body);
  for (const [rel, lines] of Object.entries(extraShards)) {
    writeFile(root, rel, `${lines.join('\n')}\n`);
  }

  const classes = {
    [TEST_SPINE]: 'query-sql',
    [TEST_ALPHA]: 'query-sql',
    [TEST_BETA]: 'storage-raft',
    [TEST_GAMMA]: 'storage-raft',
    [TEST_PINNED_ENV]: 'storage-raft',
    [TEST_COUPLED]: 'transport-messaging',
    [TEST_CONTRACT]: 'storage-raft',
    [SENTINEL_TEST]: 'test-infrastructure',
    ...extraClasses,
  };
  const observations = {
    [TEST_GAMMA]: {[OBSERVATION_KIND_FILE]: [DOC_OBSERVED]},
    [TEST_PINNED_ENV]: {[OBSERVATION_KIND_ENV]: ['CI']},
    ...extraObservations,
  };
  writeFile(root, SUBSYSTEM_MANIFEST_PATH, `${JSON.stringify({
    schemaVersion: 1, classes, observations,
  }, null, 2)}\n`);
  writeFile(root, CONVERGENCE_PROBES_SHARD_PATH, '\n');
  writeFile(root, PRIMARY_CLASS_MANIFEST_PATH,
    `${JSON.stringify(buildPrimaryManifest(root), null, 2)}\n`);
  writeFile(root, SAFETY_SPINE_PATH, `${JSON.stringify({tests: [TEST_SPINE]}, null, 2)}\n`);
  writeFile(root, IMPACT_CONTRACTS_PATH, `${JSON.stringify({
    ...SENTINEL_REGISTRY,
    contracts: {
      ...SENTINEL_REGISTRY.contracts,
      customContract: {
        description: 'zero-import contract witness',
        owners: ['src/cli/'],
        tests: [TEST_CONTRACT],
      },
    },
    coupledPairs: {
      ...SENTINEL_REGISTRY.coupledPairs,
      customPair: {
        description: 'zero-import coupled pair witness',
        contract: 'customContract',
        endpoints: [
          {id: 'writer', owners: [SRC_WRITER]},
          {id: 'reader', owners: [SRC_READER]},
        ],
        witnessTests: [TEST_COUPLED],
      },
    },
  }, null, 2)}\n`);

  const importers = {
    [SRC_ALPHA]: [TEST_ALPHA],
    [SRC_BETA]: [TEST_BETA],
    [SRC_GAMMA]: [TEST_GAMMA],
    [SRC_SHARED]: [SRC_BETA, SRC_GAMMA],
  };
  writeGraphFiles(root, importers);

  const allPlanned = [...BASE_TESTS, ...Object.keys(extraTests)].sort();
  for (const file of allPlanned) writeTapTiming(root, file, timings[file] ?? 1000);

  const commit = (message) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return {sha: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}')};
  };
  const c1 = commit('base candidate');
  return {root, git, commit, allPlanned, importers, observations, c1};
}

function buildSourceReport(fx, commit, {
  planned = fx.allPlanned,
  env = process.env,
  envelope = null,
  results = null,
  commands = null,
  runs = null,
  candidate = null,
  continuation = null,
  deltaContinuation = null,
  startedAt = NOW - 5000,
  finishedAt = NOW - 1000,
} = {}) {
  const envObj = envelope ?? describeEnvelope(fx.root, env, {prepared: true});
  const runId = `run-${commit.sha.slice(0, 8)}-1`;
  const runResults = results ?? planned.map((file) => passingResult(file, 4));
  const reportRuns = runs ?? [{
    runId, complete: true,
    checkout: {head: commit.sha, tree: commit.tree, clean: true},
    envelope: envObj, planned: [...planned], results: runResults,
  }];
  const reportCommands = commands ?? [{
    label: 'local-corpus', argv: ['node', 'scripts/checks/push-gate-corpus-worktree.js'],
    exitStatus: 0, obligation: TEST_EXECUTION_OBLIGATION, runs: [runId],
    startedAt, finishedAt, durationMs: finishedAt - startedAt,
  }];
  return {
    schema: EXECUTION_REPORT_SCHEMA,
    candidate: candidate ?? {sha: commit.sha, tree: commit.tree, clean: true},
    producer: {kind: 'local-corpus', id: 'pid-1'},
    commands: reportCommands,
    planned: [...planned],
    reusedProofs: [],
    runs: reportRuns,
    ...(continuation ? {continuation} : {}),
    ...(deltaContinuation ? {deltaContinuation} : {}),
  };
}

function writeReportPair(stateDir, sha, report, state = null) {
  fs.mkdirSync(stateDir, {recursive: true});
  const reportPath = path.join(stateDir, `${sha}${LOCAL_CORPUS_SUFFIX.REPORT}`);
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, UTF8);
  let statePath = null;
  if (state) {
    statePath = path.join(stateDir, `${sha}${LOCAL_CORPUS_SUFFIX.STATE}`);
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, UTF8);
  }
  return {reportPath, statePath};
}

function byFile(entries) {
  return new Map(entries.map((entry) => [entry.file, entry]));
}

function hasReason(map, file, code) {
  assert.ok(map.get(file).reasons.includes(code), `${file} expected reason ${code}`);
}

function hasRefusal(plan, code, label = code) {
  assert.ok(plan.globalRefusals.some((r) => r.code === code), `${label} expected refusal ${code}`);
}

// ---- Suite 1: Valid bounded A->B control, provenance, savings, CLI & dirIndex ----

test('Suite 1: valid A->B control produces exact disjoint union, provenance, savings, summary, and CLI output', (t) => {
  const timings = {
    [TEST_SPINE]: 500, [TEST_ALPHA]: 2000, [TEST_BETA]: 4000,
    [TEST_GAMMA]: 3000, [TEST_PINNED_ENV]: 1000, [TEST_COUPLED]: 2000, [TEST_CONTRACT]: 1000,
  };
  const fx = shadowRepoFixture(t, {timings});
  const env = {CI: 'true'};
  const sourceReport = buildSourceReport(fx, fx.c1, {env});
  const stateDir = path.join(fx.root, '.git/lagrange-local-corpus');
  const {reportPath, statePath} = writeReportPair(stateDir, fx.c1.sha, sourceReport, {
    sha: fx.c1.sha, state: LOCAL_CORPUS_STATE.GREEN, startedAt: NOW - 5000, finishedAt: NOW - 1000,
  });

  writeFile(fx.root, SRC_ALPHA, 'export const alpha = 2;\n');
  const c2 = fx.commit('modify alpha only');

  const plan = planLocalCorpusShadow({
    root: fx.root, fromSha: fx.c1.sha, toSha: c2.sha,
    sourceReportPath: reportPath, sourceStatePath: statePath,
    planned: fx.allPlanned, env, now: NOW,
  });

  assert.equal(plan.schema, SHADOW_PLAN_SCHEMA);
  assert.equal(plan.authoritative, false);
  assert.equal(plan.mintsReceipt, false);
  assert.equal(plan.skipsExecution, false);
  assert.equal(plan.admitted, true);
  assert.deepEqual(plan.globalRefusals, []);

  // Exact disjoint union: proposedReused U proposedRemaining == fullPlan.
  const reusedMap = byFile(plan.proposedReused);
  const remMap = byFile(plan.proposedRemaining);
  assert.equal(plan.proposedReusedCount + plan.proposedRemainingCount, plan.fullPlanCount);
  for (const file of fx.allPlanned) {
    assert.equal(reusedMap.has(file) !== remMap.has(file), true, `disjoint partition for ${file}`);
  }

  // Spine is mandatory; alpha is invalidated by src/query/alpha.js; the other 5 are reusable.
  assert.deepEqual([...remMap.keys()].sort(), [TEST_ALPHA, TEST_SPINE].sort());
  hasReason(remMap, TEST_SPINE, R.MANDATORY_SAFETY_SPINE);
  hasReason(remMap, TEST_ALPHA, R.INVALIDATED_IMPORT_OR_OBSERVER);
  hasReason(remMap, TEST_ALPHA, R.INVALIDATED_DEPENDENCY_DIGEST);

  // Verify provenance and indexBlobsByDirectory parity against direct delta helpers.
  const blobsTo = treeBlobs(fx.root, c2.sha);
  const imports = invertImporters(fx.importers);
  const dirIndex = indexBlobsByDirectory(blobsTo);
  const betaClosureIndexed = testClosurePaths(
    TEST_BETA, imports, fx.observations, blobsTo, dirIndex);
  const betaClosureDirect = testClosurePaths(TEST_BETA, imports, fx.observations, blobsTo);
  assert.deepEqual(betaClosureIndexed, betaClosureDirect);
  const betaReused = reusedMap.get(TEST_BETA);
  assert.deepEqual(betaReused, {
    file: TEST_BETA, fromSha: fx.c1.sha, fromTree: fx.c1.tree,
    runId: `run-${fx.c1.sha.slice(0, 8)}-1`,
    dependencyDigest: dependencyDigest(betaClosureIndexed, blobsTo),
    assertions: 4, lane: 'ordinary', estimatedMs: 4000,
    reason: R.REUSABLE_UNCHANGED_CLEAN_PASS,
  });
  const directInv = collectInvalidatedTests({
    changedPaths: [SRC_ALPHA], dailyPlan: {tests: []}, importers: fx.importers,
    manifest: {classes: {[TEST_ALPHA]: 'query-sql'}, observations: fx.observations},
  });
  assert.equal(directInv.has(TEST_ALPHA), true);
  assert.equal(directInv.has(TEST_BETA), false);

  // Exact CPU and single-host wall savings (ordinary jobs=4).
  assert.equal(plan.savings.fullCpuMs, 13500);
  assert.equal(plan.savings.remainingCpuMs, 2500);
  assert.equal(plan.savings.savedCpuMs, 11000);
  assert.equal(plan.savings.savedCpuRatio, Number((11000 / 13500).toFixed(4)));
  assert.equal(plan.savings.fullSingleHostWallMs, 4000);
  assert.equal(plan.savings.remainingSingleHostWallMs, 2000);
  assert.equal(plan.savings.savedSingleHostWallMs, 2000);
  assert.equal(plan.savings.byLane.ordinary.reusedCount, 5);
  assert.equal(plan.reasonCounts[R.REUSABLE_UNCHANGED_CLEAN_PASS], 5);

  const summary = formatShadowPlanSummary(plan);
  assert.match(summary, /SHADOW ONLY/);
  assert.match(summary, /admitted=true/);
  assert.match(summary, /saved|savings: cpu=11000ms\/13500ms/);

  // CLI read-only verification (--json, summary, and usage error exit code 2).
  const cliEnv = {PATH: process.env.PATH, CI: 'true'};
  const cliJson = spawnSync(process.execPath, [
    CLI_SCRIPT, '--from', fx.c1.sha, '--to', c2.sha,
    '--source-report', reportPath, '--source-state', statePath, '--root', fx.root, '--json',
  ], {encoding: UTF8, env: cliEnv});
  assert.equal(cliJson.status, 0, cliJson.stderr);
  const parsed = JSON.parse(cliJson.stdout);
  assert.equal(parsed.schema, SHADOW_PLAN_SCHEMA);
  assert.equal(parsed.authoritative, false);
  assert.equal(parsed.mintsReceipt, false);
  assert.equal(parsed.skipsExecution, false);
  assert.equal(parsed.admitted, true);
  assert.equal(parsed.proposedReusedCount, 5);

  const cliText = spawnSync(process.execPath, [
    CLI_SCRIPT, '--from', fx.c1.sha, '--to', c2.sha,
    '--source-report', reportPath, '--root', fx.root,
  ], {encoding: UTF8, env: cliEnv});
  assert.equal(cliText.status, 0, cliText.stderr);
  assert.match(cliText.stdout, /SHADOW ONLY/);

  const cliBad = spawnSync(process.execPath, [CLI_SCRIPT, '--from', fx.c1.sha], {encoding: UTF8});
  assert.equal(cliBad.status, 2);
});

// ---- Suite 2: Direct + transitive dependency, changed test, and observed file ----

test('Suite 2: transitive dependency, direct test edit, and observed inert file each invalidate accurately', (t) => {
  // 2a: Transitive import src/utils/shared.js invalidates beta & gamma, not alpha.
  const fx1 = shadowRepoFixture(t);
  const r1 = buildSourceReport(fx1, fx1.c1);
  writeFile(fx1.root, SRC_SHARED, 'export const shared = 2;\n');
  const c2a = fx1.commit('change transitive shared dep');
  const p1 = planLocalCorpusShadow({
    root: fx1.root, fromSha: fx1.c1.sha, toSha: c2a.sha,
    sourceReport: r1, planned: fx1.allPlanned, now: NOW,
  });
  assert.equal(p1.admitted, true);
  const rem1 = byFile(p1.proposedRemaining);
  hasReason(rem1, TEST_BETA, R.INVALIDATED_IMPORT_OR_OBSERVER);
  hasReason(rem1, TEST_BETA, R.INVALIDATED_DEPENDENCY_DIGEST);
  hasReason(rem1, TEST_GAMMA, R.INVALIDATED_IMPORT_OR_OBSERVER);
  assert.equal(byFile(p1.proposedReused).has(TEST_ALPHA), true);

  // 2b: Changed test file invalidates only that test with INVALIDATED_CHANGED_TEST.
  const fx2 = shadowRepoFixture(t);
  const r2 = buildSourceReport(fx2, fx2.c1);
  writeFile(fx2.root, TEST_BETA, 'import {beta} from \'../../src/raft/beta.js\';\nexport {beta}; // edited\n');
  const c2b = fx2.commit('edit beta test');
  const p2 = planLocalCorpusShadow({
    root: fx2.root, fromSha: fx2.c1.sha, toSha: c2b.sha,
    sourceReport: r2, planned: fx2.allPlanned, now: NOW,
  });
  assert.equal(p2.admitted, true);
  hasReason(byFile(p2.proposedRemaining), TEST_BETA, R.INVALIDATED_CHANGED_TEST);
  assert.equal(byFile(p2.proposedReused).has(TEST_GAMMA), true);

  // 2c: Changed inert observed file docs/observed-fixture.md invalidates gamma only.
  const fx3 = shadowRepoFixture(t);
  const r3 = buildSourceReport(fx3, fx3.c1);
  writeFile(fx3.root, DOC_OBSERVED, 'observed v2\n');
  const c2c = fx3.commit('edit observed doc');
  const p3 = planLocalCorpusShadow({
    root: fx3.root, fromSha: fx3.c1.sha, toSha: c2c.sha,
    sourceReport: r3, planned: fx3.allPlanned, now: NOW,
  });
  assert.equal(p3.admitted, true);
  const rem3 = byFile(p3.proposedRemaining);
  hasReason(rem3, TEST_GAMMA, R.INVALIDATED_IMPORT_OR_OBSERVER);
  hasReason(rem3, TEST_GAMMA, R.INVALIDATED_DEPENDENCY_DIGEST);
  assert.equal(byFile(p3.proposedReused).has(TEST_BETA), true);
});

// ---- Suite 3: Committed-selection non-import coupling ----

test('Suite 3: committed-selection coupled pair and impact contract invalidate witnesses with zero import edges', (t) => {
  // 3a: Coupled pair endpoint src/cdc/writer.js widens opposite transport-messaging subsystem.
  const fx1 = shadowRepoFixture(t);
  const r1 = buildSourceReport(fx1, fx1.c1);
  writeFile(fx1.root, SRC_WRITER, 'export const writer = 2;\n');
  const c2 = fx1.commit('change coupled writer');
  const p1 = planLocalCorpusShadow({
    root: fx1.root, fromSha: fx1.c1.sha, toSha: c2.sha,
    sourceReport: r1, planned: fx1.allPlanned, now: NOW,
  });
  assert.equal(p1.admitted, true);
  hasReason(byFile(p1.proposedRemaining), TEST_COUPLED, R.INVALIDATED_COMMITTED_SELECTION);
  assert.equal(byFile(p1.proposedReused).has(TEST_ALPHA), true);
  assert.equal(byFile(p1.proposedReused).has(TEST_BETA), true);

  // 3b: Impact-contract owner src/cli/spec.js invalidates zero-import TEST_CONTRACT.
  const fx2 = shadowRepoFixture(t);
  const r2 = buildSourceReport(fx2, fx2.c1);
  writeFile(fx2.root, SRC_CONTRACT, 'export const spec = 2;\n');
  const c3 = fx2.commit('change contract owner');
  const p2 = planLocalCorpusShadow({
    root: fx2.root, fromSha: fx2.c1.sha, toSha: c3.sha,
    sourceReport: r2, planned: fx2.allPlanned, now: NOW,
  });
  assert.equal(p2.admitted, true);
  hasReason(byFile(p2.proposedRemaining), TEST_CONTRACT, R.INVALIDATED_COMMITTED_SELECTION);
  assert.equal(byFile(p2.proposedReused).has(TEST_ALPHA), true);
  assert.equal(byFile(p2.proposedReused).has(TEST_BETA), true);
});

// ---- Suite 4: Proof machinery edits refuse globally ----

test('Suite 4: any proof machinery or corpus/nightly/retention owner change refuses all reuse globally', (t) => {
  const machineryPaths = [
    'scripts/run-test-files.js',
    'scripts/checks/local-corpus-observation.js',
    'scripts/execution-census/local-corpus-shadow-plan.js',
    'scripts/lab/nightly-corpus.js',
    'scripts/solve/nightly-loop.js',
    'scripts/nightly-lab-runner.js',
    'scripts/test-execution-retention.js',
  ];
  for (const rel of machineryPaths) {
    const fx = shadowRepoFixture(t);
    const report = buildSourceReport(fx, fx.c1);
    writeFile(fx.root, rel, '// proof machinery edit\n');
    const c2 = fx.commit(`touch ${rel}`);
    const plan = planLocalCorpusShadow({
      root: fx.root, fromSha: fx.c1.sha, toSha: c2.sha,
      sourceReport: report, planned: fx.allPlanned, now: NOW,
    });
    assert.equal(plan.admitted, false, `${rel} must refuse globally`);
    assert.deepEqual(plan.proposedReused, [], `${rel} must reuse 0 files`);
    assert.equal(plan.proposedRemainingCount, fx.allPlanned.length);
    hasRefusal(plan, G.PROOF_MACHINERY_CHANGED, rel);
  }

  // Injectable continuationOwners also triggers PROOF_MACHINERY_CHANGED.
  const fxExtra = shadowRepoFixture(t);
  const rExtra = buildSourceReport(fxExtra, fxExtra.c1);
  const customOwner = 'scripts/custom-continuation-owner.js';
  writeFile(fxExtra.root, customOwner, '// injected owner\n');
  const cExtra = fxExtra.commit('touch injected owner');
  const pExtra = planLocalCorpusShadow({
    root: fxExtra.root, fromSha: fxExtra.c1.sha, toSha: cExtra.sha,
    sourceReport: rExtra, planned: fxExtra.allPlanned, now: NOW,
    continuationOwners: [customOwner],
  });
  assert.equal(pExtra.admitted, false);
  hasRefusal(pExtra, G.PROOF_MACHINERY_CHANGED, customOwner);
});

// ---- Suite 5: Global/untracked inputs, envelope mismatch, TTL & seal integrity ----

test('Suite 5: global inputs, dataset/envelope drift, expired TTL, invalid range, and unsealed graph refuse globally', (t) => {
  // 5a: package.json, package-lock.json, and src/test-helpers/* -> GLOBAL_INPUT_CHANGED.
  for (const [rel, body] of [
    ['package.json', `${JSON.stringify({name: 'shadow-fixture', version: '2.0.0', type: 'module', dependencies: {x: '1.0.0'}}, null, 2)}\n`],
    ['package-lock.json', `${JSON.stringify({name: 'shadow-fixture', version: '1.0.0', lockfileVersion: 3, packages: {'': {name: 'shadow-fixture', version: '1.0.0'}, 'node_modules/x': {version: '1.0.0'}}}, null, 2)}\n`],
    ['src/test-helpers/harness.js', 'export const helper = 2;\n'],
  ]) {
    const fx = shadowRepoFixture(t);
    const report = buildSourceReport(fx, fx.c1);
    writeFile(fx.root, rel, body);
    const c2 = fx.commit(`edit ${rel}`);
    const plan = planLocalCorpusShadow({
      root: fx.root, fromSha: fx.c1.sha, toSha: c2.sha,
      sourceReport: report, planned: fx.allPlanned, now: NOW,
    });
    assert.equal(plan.admitted, false, `${rel} must refuse`);
    assert.deepEqual(plan.proposedReused, []);
    hasRefusal(plan, G.GLOBAL_INPUT_CHANGED, rel);
  }

  // 5b: Mutated untracked movielens dataset on disk -> GLOBAL_INPUT_CHANGED + ENVELOPE_INCOMPATIBLE.
  const fxMl = shadowRepoFixture(t);
  const rMl = buildSourceReport(fxMl, fxMl.c1);
  writeFile(fxMl.root, SRC_ALPHA, 'export const alpha = 3;\n');
  const cMl = fxMl.commit('alpha change');
  writeFile(fxMl.root, MOVIELENS_DATA_RELATIVE_PATH, '1\t1\t1\t999\n');
  const pMl = planLocalCorpusShadow({
    root: fxMl.root, fromSha: fxMl.c1.sha, toSha: cMl.sha,
    sourceReport: rMl, planned: fxMl.allPlanned, now: NOW,
  });
  assert.equal(pMl.admitted, false);
  hasRefusal(pMl, G.GLOBAL_INPUT_CHANGED, 'movielens');
  hasRefusal(pMl, G.ENVELOPE_INCOMPATIBLE, 'movielens');

  // 5c: Mismatched NODE_OPTIONS / host / node / lockInstalledDigest -> ENVELOPE_INCOMPATIBLE.
  const fxEnv = shadowRepoFixture(t);
  const baseEnv = describeEnvelope(
    fxEnv.root, {NODE_OPTIONS: '--max-old-space-size=2048'}, {prepared: true});
  const rEnv = buildSourceReport(fxEnv, fxEnv.c1, {envelope: {...baseEnv, host: 'other-host'}});
  writeFile(fxEnv.root, SRC_ALPHA, 'export const alpha = 4;\n');
  const cEnv = fxEnv.commit('alpha change');
  const pEnv = planLocalCorpusShadow({
    root: fxEnv.root, fromSha: fxEnv.c1.sha, toSha: cEnv.sha,
    sourceReport: rEnv, planned: fxEnv.allPlanned,
    env: {NODE_OPTIONS: '--max-old-space-size=4096'}, now: NOW,
  });
  assert.equal(pEnv.admitted, false);
  hasRefusal(pEnv, G.ENVELOPE_INCOMPATIBLE, 'env');

  // 5d: Expired TTL -> SOURCE_EXPIRED.
  const fxTtl = shadowRepoFixture(t);
  const rTtl = buildSourceReport(fxTtl, fxTtl.c1, {
    startedAt: NOW - 48 * 3600 * 1000, finishedAt: NOW - 47 * 3600 * 1000,
  });
  writeFile(fxTtl.root, SRC_ALPHA, 'export const alpha = 5;\n');
  const cTtl = fxTtl.commit('alpha change');
  const pTtl = planLocalCorpusShadow({
    root: fxTtl.root, fromSha: fxTtl.c1.sha, toSha: cTtl.sha,
    sourceReport: rTtl, planned: fxTtl.allPlanned, now: NOW,
  });
  assert.equal(pTtl.admitted, false);
  hasRefusal(pTtl, G.SOURCE_EXPIRED, 'ttl');

  // 5e: Unsealed / mismatched import graph -> IMPACT_METADATA_UNAVAILABLE.
  const fxSeal = shadowRepoFixture(t);
  const rSeal = buildSourceReport(fxSeal, fxSeal.c1);
  writeFile(fxSeal.root, SRC_ALPHA, 'export const alpha = 6;\n');
  const cSeal = fxSeal.commit('alpha change');
  fs.rmSync(path.join(fxSeal.root, IMPORT_GRAPH_PATH));
  const pSeal = planLocalCorpusShadow({
    root: fxSeal.root, fromSha: fxSeal.c1.sha, toSha: cSeal.sha,
    sourceReport: rSeal, planned: fxSeal.allPlanned, now: NOW,
  });
  assert.equal(pSeal.admitted, false);
  hasRefusal(pSeal, G.IMPACT_METADATA_UNAVAILABLE, 'seal');

  // 5f: Identical or invalid SHAs -> INVALID_COMMIT_RANGE.
  const pBadRange = planLocalCorpusShadow({
    root: fxSeal.root, fromSha: fxSeal.c1.sha, toSha: fxSeal.c1.sha,
    sourceReport: rSeal, planned: fxSeal.allPlanned, now: NOW,
  });
  assert.equal(pBadRange.admitted, false);
  hasRefusal(pBadRange, G.INVALID_COMMIT_RANGE, 'same-sha');
});

// ---- Suite 6: Source disqualifiers, SIGTERM supersession, non-test/untyped/dirty ----

test('Suite 6: failed, zero-assertion, retried, interrupted, SIGTERM-superseded, dirty, and delta sources cannot satisfy', (t) => {
  // 6a: Per-file source disqualifiers on an otherwise clean source with verified gate section.
  const fx = shadowRepoFixture(t);
  writeFile(fx.root, SRC_ALPHA, 'export const alpha = 10;\n');
  const c2 = fx.commit('alpha change');
  const envObj = describeEnvelope(fx.root, process.env, {prepared: true});
  const verifiedGate = [{
    kind: SECTION_KIND.GATE, commandStatus: 1,
    checks: GATE_CHECKS.map((obligation) => ({obligation, ok: true})),
  }];
  const zeroAtt = [{attempt: 1, ok: true, assertions: 0, reasons: []}];
  const run1 = {
    runId: 'run-clean-1', complete: false,
    checkout: {head: fx.c1.sha, tree: fx.c1.tree, clean: true},
    envelope: envObj,
    planned: [TEST_ALPHA, TEST_BETA, TEST_GAMMA, TEST_PINNED_ENV, TEST_COUPLED],
    settled: [
      failedResult(TEST_BETA, 1),
      {file: TEST_GAMMA, ok: true, assertions: 0, attempts: zeroAtt},
      {file: TEST_PINNED_ENV, ok: true, assertions: 3, attempts: [
        {attempt: 1, ok: false, assertions: 1, reasons: ['flaky']},
        {attempt: 2, ok: true, assertions: 3, reasons: []},
      ]},
    ],
  };
  const runDirty = {
    runId: 'run-dirty-2', complete: true,
    checkout: {head: fx.c1.sha, tree: fx.c1.tree, clean: false},
    envelope: envObj, planned: [TEST_ALPHA], results: [passingResult(TEST_ALPHA, 3)],
  };
  const srcReport = buildSourceReport(fx, fx.c1, {
    runs: [run1, runDirty],
    commands: [{
      label: 'local-corpus', argv: ['node'], exitStatus: 1,
      obligation: TEST_EXECUTION_OBLIGATION, runs: ['run-clean-1'],
      startedAt: NOW - 4000, finishedAt: NOW - 1000, durationMs: 3000,
    }],
  });
  const p6a = planLocalCorpusShadow({
    root: fx.root, fromSha: fx.c1.sha, toSha: c2.sha,
    sourceReport: srcReport, sourceGateSections: verifiedGate,
    planned: fx.allPlanned, now: NOW,
  });
  assert.equal(p6a.admitted, true);
  assert.deepEqual(p6a.proposedReused, []);
  const rem = byFile(p6a.proposedRemaining);
  hasReason(rem, TEST_BETA, R.SOURCE_FAILED);
  hasReason(rem, TEST_GAMMA, R.SOURCE_ZERO_ASSERTIONS);
  hasReason(rem, TEST_PINNED_ENV, R.SOURCE_PASSED_ON_RETRY);
  hasReason(rem, TEST_COUPLED, R.SOURCE_INTERRUPTED);
  hasReason(rem, TEST_CONTRACT, R.SOURCE_NOT_EXECUTED);
  hasReason(rem, TEST_ALPHA, R.SOURCE_RUN_CHECKOUT_INVALID);

  // Cross-run continuation pass also disqualifies with SOURCE_PASSED_ON_RETRY.
  const rCont = buildSourceReport(fx, fx.c1, {continuation: {files: [TEST_BETA], rounds: []}});
  const pCont = planLocalCorpusShadow({
    root: fx.root, fromSha: fx.c1.sha, toSha: c2.sha,
    sourceReport: rCont, planned: fx.allPlanned, now: NOW,
  });
  assert.equal(pCont.admitted, true);
  hasReason(byFile(pCont.proposedRemaining), TEST_BETA, R.SOURCE_PASSED_ON_RETRY);

  // 6b: SIGTERM-superseded run lacking SECTION_KIND.GATE -> refuses globally + diagnostic.
  const fxSig = shadowRepoFixture(t, {timings: {[TEST_BETA]: 2500, [TEST_GAMMA]: 1500}});
  writeFile(fxSig.root, SRC_ALPHA, 'export const alpha = 11;\n');
  const c2Sig = fxSig.commit('alpha edit');
  const sigDir = path.join(fxSig.root, '.git/lagrange-local-corpus');
  const sigSec = path.join(sigDir, `${fxSig.c1.sha}${LOCAL_CORPUS_SUFFIX.SECTIONS}`);
  const sigRunId = 'run-sigterm-1';
  appendExecutionSection(sigSec, {
    kind: SECTION_KIND.START, runId: sigRunId, planned: fxSig.allPlanned, argv: [],
    checkout: {head: fxSig.c1.sha, tree: fxSig.c1.tree, clean: true},
    envelope: describeEnvelope(fxSig.root, process.env, {prepared: true}),
  });
  for (const f of [TEST_BETA, TEST_GAMMA]) {
    appendExecutionSection(sigSec, {
      kind: SECTION_KIND.FILE, runId: sigRunId, result: passingResult(f, 2),
    });
  }
  const pSig = planLocalCorpusShadow({
    root: fxSig.root, fromSha: fxSig.c1.sha, toSha: c2Sig.sha,
    sourceReport: null, sourceSectionsPath: sigSec,
    sourceState: {
      sha: fxSig.c1.sha, state: LOCAL_CORPUS_STATE.SUPERSEDED, signal: 'SIGTERM',
      startedAt: NOW - 3000,
    },
    planned: fxSig.allPlanned, now: NOW,
  });
  assert.equal(pSig.admitted, false);
  assert.deepEqual(pSig.proposedReused, []);
  hasRefusal(pSig, G.SOURCE_SUPERSEDED_OR_INTERRUPTED_UNVERIFIED, 'sigterm');
  assert.deepEqual(pSig.unverifiedInterruptedDiagnostic, {
    settledPassCount: 2, estimatedCpuMs: 4000,
  });
  assert.match(formatShadowPlanSummary(pSig), /unverified-interrupted-diagnostic \(NON-AUTHORITATIVE\)/);

  // 6c: Failed non-test obligation, untyped failure, dirty candidate, and delta source.
  const badCases = [
    [G.SOURCE_NON_TEST_OBLIGATION_FAILED, {commands: [{
      label: 'local-corpus', argv: ['node'], exitStatus: 1, obligation: 'checkout-integrity',
      startedAt: NOW - 2000, finishedAt: NOW - 1000, durationMs: 1000,
    }]}],
    [G.SOURCE_UNTYPED_FAILURE, {commands: [{label: 'local-corpus', argv: ['node'], exitStatus: 1}]}],
    [G.SOURCE_REPORT_UNAVAILABLE_OR_INVALID, {
      candidate: {sha: fx.c1.sha, tree: fx.c1.tree, clean: false},
    }],
    [G.SOURCE_REPORT_UNAVAILABLE_OR_INVALID, {deltaContinuation: {fromSha: 'b'.repeat(40)}}],
  ];
  for (const [code, overrides] of badCases) {
    const plan = planLocalCorpusShadow({
      root: fx.root, fromSha: fx.c1.sha, toSha: c2.sha,
      sourceReport: buildSourceReport(fx, fx.c1, overrides), planned: fx.allPlanned, now: NOW,
    });
    assert.equal(plan.admitted, false);
    hasRefusal(plan, code);
  }
});

// ---- Suite 7: Mandatory always-run floor & pinned vs unpinned env ----

test('Suite 7: mandatory floor categories and unpinned env observers stay mandatory while pinned env stays reusable', (t) => {
  const TEST_TOOLCHAIN = 'test/raft/toolchain.test.js';
  const TEST_EXCLUSIVE = 'test/raft/exclusive.test.js';
  const TEST_DOCKER = 'test/raft/docker-req.test.js';
  const TEST_DIR_OBS = 'test/raft/dir-obs.test.js';
  const TEST_WHOLE_AREA = 'test/scripts/tooling.test.js';
  const TEST_UNPINNED_ENV = 'test/raft/unpinned-env.test.js';

  const fx = shadowRepoFixture(t, {
    extraTests: {
      [TEST_TOOLCHAIN]: '// external toolchain test\n',
      [TEST_EXCLUSIVE]: '// exclusive resource test\n',
      [TEST_DOCKER]: 'import {spawnSync} from \'node:child_process\';\nspawnSync(\'docker\', [\'version\']);\n',
      [TEST_DIR_OBS]: '// directory observer test\n',
      [TEST_WHOLE_AREA]: '// whole-repo scripts test\n',
      [TEST_UNPINNED_ENV]: '// unpinned env observer test\n',
    },
    extraClasses: {
      [TEST_TOOLCHAIN]: 'storage-raft',
      [TEST_EXCLUSIVE]: 'storage-raft',
      [TEST_DOCKER]: 'storage-raft',
      [TEST_DIR_OBS]: 'storage-raft',
      [TEST_WHOLE_AREA]: 'test-infrastructure',
      [TEST_UNPINNED_ENV]: 'storage-raft',
    },
    extraObservations: {
      [TEST_DIR_OBS]: {[OBSERVATION_KIND_DIRECTORY]: ['docs/watched']},
      [TEST_UNPINNED_ENV]: {[OBSERVATION_KIND_ENV]: ['CUSTOM_UNPINNED_VAR']},
    },
    extraShards: {
      [RESOURCE_CLASS_SHARD_PATHS[RESOURCE_CLASS_EXTERNAL_TOOLCHAIN]]: [TEST_TOOLCHAIN],
      [RESOURCE_CLASS_SHARD_PATHS[RESOURCE_CLASS_EXCLUSIVE]]: [TEST_EXCLUSIVE],
    },
  });
  const env = {CI: '1'};
  const sourceReport = buildSourceReport(fx, fx.c1, {env});
  writeFile(fx.root, SRC_ALPHA, 'export const alpha = 20;\n');
  const c2 = fx.commit('narrow alpha change');

  const plan = planLocalCorpusShadow({
    root: fx.root, fromSha: fx.c1.sha, toSha: c2.sha,
    sourceReport, planned: fx.allPlanned, env, now: NOW,
  });
  assert.equal(plan.admitted, true);
  const rem = byFile(plan.proposedRemaining);
  const reused = byFile(plan.proposedReused);

  hasReason(rem, TEST_SPINE, R.MANDATORY_SAFETY_SPINE);
  hasReason(rem, TEST_TOOLCHAIN, R.MANDATORY_EXTERNAL_TOOLCHAIN);
  hasReason(rem, TEST_EXCLUSIVE, R.MANDATORY_RESOURCE_EXCLUSIVE);
  hasReason(rem, TEST_DOCKER, R.MANDATORY_HOST_PROGRAM_REQUIREMENT);
  hasReason(rem, TEST_DIR_OBS, R.MANDATORY_DIRECTORY_OBSERVER);
  hasReason(rem, TEST_WHOLE_AREA, R.MANDATORY_WHOLE_REPO_AREA);
  hasReason(rem, TEST_UNPINNED_ENV, R.INVALIDATED_ENV_OBSERVATION);
  assert.equal(reused.has(TEST_PINNED_ENV), true, 'pinned matching CI env observer stays reusable');
});

// ---- Suite 8: Shadow-only non-mutation, executeLocalCorpus sidecars & reconciliation ----

test('Suite 8: executeLocalCorpus preserves full execution, never mutates source or mints receipts, writes sidecars, and detects false negatives', (t) => {
  const timings = {
    [TEST_SPINE]: 500, [TEST_ALPHA]: 2000, [TEST_BETA]: 4000,
    [TEST_GAMMA]: 3000, [TEST_PINNED_ENV]: 1000, [TEST_COUPLED]: 2000, [TEST_CONTRACT]: 1000,
  };
  const fx = shadowRepoFixture(t, {timings});
  const stateDir = path.join(fx.root, '.git/lagrange-local-corpus');
  const priorReport = buildSourceReport(fx, fx.c1, {env: process.env});
  const {reportPath: priorReportPath} = writeReportPair(stateDir, fx.c1.sha, priorReport, {
    sha: fx.c1.sha, state: LOCAL_CORPUS_STATE.GREEN, startedAt: NOW - 5000, finishedAt: NOW - 1000,
  });
  const priorBytesBefore = fs.readFileSync(priorReportPath, UTF8);

  writeFile(fx.root, SRC_ALPHA, 'export const alpha = 99;\n');
  const c2 = fx.commit('narrow alpha edit for executeLocalCorpus');
  const base = path.join(stateDir, c2.sha);
  fs.writeFileSync(`${base}${LOCAL_CORPUS_SUFFIX.FILES}`, `${fx.allPlanned.join('\n')}\n`, UTF8);

  let clock = NOW;
  const executedLists = [];
  const {status} = executeLocalCorpus({
    root: fx.root, head: c2.sha, base, coneOwed: false,
    now: () => {
      clock += 250;
      return clock;
    },
    waitForLoad: () => QUIET_HOST,
    run: (_exe, args, opts) => {
      const listFile = args[8];
      const files = fs.readFileSync(listFile, UTF8).split('\n').filter(Boolean);
      executedLists.push(files);
      const sections = opts.env[EXECUTION_SECTIONS_ENV];
      const runId = `run-${c2.sha.slice(0, 8)}-exec`;
      const results = files.map((file) => passingResult(file, 3));
      appendExecutionSection(sections, {
        kind: SECTION_KIND.START, runId, planned: files, argv: files,
        checkout: {head: c2.sha, tree: c2.tree, clean: true},
        envelope: describeEnvelope(fx.root, process.env, {prepared: true}),
      });
      for (const r of results) {
        appendExecutionSection(sections, {kind: SECTION_KIND.FILE, runId, result: r});
      }
      appendExecutionSection(sections, {kind: SECTION_KIND.END, runId, exitStatus: 0, results});
      appendExecutionSection(sections, {
        kind: SECTION_KIND.GATE, commandStatus: 0,
        checks: GATE_CHECKS.map((obligation) => ({obligation, ok: true})),
      });
      return {status: 0, signal: null};
    },
  });

  assert.equal(status, 0);
  assert.deepEqual(executedLists, [fx.allPlanned], 'full planned corpus executes UNCHANGED');
  assert.equal(fs.readFileSync(priorReportPath, UTF8), priorBytesBefore, 'source report untouched');
  assert.equal(fx.git('for-each-ref', 'refs/lagrange-proofs'), '', 'zero receipts minted');

  const actualReport = JSON.parse(fs.readFileSync(`${base}${LOCAL_CORPUS_SUFFIX.REPORT}`, UTF8));
  const testCmd = actualReport.commands.find((c) => c.obligation === TEST_EXECUTION_OBLIGATION);
  assert.equal(Number.isFinite(testCmd.startedAt), true);
  assert.equal(Number.isFinite(testCmd.finishedAt), true);
  assert.equal(testCmd.durationMs, 250);

  const shadowPlan = JSON.parse(fs.readFileSync(`${base}${LOCAL_CORPUS_SUFFIX.SHADOW_PLAN}`, UTF8));
  assert.equal(shadowPlan.schema, SHADOW_PLAN_SCHEMA);
  assert.equal(shadowPlan.authoritative, false);
  assert.equal(shadowPlan.mintsReceipt, false);
  assert.equal(shadowPlan.skipsExecution, false);
  assert.equal(shadowPlan.admitted, true);
  assert.equal(shadowPlan.proposedReusedCount, 5);
  assert.equal(shadowPlan.proposedRemainingCount, 2);

  const recon = JSON.parse(
    fs.readFileSync(`${base}${LOCAL_CORPUS_SUFFIX.SHADOW_RECONCILIATION}`, UTF8));
  assert.equal(recon.schema, SHADOW_RECONCILIATION_SCHEMA);
  assert.equal(recon.authoritative, false);
  assert.equal(recon.mintsReceipt, false);
  assert.equal(recon.skipsExecution, false);
  assert.equal(recon.falseNegativeFree, true);
  assert.equal(recon.reusedPassedCleanCount, 5);
  assert.equal(recon.reusedFailedCount, 0);
  assert.equal(recon.reusedRetriedCount, 0);
  assert.equal(recon.actualSavings.observedCommandWallMs, 250);

  // Adversarial reconciliation: detect reused failure and reused retry false negatives.
  const fnReport = buildSourceReport(fx, c2, {
    results: fx.allPlanned.map((file) => {
      if (file === TEST_BETA) return failedResult(file, 1);
      if (file === TEST_GAMMA) {
        return {
          file, ok: true, assertions: 2, attempts: [
            {attempt: 1, ok: false, assertions: 1, reasons: ['flake']},
            {attempt: 2, ok: true, assertions: 2, reasons: []},
          ],
        };
      }
      return passingResult(file, 3);
    }),
  });
  const actualDurations = Object.fromEntries(fx.allPlanned.map((f) => [f, timings[f] + 100]));
  const fnRecon = reconcileLocalCorpusShadow({
    shadowPlan, actualReport: fnReport, actualFileDurationsMs: actualDurations,
  });
  assert.equal(fnRecon.falseNegativeFree, false);
  assert.equal(fnRecon.reusedFailedCount, 1);
  assert.equal(fnRecon.reusedRetriedCount, 1);
  assert.equal(fnRecon.reusedFailedFiles[0].file, TEST_BETA);
  assert.equal(fnRecon.reusedRetriedFiles[0].file, TEST_GAMMA);
  assert.equal(fnRecon.reusedRetriedFiles[0].attempts, 2);
  assert.equal(fnRecon.actualSavings.measuredFiles, fx.allPlanned.length);
  assert.equal(fnRecon.actualSavings.fullCpuMs, 13500 + fx.allPlanned.length * 100);
  assert.equal(fnRecon.actualSavings.savedCpuMs, 11000 + 5 * 100);
});
