// Step 4 acceptance tests: missing test selection fixes without indiscriminate
// widening, structural broad-utility classification (zero 5-test cutoff),
// monotonic same-directory parent admission, executable-vs-prose separation,
// packaging smoke + wider obligations, strictly additive runtime coverage,
// and zero-execution historical push replay.

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {before, test} from 'node:test';

import {
  BROAD_CROSS_SUBSYSTEM_UTILITY_RULES,
  IMPACT_CONTRACTS_PATH,
  REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER,
  REASON_IMPACT_WITNESS,
  REASON_PACKAGING_SMOKE,
  REASON_RUNTIME_COVERAGE,
  REASON_SAFETY_SPINE,
  REASON_SAME_DIR_PARENT_IMPORTER,
  REFUSAL_RELEASE_PROOF_REQUIRED,
  REFUSAL_UNKNOWN_SCOPE,
  SAFETY_SPINE_PATH,
  SELECTION_PRECISE,
  SELECTION_REFUSED,
  broadCrossSubsystemUtilityRule,
} from '../../scripts/checks/change-selection-constants.js';
import {isInertPath, selectChangedTests} from '../../scripts/checks/change-selection.js';
import {
  loadDailySelectionUniverse,
  loadDeveloperSmokeTests,
  selectDailyProofPlan,
} from '../../scripts/checks/daily-change-selection.js';
import {resolveFreshRuntimeCoverageEdges} from '../../scripts/checks/change-selection-runtime-coverage.js';
import {compareChangeSelectors} from '../../scripts/checks/compare-change-selectors.js';
import {
  collectFileDigests,
  findDynamicOnlyEdges,
  mergeCoverageSnapshots,
} from '../../scripts/checks/impact-coverage-collect.js';
import {evaluateCandidateDelta} from '../../scripts/test-execution-delta.js';
import {CONTINUATION_OUTCOME} from '../../scripts/test-execution-continuation.js';
import {describeEnvelope} from '../../scripts/test-execution-sections.js';
import {scaleByMachineFactor} from '../../scripts/test-machine-factor.js';
import {passingResult} from './execution-report-fixture.js';
import {
  COVERAGE_SCHEMA_VERSION,
  IMPORT_GRAPH_PATH,
  IMPORT_GRAPH_SEAL_PATH,
  PROOF_CONE_COVERAGE_PATH,
} from '../../scripts/checks/impact-proof-cone-constants.js';
import {
  CONVERGENCE_PROBES_SHARD_PATH,
  PRIMARY_CLASS_MANIFEST_PATH,
} from '../../scripts/checks/test-primary-classification-constants.js';
import {buildManifest as buildPrimaryManifest} from '../../scripts/checks/test-primary-classification.js';
import {SUBSYSTEM_MANIFEST_PATH} from '../../scripts/checks/test-subsystem-classification-constants.js';
import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {loadSafetySpine} from '../../scripts/select-change-tests.js';
import {SENTINEL_REGISTRY, SENTINEL_TEST} from './sentinel-impact-registry-fixture.js';

const REPO_ROOT = process.cwd();
const UTF8 = 'utf8';

let repoUniverse = null;

before(() => {
  repoUniverse = loadDailySelectionUniverse(REPO_ROOT);
});

function writeText(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), {recursive: true});
  fs.writeFileSync(abs, content, UTF8);
}

function writeJson(dir, rel, value) {
  writeText(dir, rel, `${JSON.stringify(value, null, 2)}\n`);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function writeSyntheticFiles(dir, files, fallback) {
  for (const [rel, content] of Object.entries(files)) {
    writeText(dir, rel, content || fallback);
  }
}

function createSyntheticRepo(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step4-selection-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const classes = {
    'test/smoke/core.test.js': 'test-infrastructure',
    'test/spine/core.test.js': 'test-infrastructure',
    [SENTINEL_TEST]: 'test-infrastructure',
    ...options.classes,
  };
  const testMap = Object.fromEntries(
    Object.keys(classes).map((p) => [p, options.testSources?.[p]]),
  );
  writeSyntheticFiles(dir, testMap, '// synthetic test\n');
  writeSyntheticFiles(dir, {
    'src/sentinel/a.js': '// a\n',
    'src/sentinel/b.js': '// b\n',
    ...options.extraFiles,
  }, '');
  writeJson(dir, SUBSYSTEM_MANIFEST_PATH, {
    version: 1, classes, observations: options.observations || {},
  });
  writeText(dir, CONVERGENCE_PROBES_SHARD_PATH, `${(options.convergenceProbes || []).join('\n')}\n`);
  writeJson(dir, 'test/manifests/developer-smoke-proof-manifest.json', {
    commands: [{id: 'smoke', executable: 'npx', argv: ['tap', 'test/smoke/core.test.js']}],
  });
  writeJson(dir, SAFETY_SPINE_PATH, {tests: ['test/spine/core.test.js']});
  const digests = {
    sourceDigest: 's1', producerInputDigest: 'p1', resolverStateDigest: 'r1', snapshotDigest: 'n1',
  };
  writeJson(dir, IMPORT_GRAPH_PATH, {
    schemaVersion: 1, ...digests, importers: options.importers || {},
  });
  writeJson(dir, IMPORT_GRAPH_SEAL_PATH, {importGraphSchemaVersion: 1, ...digests});
  writeJson(dir, IMPACT_CONTRACTS_PATH, options.impactRegistry || SENTINEL_REGISTRY);
  writeJson(dir, PRIMARY_CLASS_MANIFEST_PATH, buildPrimaryManifest(dir));
  if (options.coverageSnapshot) writeJson(dir, PROOF_CONE_COVERAGE_PATH, options.coverageSnapshot);
  return dir;
}

function reasonsOf(plan, testPath) {
  return plan.tests.find((entry) => entry.path === testPath)?.reasons ?? [];
}

function gitChangedPaths(baseSha, headSha) {
  const res = spawnGit(['diff', '--name-status', '-M', `${baseSha}..${headSha}`], {
    cwd: REPO_ROOT, encoding: UTF8, env: gitProcessEnvironment(),
  });
  assert.equal(res.status, 0, res.stderr);
  const changed = new Set();
  const vanished = new Set();
  for (const line of res.stdout.trim().split('\n').filter(Boolean)) {
    const parts = line.split('\t');
    if (parts[0].startsWith('R') && parts.length >= 3) {
      changed.add(parts[1]);
      changed.add(parts[2]);
      vanished.add(parts[1]);
    } else if (parts.length >= 2) {
      changed.add(parts[1]);
      if (parts[0].startsWith('D')) vanished.add(parts[1]);
    }
  }
  for (const rel of changed) {
    if (!fs.existsSync(path.join(REPO_ROOT, rel))) vanished.add(rel);
  }
  return {changedPaths: [...changed].sort(), vanishedPaths: vanished};
}

test('Step 4.1: all four compulsory cases are selected with exact reasons, both isolated and with generated companions', () => {
  const companions = [
    'test/shards/impact-graph-seal.json',
    'test/shards/subsystem-classes.json',
    'docs/steering/generated/source-owner-index/control-plane.md',
  ];
  const cases = [
    {
      source: 'src/control-plane/control-plane-owner-fact-read-contract.js',
      required: ['test/query/query-executor-executeonpartition-leader-resolution.test.js'],
    },
    {
      source: 'scripts/checks/wait-for-thermal-headroom.js',
      required: [
        'test/distributed/harness/__tests__/comparative-benchmark-runner-lab-default.test.js',
        'test/distributed/harness/__tests__/comparative-benchmark-runner-lab-hosts.test.js',
      ],
    },
    {
      source: 'src/partition/partition-routing-completeness.js',
      required: ['test/query/torn-partition-map-routing-completeness.test.js'],
    },
    {
      source: 'src/control-plane/control-plane-system-table-gateway-paginated-read.js',
      required: [
        'test/cdc/system-table-paginated-read.test.js',
        'test/cdc/cdc-terminal-gate-inflight.test.js',
        'test/sql-engine-read-migration.test.js',
      ],
    },
  ];

  for (const item of cases) {
    for (const changedPaths of [[item.source], [item.source, ...companions]]) {
      const plan = selectDailyProofPlan({root: REPO_ROOT, changedPaths, universe: repoUniverse});
      assert.equal(plan.kind, SELECTION_PRECISE, `${item.source} must resolve precisely`);
      for (const testPath of item.required) {
        const reasons = reasonsOf(plan, testPath);
        assert.ok(
          reasons.includes(`${REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER}: ${item.source}`),
          `${item.source} must admit ${testPath} with cross-subsystem direct reason, got ${JSON.stringify(reasons)}`,
        );
      }
    }
  }
});

test('Step 4.1: historical push replays (a1f4804d9 and 472e14dad) now include their previously missed tests', () => {
  const range1 = gitChangedPaths('a1f4804d9^', 'a1f4804d9');
  const plan1 = selectDailyProofPlan({root: REPO_ROOT, ...range1, universe: repoUniverse});
  assert.equal(plan1.kind, SELECTION_PRECISE);
  assert.ok(
    reasonsOf(plan1, 'test/query/query-executor-executeonpartition-leader-resolution.test.js')
      .includes(`${REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER}: src/control-plane/control-plane-owner-fact-read-contract.js`),
    'a1f4804d9 replay must include leader-resolution query test',
  );

  const range2 = gitChangedPaths('472e14dad^', '472e14dad');
  const plan2 = selectDailyProofPlan({root: REPO_ROOT, ...range2, universe: repoUniverse});
  assert.equal(plan2.kind, SELECTION_PRECISE);
  assert.ok(
    reasonsOf(plan2, 'test/distributed/harness/__tests__/comparative-benchmark-runner-lab-default.test.js')
      .includes(`${REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER}: scripts/checks/wait-for-thermal-headroom.js`),
    '472e14dad replay must include comparative-benchmark-runner-lab-default.test.js',
  );
});

test('Step 4.2: structural broad-utility guard has NO moving 5-test cutoff and NEVER suppresses behavioral *-constants.js or src/constants/*.js', (t) => {
  // Confirm broad utilities are strictly limited to exact audited ambient-plumbing paths.
  assert.equal(BROAD_CROSS_SUBSYSTEM_UTILITY_RULES.length, 5);
  assert.equal(broadCrossSubsystemUtilityRule('src/test-helpers/tap.js')?.role, 'universal-test-harness');
  assert.equal(broadCrossSubsystemUtilityRule('src/constants/index.js')?.role, 'global-constant-barrel');
  for (const domainConst of [
    'src/constants/errors.js',
    'src/cli/cli-constants.js',
    'src/control-plane/membership-lifecycle-constants.js',
    'src/control-plane/priority-recovery-admission-constants.js',
  ]) {
    assert.equal(
      broadCrossSubsystemUtilityRule(domainConst),
      null,
      `behavioral constant module ${domainConst} must NEVER be suppressed as broad plumbing`,
    );
  }
  const cliConstPlan = selectDailyProofPlan({
    root: REPO_ROOT, changedPaths: ['src/cli/cli-constants.js'], universe: repoUniverse,
  });
  assert.equal(cliConstPlan.kind, SELECTION_PRECISE);
  assert.ok(
    cliConstPlan.tests.some((entry) =>
      entry.reasons.includes(`${REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER}: src/cli/cli-constants.js`)),
    'src/cli/cli-constants.js must admit its cross-subsystem direct test importers',
  );
  const tapPlan = selectDailyProofPlan({
    root: REPO_ROOT, changedPaths: ['src/test-helpers/tap.js'], universe: repoUniverse,
  });
  assert.equal(tapPlan.kind, SELECTION_PRECISE);
  assert.ok(tapPlan.tests.length < 250, `tap.js must not fan out to 1600+ tests, got ${tapPlan.tests.length}`);
  assert.ok(
    tapPlan.deferredBroadUtilities.some((entry) => entry.path === 'src/test-helpers/tap.js' &&
      entry.omittedCrossSubsystemCount > 1000),
    'tap.js must explicitly report its deferred cross-subsystem readers',
  );

  // Synthetic domain module with 5 vs 6 vs 12 cross-subsystem readers: monotonic, zero cutoff!
  const crossTests = Array.from({length: 12}, (_, i) => `test/query/cross-${i + 1}.test.js`);
  const classes = Object.fromEntries(crossTests.map((file) => [file, 'query-sql']));
  const makeDir = (count) => createSyntheticRepo(t, {
    classes,
    importers: {'src/partition/domain-owner.js': crossTests.slice(0, count)},
  });
  const plan5 = selectDailyProofPlan({root: makeDir(5), changedPaths: ['src/partition/domain-owner.js']});
  const plan6 = selectDailyProofPlan({root: makeDir(6), changedPaths: ['src/partition/domain-owner.js']});
  const plan12 = selectDailyProofPlan({root: makeDir(12), changedPaths: ['src/partition/domain-owner.js']});
  const paths5 = new Set(plan5.tests.map((entry) => entry.path));
  const paths6 = new Set(plan6.tests.map((entry) => entry.path));
  const paths12 = new Set(plan12.tests.map((entry) => entry.path));
  for (const file of crossTests.slice(0, 5)) {
    assert.ok(paths5.has(file));
    assert.ok(paths6.has(file), `6th dependency must never erase ${file}`);
    assert.ok(paths12.has(file), `12th dependency must never erase ${file}`);
  }
  assert.ok(paths6.has(crossTests[5]));
  assert.ok(paths12.has(crossTests[11]));
});

test('Step 4.3: monotonicity for adding a unit test, splitting a module, index exports, moving, deleting, renaming, and unavailable tests', (t) => {
  // 1. Adding a direct unit test NEVER drops same-directory parent coverage!
  const beforeAdd = createSyntheticRepo(t, {
    classes: {
      'test/raft/parent.test.js': 'storage-raft',
      'test/raft/unit-helper.test.js': 'storage-raft',
    },
    importers: {
      'src/raft/helper.js': ['src/raft/parent.js'],
      'src/raft/parent.js': ['test/raft/parent.test.js'],
    },
  });
  const afterAdd = createSyntheticRepo(t, {
    classes: {
      'test/raft/parent.test.js': 'storage-raft',
      'test/raft/unit-helper.test.js': 'storage-raft',
    },
    importers: {
      'src/raft/helper.js': ['src/raft/parent.js', 'test/raft/unit-helper.test.js'],
      'src/raft/parent.js': ['test/raft/parent.test.js'],
    },
  });
  const pBefore = selectDailyProofPlan({root: beforeAdd, changedPaths: ['src/raft/helper.js']});
  const pAfter = selectDailyProofPlan({root: afterAdd, changedPaths: ['src/raft/helper.js']});
  assert.ok(reasonsOf(pBefore, 'test/raft/parent.test.js').includes(
    `${REASON_SAME_DIR_PARENT_IMPORTER}: src/raft/helper.js`,
  ));
  assert.ok(reasonsOf(pAfter, 'test/raft/parent.test.js').includes(
    `${REASON_SAME_DIR_PARENT_IMPORTER}: src/raft/helper.js`,
  ), 'adding a direct unit test must never drop mandatory same-dir parent coverage');
  assert.ok(reasonsOf(pAfter, 'test/raft/unit-helper.test.js').includes('direct-importer: src/raft/helper.js'));

  // 2. Splitting a module: extracting helper-part.js imported by owner.js preserves owner.test.js.
  const splitDir = createSyntheticRepo(t, {
    classes: {'test/raft/owner.test.js': 'storage-raft', 'test/raft/part.test.js': 'storage-raft'},
    importers: {
      'src/raft/helper-part.js': ['src/raft/owner.js', 'test/raft/part.test.js'],
      'src/raft/owner.js': ['test/raft/owner.test.js'],
    },
  });
  const splitPlan = selectDailyProofPlan({
    root: splitDir, changedPaths: ['src/raft/helper-part.js', 'src/raft/owner.js'],
  });
  assert.ok(splitPlan.tests.some((e) => e.path === 'test/raft/owner.test.js'));
  assert.ok(splitPlan.tests.some((e) => e.path === 'test/raft/part.test.js'));

  // 3. Changing an index.js export selects direct importers AND same-dir non-barrel consumers.
  const barrelDir = createSyntheticRepo(t, {
    classes: {
      'test/raft/direct-barrel.test.js': 'storage-raft',
      'test/raft/consumer.test.js': 'storage-raft',
      'test/query/cross-barrel.test.js': 'query-sql',
    },
    importers: {
      'src/raft/index.js': ['test/raft/direct-barrel.test.js', 'test/query/cross-barrel.test.js', 'src/raft/consumer.js'],
      'src/raft/consumer.js': ['test/raft/consumer.test.js'],
    },
  });
  const barrelPlan = selectDailyProofPlan({root: barrelDir, changedPaths: ['src/raft/index.js']});
  for (const expected of [
    'test/raft/direct-barrel.test.js',
    'test/query/cross-barrel.test.js',
    'test/raft/consumer.test.js',
  ]) {
    assert.ok(barrelPlan.tests.some((e) => e.path === expected), `index.js change must select ${expected}`);
  }

  // 4. Moving / renaming / deleting with base + candidate edges AND accounting for unavailable tests
  //    (including vanished tests still present in stale subsystem-classes.json!).
  const moveDir = createSyntheticRepo(t, {
    classes: {
      'test/raft/base-consumer.test.js': 'storage-raft',
      'test/raft/new-consumer.test.js': 'storage-raft',
      'test/raft/deleted-still-in-classes.test.js': 'storage-raft',
    },
    importers: {
      'src/raft/new-name.js': ['test/raft/new-consumer.test.js', 'test/raft/deleted-still-in-classes.test.js'],
    },
  });
  const movePlan = selectDailyProofPlan({
    root: moveDir,
    changedPaths: ['src/raft/old-name.js', 'src/raft/new-name.js', 'test/raft/deleted-still-in-classes.test.js'],
    vanishedPaths: new Set([
      'src/raft/old-name.js',
      'test/raft/deleted-old.test.js',
      'test/raft/deleted-still-in-classes.test.js',
    ]),
    baseImporters: {
      'src/raft/old-name.js': ['test/raft/base-consumer.test.js', 'test/raft/deleted-old.test.js'],
    },
  });
  assert.ok(movePlan.tests.some((e) => e.path === 'test/raft/base-consumer.test.js'),
    'base edge of renamed/deleted source must be evaluated');
  assert.ok(movePlan.tests.some((e) => e.path === 'test/raft/new-consumer.test.js'),
    'candidate edge of renamed source must be evaluated');
  assert.equal(
    movePlan.tests.some((e) => e.path === 'test/raft/deleted-still-in-classes.test.js'),
    false,
    'vanished test still present in classes must NEVER be scheduled into plan.tests',
  );
  assert.ok(
    movePlan.unavailableTests.some((u) => u.test === 'test/raft/deleted-old.test.js' &&
      u.reason === 'deleted-or-replaced'),
    'unavailable/deleted test referenced by base graph must be explicitly accounted',
  );
  assert.ok(
    movePlan.unavailableTests.some((u) => u.test === 'test/raft/deleted-still-in-classes.test.js' &&
      u.reason === 'deleted-or-replaced'),
    'vanished test still in classes must route to unavailableTests',
  );

  // 5. Real Git baseCommit resolves base importers of vanished sources (direct,
  //    same-dir non-barrel parent, directory barrel, and side-effect imports)
  //    via batched git cat-file without O(N) subprocess storms.
  const gitDir = createSyntheticRepo(t, {
    classes: {
      'test/raft/base-reader.test.js': 'storage-raft',
      'test/raft/parent-reader.test.js': 'storage-raft',
      'test/raft/barrel-reader.test.js': 'storage-raft',
      'test/raft/side-effect-reader.test.js': 'storage-raft',
    },
    extraFiles: {
      'src/raft/vanishing.js': 'export const V = 1;\n',
      'src/raft/gone-helper.js': 'export const H = 1;\n',
      'src/raft/live-parent.js':
        'import {H} from \'./gone-helper.js\';\nexport const P = H;\n',
      'src/raft/subbarrel/index.js': 'export const B = 1;\n',
      'src/raft/side.js': 'globalThis.loaded = true;\n',
    },
    importers: {
      'src/raft/live-parent.js': ['test/raft/parent-reader.test.js'],
    },
    testSources: {
      'test/raft/base-reader.test.js':
        'import {V} from \'../../src/raft/vanishing.js\';\nexport const x = V;\n',
      'test/raft/parent-reader.test.js':
        'import {P} from \'../../src/raft/live-parent.js\';\nexport const y = P;\n',
      'test/raft/barrel-reader.test.js':
        'import {B} from \'../../src/raft/subbarrel\';\nexport const z = B;\n',
      'test/raft/side-effect-reader.test.js':
        'import \'../../src/raft/side.js\';\nexport const w = 1;\n',
    },
  });
  const gitExec = (args) => {
    const r = spawnGit(args, {cwd: gitDir, encoding: UTF8, env: gitProcessEnvironment()});
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  gitExec(['init', '-q']);
  gitExec(['config', 'user.email', 'test@lagrange.invalid']);
  gitExec(['config', 'user.name', 'Test']);
  gitExec(['add', '-A']);
  gitExec(['commit', '-q', '-m', 'base']);
  const baseSha = gitExec(['rev-parse', 'HEAD']);
  for (const rel of [
    'src/raft/vanishing.js',
    'src/raft/gone-helper.js',
    'src/raft/subbarrel/index.js',
    'src/raft/side.js',
  ]) {
    fs.rmSync(path.join(gitDir, rel));
  }
  const realBasePlan = selectDailyProofPlan({
    root: gitDir,
    changedPaths: [
      'src/raft/vanishing.js',
      'src/raft/gone-helper.js',
      'src/raft/subbarrel/index.js',
      'src/raft/side.js',
    ],
    vanishedPaths: new Set([
      'src/raft/vanishing.js',
      'src/raft/gone-helper.js',
      'src/raft/subbarrel/index.js',
      'src/raft/side.js',
    ]),
    baseCommit: baseSha,
  });
  assert.ok(
    reasonsOf(realBasePlan, 'test/raft/base-reader.test.js')
      .includes('direct-importer: src/raft/vanishing.js'),
    'real git baseCommit must resolve direct test importers of deleted/renamed source',
  );
  assert.ok(
    reasonsOf(realBasePlan, 'test/raft/parent-reader.test.js')
      .includes(`${REASON_SAME_DIR_PARENT_IMPORTER}: src/raft/gone-helper.js`),
    'real git baseCommit must resolve same-directory non-barrel parents of deleted helpers',
  );
  assert.ok(
    reasonsOf(realBasePlan, 'test/raft/barrel-reader.test.js')
      .includes('direct-importer: src/raft/subbarrel/index.js'),
    'real git baseCommit must resolve directory barrel imports (import from ../../src/raft/subbarrel)',
  );
  assert.ok(
    reasonsOf(realBasePlan, 'test/raft/side-effect-reader.test.js')
      .includes('direct-importer: src/raft/side.js'),
    'real git baseCommit must resolve side-effect imports (import ../../src/raft/side.js)',
  );
  // Real repository latency guard: resolving a vanished barrel index.js stays fast (<3s).
  const barrelStartMs = Date.now();
  const repoBarrelPlan = selectDailyProofPlan({
    root: REPO_ROOT,
    changedPaths: ['src/constants/index.js'],
    vanishedPaths: new Set(['src/constants/index.js']),
    baseCommit: 'HEAD',
    universe: repoUniverse,
  });
  assert.equal(repoBarrelPlan.kind, SELECTION_PRECISE);
  const barrelBudgetMs = scaleByMachineFactor(3000);
  const barrelElapsedMs = Date.now() - barrelStartMs;
  assert.ok(
    barrelElapsedMs < barrelBudgetMs,
    `batched base-importer lookup for src/constants/index.js took ${barrelElapsedMs}ms ` +
      `(budget ${barrelBudgetMs}ms)`,
  );
});

test('Step 4.4: prose vs executable tools (gcp-bench-host-bootstrap.mjs), unknown executables refuse, and packaging/Dockerfile/dependency obligations', () => {
  // Prose stays inert.
  assert.equal(isInertPath('docs/development/solver-runbook.md'), true);
  assert.equal(isInertPath('data/tidb-comparison/summary.json'), true);

  // Executable scripts under docs/, data/, architecture/ are NEVER inert.
  assert.equal(isInertPath('docs/benchmarks/cloud/gcp-bench-host-bootstrap.mjs'), false);
  assert.equal(isInertPath('docs/unknown-tool.mjs'), false);
  assert.equal(isInertPath('data/malicious-tool.sh'), false);
  assert.equal(isInertPath('architecture/runner.mjs'), false);

  // Standalone change to docs/benchmarks/cloud/gcp-bench-host-bootstrap.mjs selects its witness!
  const bootstrapPlan = selectDailyProofPlan({
    root: REPO_ROOT,
    changedPaths: ['docs/benchmarks/cloud/gcp-bench-host-bootstrap.mjs'],
    universe: repoUniverse,
  });
  assert.equal(bootstrapPlan.kind, SELECTION_PRECISE);
  assert.equal(bootstrapPlan.inert, false);
  assert.equal(bootstrapPlan.runLiveE2e, true);
  assert.ok(
    reasonsOf(bootstrapPlan, 'test/distributed/harness/__tests__/gcp-bench-host-bootstrap.test.js')
      .includes(`${REASON_IMPACT_WITNESS}: cloud-benchmark-provisioning-tools`),
    'standalone gcp-bench-host-bootstrap.mjs edit must select gcp-bench-host-bootstrap.test.js',
  );

  // Unknown executable under docs/, data/, architecture/ FAILS CLOSED!
  for (const unknownExec of ['docs/unowned-tool.mjs', 'data/unowned.sh', 'architecture/unowned.js']) {
    const refused = selectDailyProofPlan({
      root: REPO_ROOT, changedPaths: [unknownExec], universe: repoUniverse,
    });
    assert.equal(refused.kind, SELECTION_REFUSED, `${unknownExec} must fail closed`);
    assert.equal(refused.refusalCode, REFUSAL_UNKNOWN_SCOPE);
  }

  // Packaging, Dockerfile, and dependency changes admit packaging smoke evidence + explicit wider obligation
  // in Tier 1, while retaining RELEASE_PROOF_REQUIRED refusal in Tier 3.
  for (const releaseFile of ['Dockerfile', 'package.json', 'package-lock.json', '.npmignore']) {
    const daily = selectDailyProofPlan({
      root: REPO_ROOT, changedPaths: [releaseFile], universe: repoUniverse,
    });
    assert.equal(daily.kind, SELECTION_PRECISE, `${releaseFile} daily plan`);
    assert.equal(daily.runLiveE2e, true);
    const packagingSelected = daily.tests.filter((entry) =>
      entry.reasons.includes(`${REASON_PACKAGING_SMOKE}: ${releaseFile}`));
    assert.ok(packagingSelected.length >= 4,
      `${releaseFile} must include all packaging smoke tests, got ${packagingSelected.length}`);
    assert.ok(daily.explanation.some((line) => line.includes(releaseFile) &&
      line.includes('npm run check:release')),
    `${releaseFile} must name explicit wider release obligation`);

    const tier3 = selectChangedTests({root: REPO_ROOT, changedPaths: [releaseFile]});
    assert.equal(tier3.kind, SELECTION_REFUSED);
    assert.equal(tier3.refusalCode, REFUSAL_RELEASE_PROOF_REQUIRED);
  }
});

test('Step 4.5: strictly additive fresh runtime coverage verifies baseCommit source + test digests, rejects symlink escapes, and never prunes', (t) => {
  const sourceContent = 'export function dynamicHandler() { return 42; }\n';
  const dynamicTestContent = '// dynamic consumer test\n';
  const freshDir = createSyntheticRepo(t, {
    classes: {
      'test/raft/static.test.js': 'storage-raft',
      'test/query/dynamic-consumer.test.js': 'query-sql',
    },
    extraFiles: {'src/raft/dynamic-owner.js': sourceContent},
    testSources: {'test/query/dynamic-consumer.test.js': dynamicTestContent},
    importers: {'src/raft/dynamic-owner.js': ['test/raft/static.test.js']},
    coverageSnapshot: {
      schemaVersion: COVERAGE_SCHEMA_VERSION,
      sourceDigest: 's1',
      collectedAt: '2026-12-18T10:00:00.000Z',
      fileDigests: {
        'src/raft/dynamic-owner.js': sha256(sourceContent),
        'test/query/dynamic-consumer.test.js': sha256(dynamicTestContent),
      },
      tests: {
        'test/query/dynamic-consumer.test.js': ['src/raft/dynamic-owner.js'],
      },
    },
  });
  const collectedDigests = collectFileDigests(freshDir, {
    'test/query/dynamic-consumer.test.js': [
      'src/raft/dynamic-owner.js',
      'test/query/dynamic-consumer.test.js',
    ],
  });
  assert.equal(collectedDigests['src/raft/dynamic-owner.js'], sha256(sourceContent));
  assert.equal(collectedDigests['test/query/dynamic-consumer.test.js'], sha256(dynamicTestContent));
  assert.deepEqual(
    Object.keys(collectedDigests).sort(),
    ['src/raft/dynamic-owner.js', 'test/query/dynamic-consumer.test.js'],
    'collectFileDigests must bind the exact set of covered files without extra keys',
  );

  const gitExec = (args) => {
    const r = spawnGit(args, {cwd: freshDir, encoding: UTF8, env: gitProcessEnvironment()});
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  gitExec(['init', '-q']);
  gitExec(['config', 'user.email', 'test@lagrange.invalid']);
  gitExec(['config', 'user.name', 'Test']);
  gitExec(['add', '-A']);
  gitExec(['commit', '-q', '-m', 'base']);
  const baseSha = gitExec(['rev-parse', 'HEAD']);

  // Real candidate edit: pre-edit source blob at baseCommit STILL matches snapshot!
  writeText(freshDir, 'src/raft/dynamic-owner.js', `${sourceContent}// real candidate edit\n`);
  const freshPlan = selectDailyProofPlan({
    root: freshDir, changedPaths: ['src/raft/dynamic-owner.js'], baseCommit: baseSha,
  });
  assert.ok(reasonsOf(freshPlan, 'test/raft/static.test.js').includes('direct-importer: src/raft/dynamic-owner.js'));
  assert.ok(reasonsOf(freshPlan, 'test/query/dynamic-consumer.test.js').includes(
    `${REASON_RUNTIME_COVERAGE}: src/raft/dynamic-owner.js`,
  ));
  assert.deepEqual(freshPlan.runtimeCoverage.freshPaths, ['src/raft/dynamic-owner.js']);

  // Without baseCommit, live bytes diverged -> stale, adds 0 runtime edges, NEVER prunes static!
  const stalePlan = selectDailyProofPlan({root: freshDir, changedPaths: ['src/raft/dynamic-owner.js']});
  assert.ok(reasonsOf(stalePlan, 'test/raft/static.test.js').includes('direct-importer: src/raft/dynamic-owner.js'),
    'stale coverage must never prune static tests');
  assert.equal(stalePlan.tests.some((e) => e.path === 'test/query/dynamic-consumer.test.js'), false,
    'stale digest must not trust stale runtime edge without lowering freshness threshold');
  assert.deepEqual(stalePlan.runtimeCoverage.stalePaths, ['src/raft/dynamic-owner.js']);

  // Modifying the test file itself invalidates its runtime edge even with baseCommit!
  writeText(freshDir, 'test/query/dynamic-consumer.test.js', `${dynamicTestContent}// edited test\n`);
  const staleTestPlan = selectDailyProofPlan({
    root: freshDir, changedPaths: ['src/raft/dynamic-owner.js'], baseCommit: baseSha,
  });
  assert.equal(staleTestPlan.tests.some((e) => e.path === 'test/query/dynamic-consumer.test.js'), false,
    'modified candidate test file must invalidate its runtime edge');

  // Symlinked leaf AND symlinked ancestor directory escaping root are both rejected fail-closed.
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step4-outside-'));
  t.after(() => fs.rmSync(outsideDir, {recursive: true, force: true}));
  writeText(outsideDir, 'escaped.test.js', dynamicTestContent);
  writeText(outsideDir, 'escaped-leaf.test.js', dynamicTestContent);
  const escapedDir = createSyntheticRepo(t, {
    classes: {
      'test/escaped-link/escaped.test.js': 'query-sql',
      'test/query/leaf-link.test.js': 'query-sql',
    },
    extraFiles: {'src/raft/esc-owner.js': sourceContent},
    coverageSnapshot: {
      schemaVersion: COVERAGE_SCHEMA_VERSION,
      sourceDigest: 's1',
      collectedAt: '2026-12-18T10:00:00.000Z',
      fileDigests: {
        'src/raft/esc-owner.js': sha256(sourceContent),
        'test/escaped-link/escaped.test.js': sha256(dynamicTestContent),
        'test/query/leaf-link.test.js': sha256(dynamicTestContent),
      },
      tests: {
        'test/escaped-link/escaped.test.js': ['src/raft/esc-owner.js'],
        'test/query/leaf-link.test.js': ['src/raft/esc-owner.js'],
      },
    },
  });
  fs.rmSync(path.join(escapedDir, 'test/escaped-link'), {recursive: true, force: true});
  fs.symlinkSync(outsideDir, path.join(escapedDir, 'test/escaped-link'));
  fs.rmSync(path.join(escapedDir, 'test/query/leaf-link.test.js'), {force: true});
  fs.symlinkSync(
    path.join(outsideDir, 'escaped-leaf.test.js'),
    path.join(escapedDir, 'test/query/leaf-link.test.js'),
  );
  const escapedEdges = resolveFreshRuntimeCoverageEdges({
    root: escapedDir,
    sourcePaths: ['src/raft/esc-owner.js'],
    classes: {
      'test/escaped-link/escaped.test.js': 'query-sql',
      'test/query/leaf-link.test.js': 'query-sql',
    },
    isBroadUtility: () => false,
  });
  assert.deepEqual(escapedEdges.edges, [],
    'both symlinked leaf and symlinked ancestor escaping repo root must be rejected');
  assert.deepEqual(escapedEdges.stalePaths, ['src/raft/esc-owner.js']);

  // Corrupt JSON snapshot -> adds 0 edges, NEVER prunes!
  writeText(freshDir, PROOF_CONE_COVERAGE_PATH, '{broken');
  const corruptPlan = selectDailyProofPlan({root: freshDir, changedPaths: ['src/raft/dynamic-owner.js']});
  assert.equal(corruptPlan.runtimeCoverage.status, 'invalid');
  assert.ok(corruptPlan.tests.some((e) => e.path === 'test/raft/static.test.js'));

  // mergeCoverageSnapshots & findDynamicOnlyEdges surface dynamic-only reads cleanly.
  const merged = mergeCoverageSnapshots(
    {tests: {'test/a.test.js': ['src/a.js']}, fileDigests: {'src/a.js': 'd1'}},
    {tests: {'test/b.test.js': ['src/b.js']}, fileDigests: {'src/b.js': 'd2'},
      sourceDigest: 'sd', collectedAt: '2026-12-18T11:00:00.000Z'},
  );
  assert.deepEqual(Object.keys(merged.tests).sort(), ['test/a.test.js', 'test/b.test.js']);
  const dyn = findDynamicOnlyEdges(merged, {'src/a.js': ['test/a.test.js']});
  assert.deepEqual(dyn, [{source: 'src/b.js', tests: ['test/b.test.js']}]);
});

test('Step 4.6: non-inert changes preserve fixed 45 distinct smoke+safety files and retain conservative contracts', () => {
  const smoke = loadDeveloperSmokeTests(REPO_ROOT);
  const spine = loadSafetySpine(REPO_ROOT);
  const fixedUnion = new Set([...smoke, ...spine]);
  assert.equal(fixedUnion.size, 45, `fixed smoke+safety union must stay 45, got ${fixedUnion.size}`);

  const plan = selectDailyProofPlan({
    root: REPO_ROOT,
    changedPaths: ['src/partition/partition-routing-completeness.js'],
  });
  const selected = new Set(plan.tests.map((e) => e.path));
  for (const fixed of fixedUnion) {
    assert.ok(selected.has(fixed), `non-inert plan must retain fixed smoke/safety test ${fixed}`);
    const reasons = reasonsOf(plan, fixed);
    assert.ok(reasons.includes('developer-smoke') || reasons.includes(REASON_SAFETY_SPINE));
  }

  // Conservative contracts (replica-operation-state, sql-grammar, bootstrap-contract) retained in full.
  const registry = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, IMPACT_CONTRACTS_PATH), UTF8));
  assert.deepEqual(registry.contracts['replica-operation-state'].tests, ['test/rebalancer/']);
  assert.deepEqual(registry.contracts['sql-grammar'].tests, ['test/query/', 'test/cli/sql/']);
  assert.deepEqual(registry.contracts['bootstrap-contract'].tests, ['test/bootstrap/']);

  // Zero-execution independent comparison check (0 suites executed, real baseline witnesses, static vs runtime split).
  const comparison = compareChangeSelectors({root: REPO_ROOT, pushCount: 3, ref: 'HEAD'});
  assert.equal(comparison.executedTestSuites, 0);
  const currentSources = comparison.currentGraphProjection.allCurrentSources;
  const rangeSummary = comparison.currentGraphProjection.ranges;
  assert.equal(comparison.currentGraphProjection.mode, 'current-sealed-graph-projection');
  assert.equal(comparison.historicalReconstruction.mode, 'historical-sealed-graph-reconstruction');
  assert.equal(comparison.historicalReconstruction.available, false);
  assert.equal(comparison.historicalReconstruction.status, 'unavailable');
  assert.equal(currentSources.totalRemovedDirectEdges, 0);
  const addedSum = currentSources.totalAddedStaticEdges +
    currentSources.totalAddedRuntimeEdges;
  assert.equal(addedSum, currentSources.totalAddedDirectEdges);
  assert.ok(currentSources.totalAddedStaticEdges > 0);
  // Real baseline must include impact-contract witnesses (not drop them into 100k+ phantom deltas).
  assert.ok(
    currentSources.totalAddedStaticEdges < 20000,
    `baseline must include impact-contract witnesses; got suspicious static delta ${currentSources.totalAddedStaticEdges}`,
  );
  assert.equal(rangeSummary.totalRemovedTests, 0);
  assert.equal(rangeSummary.evaluated, 3);
  assert.ok(
    rangeSummary.rangeSource === 'actual-push-ranges' ||
    rangeSummary.rangeSource === 'first-parent-commits',
  );
});

test('Step 4.6b: compareChangeSelectors supports multi-commit push ranges, reports missing ranges, and separates currentGraphProjection vs historicalReconstruction', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {
      'test/raft/alpha.test.js': 'storage-raft',
      'test/query/cross.test.js': 'query-sql',
    },
    extraFiles: {
      'src/raft/alpha.js': 'export const A = 1;\n',
      'src/raft/beta.js': 'export const B = 1;\n',
    },
    importers: {
      'src/raft/alpha.js': ['test/raft/alpha.test.js', 'test/query/cross.test.js'],
      'src/raft/beta.js': ['test/raft/alpha.test.js'],
    },
  });
  const gitExec = (args) => {
    const r = spawnGit(args, {cwd: dir, encoding: UTF8, env: gitProcessEnvironment()});
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  gitExec(['init', '-q']);
  gitExec(['config', 'user.email', 'test@lagrange.invalid']);
  gitExec(['config', 'user.name', 'Test']);
  gitExec(['add', '-A']);
  gitExec(['commit', '-q', '-m', 'base c0']);
  const c0 = gitExec(['rev-parse', 'HEAD']);
  writeText(dir, 'src/raft/alpha.js', 'export const A = 2;\n');
  gitExec(['add', 'src/raft/alpha.js']);
  gitExec(['commit', '-q', '-m', 'push1 commit 1']);
  writeText(dir, 'src/raft/beta.js', 'export const B = 2;\n');
  gitExec(['add', 'src/raft/beta.js']);
  gitExec(['commit', '-q', '-m', 'push1 commit 2']);
  writeText(dir, 'docs/note.md', 'push1 commit 3\n');
  gitExec(['add', 'docs/note.md']);
  gitExec(['commit', '-q', '-m', 'push1 commit 3']);
  const c3 = gitExec(['rev-parse', 'HEAD']);

  // 1. Explicit multi-commit push range (1 push spanning 3 commits) + 2 unresolvable/invalid missing ranges.
  const bogusSha = 'f'.repeat(40);
  const explicit = compareChangeSelectors({
    root: dir,
    pushRanges: [
      {baseSha: c0, headSha: c3, label: 'push-multi-3', publishedAt: '2026-12-18T12:00:00.000Z'},
      {baseSha: bogusSha, headSha: c3, label: 'missing-base'},
      {baseSha: 'not-a-sha', headSha: c3, label: 'invalid-base'},
    ],
  });
  assert.equal(explicit.executedTestSuites, 0);
  assert.equal(explicit.currentGraphProjection.mode, 'current-sealed-graph-projection');
  assert.equal(explicit.historicalReconstruction.mode, 'historical-sealed-graph-reconstruction');
  assert.equal(explicit.historicalReconstruction.available, false);
  assert.equal(explicit.historicalReconstruction.status, 'unavailable');
  assert.equal(explicit.historicalReconstruction.evaluatedRanges, 0);
  assert.equal(explicit.historicalReconstruction.missingRanges.length, 3);
  const expRanges = explicit.currentGraphProjection.ranges;
  assert.equal(expRanges.rangeSource, 'actual-push-ranges');
  assert.equal(expRanges.rangeSourceDetail, 'explicit-push-ranges');
  assert.equal(expRanges.requested, 3);
  assert.equal(expRanges.evaluated, 1);
  assert.equal(expRanges.unavailableRanges, 2);
  assert.equal(expRanges.totalCommitsSpanned, 3);
  assert.equal(expRanges.entries[0].commitCount, 3);
  assert.equal(expRanges.entries[0].addedCount, 1);
  assert.deepEqual(
    expRanges.missingRanges.map((entry) => ({label: entry.label, reason: entry.reason})),
    [
      {label: 'missing-base', reason: 'base-commit-unresolvable'},
      {label: 'invalid-base', reason: 'invalid-sha'},
    ],
  );

  // 2. Local publish-receipts directory supplies actual multi-commit push ranges automatically.
  const receiptsDir = path.join(dir, '.git', 'publish-receipts');
  fs.mkdirSync(receiptsDir, {recursive: true});
  fs.writeFileSync(path.join(receiptsDir, `${c3}.json`), JSON.stringify({
    schemaVersion: 1,
    head: c3,
    remote: 'origin',
    remoteRef: 'refs/heads/main',
    remoteBefore: c0,
    remoteAfter: c3,
    publishedAt: '2026-12-18T12:00:00.000Z',
  }));
  const fromReceipts = compareChangeSelectors({root: dir, pushCount: 2, ref: 'HEAD'});
  assert.equal(fromReceipts.currentGraphProjection.ranges.rangeSource, 'actual-push-ranges');
  assert.equal(fromReceipts.currentGraphProjection.ranges.rangeSourceDetail, 'local-publish-receipts');
  assert.equal(fromReceipts.currentGraphProjection.ranges.evaluated, 1);
  assert.equal(fromReceipts.currentGraphProjection.ranges.totalCommitsSpanned, 3);
  assert.equal(fromReceipts.currentGraphProjection.ranges.missingRanges[0].reason, 'insufficient-history');

  // 2b. Corrupted / malformed .json receipts in publish-receipts/ are surfaced in missingRanges, never swallowed.
  fs.writeFileSync(path.join(receiptsDir, 'corrupt.json'), '{not-valid-json');
  fs.writeFileSync(path.join(receiptsDir, 'bad-sha.json'), JSON.stringify({
    remoteRef: 'refs/heads/main', remoteBefore: 'invalid', remoteAfter: c3,
  }));
  const withMalformed = compareChangeSelectors({root: dir, pushCount: 1, ref: 'HEAD'});
  assert.equal(withMalformed.currentGraphProjection.ranges.evaluated, 1);
  assert.deepEqual(
    withMalformed.currentGraphProjection.ranges.missingRanges.map(
      (entry) => ({label: entry.label, reason: entry.reason}),
    ),
    [
      {label: 'bad-sha.json', reason: 'malformed-publish-receipt'},
      {label: 'corrupt.json', reason: 'malformed-publish-receipt'},
    ],
  );
  fs.rmSync(path.join(receiptsDir, `${c3}.json`));
  const onlyMalformed = compareChangeSelectors({root: dir, pushCount: 1, ref: 'HEAD'});
  assert.equal(onlyMalformed.currentGraphProjection.ranges.rangeSource, 'actual-push-ranges');
  assert.equal(onlyMalformed.currentGraphProjection.ranges.evaluated, 0);
  assert.ok(onlyMalformed.currentGraphProjection.ranges.missingRanges.some(
    (entry) => entry.label === 'corrupt.json' && entry.reason === 'malformed-publish-receipt',
  ));

  // 3. Without publish receipts (or with useFirstParentCommits), explicitly labels first-parent-commits.
  fs.rmSync(receiptsDir, {recursive: true, force: true});
  const firstParent = compareChangeSelectors({root: dir, pushCount: 3, ref: 'HEAD'});
  assert.equal(firstParent.currentGraphProjection.ranges.rangeSource, 'first-parent-commits');
  assert.equal(firstParent.currentGraphProjection.ranges.rangeSourceDetail, 'git-first-parent-log');
  assert.equal(firstParent.currentGraphProjection.ranges.evaluated, 3);
  assert.equal(firstParent.currentGraphProjection.ranges.totalCommitsSpanned, 3);
});

test('Step 4.5b: delta continuation invalidates runtime-coverage-selected tests across single-hop (C0->C1) AND multi-commit chains (C0->C1->C2)', (t) => {
  const srcV1 = 'export const X = 1;\n';
  const dynTest = '// runtime-only test\n';
  const dir = createSyntheticRepo(t, {
    classes: {
      'test/raft/static.test.js': 'storage-raft',
      'test/raft/untouched.test.js': 'storage-raft',
      'test/query/runtime-only.test.js': 'query-sql',
    },
    extraFiles: {'src/raft/dyn.js': srcV1, 'src/raft/other.js': 'export const Y = 1;\n'},
    testSources: {'test/query/runtime-only.test.js': dynTest},
    importers: {
      'src/raft/dyn.js': ['test/raft/static.test.js'],
      'src/raft/other.js': ['test/raft/untouched.test.js'],
    },
    coverageSnapshot: {
      schemaVersion: COVERAGE_SCHEMA_VERSION,
      sourceDigest: 's1',
      collectedAt: '2026-12-18T10:00:00.000Z',
      fileDigests: {
        'src/raft/dyn.js': sha256(srcV1),
        'test/query/runtime-only.test.js': sha256(dynTest),
      },
      tests: {'test/query/runtime-only.test.js': ['src/raft/dyn.js']},
    },
  });
  const gitExec = (args) => {
    const r = spawnGit(args, {cwd: dir, encoding: UTF8, env: gitProcessEnvironment()});
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  gitExec(['init', '-q']);
  gitExec(['config', 'user.email', 'test@lagrange.invalid']);
  gitExec(['config', 'user.name', 'Test']);
  gitExec(['add', '-A']);
  gitExec(['commit', '-q', '-m', 'base C0']);
  const c0Sha = gitExec(['rev-parse', 'HEAD']);
  const c0Tree = gitExec(['rev-parse', 'HEAD^{tree}']);

  writeText(dir, 'src/raft/dyn.js', 'export const X = 2;\n');
  gitExec(['add', 'src/raft/dyn.js']);
  gitExec(['commit', '-q', '-m', 'edit C1']);
  const c1Sha = gitExec(['rev-parse', 'HEAD']);
  const c1Tree = gitExec(['rev-parse', 'HEAD^{tree}']);

  writeText(dir, 'src/raft/dyn.js', 'export const X = 3;\n');
  gitExec(['add', 'src/raft/dyn.js']);
  gitExec(['commit', '-q', '-m', 'edit C2']);
  const c2Sha = gitExec(['rev-parse', 'HEAD']);

  const planned = [
    'test/raft/static.test.js',
    'test/raft/untouched.test.js',
    'test/query/runtime-only.test.js',
  ];
  const makePriorReport = (sha, tree) => {
    const envelope = describeEnvelope(dir);
    return {
      candidate: {sha, tree, clean: true},
      commands: [{label: 'change-proof', exitStatus: 0}],
      runs: [{
        runId: `run-${sha.slice(0, 8)}`,
        complete: true,
        exitStatus: 0,
        planned,
        checkout: {head: sha, tree, clean: true},
        envelope,
        results: planned.map((file) => passingResult(file)),
      }],
    };
  };

  // Single-hop C0 -> C1
  const delta1 = evaluateCandidateDelta({
    root: dir,
    priorReport: makePriorReport(c0Sha, c0Tree),
    priorSha: c0Sha,
    priorTree: c0Tree,
    toSha: c1Sha,
    planned,
    continuationOwners: new Set(),
  });
  assert.equal(delta1.outcome, CONTINUATION_OUTCOME.CONTINUE);
  assert.ok(delta1.invalidatedFiles.includes('test/query/runtime-only.test.js'));
  assert.equal(delta1.reusedFiles.some((entry) => entry.file === 'test/query/runtime-only.test.js'), false);

  // Multi-commit fix chain C0 -> C1 -> C2 (where C1 already diverged from C0 snapshot!)
  const delta2 = evaluateCandidateDelta({
    root: dir,
    priorReport: makePriorReport(c1Sha, c1Tree),
    priorSha: c1Sha,
    priorTree: c1Tree,
    toSha: c2Sha,
    planned,
    continuationOwners: new Set(),
  });
  assert.equal(delta2.outcome, CONTINUATION_OUTCOME.CONTINUE);
  assert.ok(
    delta2.invalidatedFiles.includes('test/query/runtime-only.test.js'),
    'multi-commit chain C1->C2 must still invalidate runtime-covered test, never reuse C1 pass',
  );
  assert.equal(delta2.reusedFiles.some((entry) => entry.file === 'test/query/runtime-only.test.js'), false);
  assert.ok(
    delta2.reusedFiles.some((entry) => entry.file === 'test/raft/untouched.test.js'),
    'unrelated passing test remains eligible for reuse',
  );
});

test('Step 4.6a: loadDailySelectionUniverse matches non-universe drift handling when a changed test has observation drift', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {'test/raft/drifted.test.js': 'storage-raft'},
    testSources: {
      'test/raft/drifted.test.js':
        'import fs from \'node:fs\';\nfs.readFileSync(\'docs/new.md\');\n',
    },
    observations: {'test/raft/drifted.test.js': {files: [], dirs: []}},
  });
  const universe = loadDailySelectionUniverse(dir);
  const withoutUniverse = selectDailyProofPlan({root: dir, changedPaths: ['test/raft/drifted.test.js']});
  const withUniverse = selectDailyProofPlan({root: dir, changedPaths: ['test/raft/drifted.test.js'], universe});
  assert.equal(withUniverse.kind, withoutUniverse.kind, 'changed drifted test must produce identical kind');
  assert.deepEqual(withUniverse.refusals, withoutUniverse.refusals);

  const otherWithout = selectDailyProofPlan({root: dir, changedPaths: ['src/sentinel/a.js']});
  const otherWith = selectDailyProofPlan({root: dir, changedPaths: ['src/sentinel/a.js'], universe});
  assert.equal(otherWithout.kind, SELECTION_REFUSED);
  assert.equal(otherWith.kind, SELECTION_REFUSED);
  assert.deepEqual(otherWith.refusals, otherWithout.refusals);
});
