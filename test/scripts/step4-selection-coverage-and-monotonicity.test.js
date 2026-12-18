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
import {test} from 'node:test';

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
  loadDeveloperSmokeTests,
  selectDailyProofPlan,
} from '../../scripts/checks/daily-change-selection.js';
import {compareChangeSelectors} from '../../scripts/checks/compare-change-selectors.js';
import {
  findDynamicOnlyEdges,
  mergeCoverageSnapshots,
} from '../../scripts/checks/impact-coverage-collect.js';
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
      const plan = selectDailyProofPlan({root: REPO_ROOT, changedPaths});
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
  const plan1 = selectDailyProofPlan({root: REPO_ROOT, ...range1});
  assert.equal(plan1.kind, SELECTION_PRECISE);
  assert.ok(
    reasonsOf(plan1, 'test/query/query-executor-executeonpartition-leader-resolution.test.js')
      .includes(`${REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER}: src/control-plane/control-plane-owner-fact-read-contract.js`),
    'a1f4804d9 replay must include leader-resolution query test',
  );

  const range2 = gitChangedPaths('472e14dad^', '472e14dad');
  const plan2 = selectDailyProofPlan({root: REPO_ROOT, ...range2});
  assert.equal(plan2.kind, SELECTION_PRECISE);
  assert.ok(
    reasonsOf(plan2, 'test/distributed/harness/__tests__/comparative-benchmark-runner-lab-default.test.js')
      .includes(`${REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER}: scripts/checks/wait-for-thermal-headroom.js`),
    '472e14dad replay must include comparative-benchmark-runner-lab-default.test.js',
  );
});

test('Step 4.2: structural broad-utility guard has NO moving 5-test cutoff (6th and 12th dependency never erase the first 5)', (t) => {
  // Confirm broad utilities are guarded by structural role (e.g., tap.js does not pull 1,600+ tests).
  assert.ok(BROAD_CROSS_SUBSYSTEM_UTILITY_RULES.length >= 6);
  assert.equal(broadCrossSubsystemUtilityRule('src/test-helpers/tap.js')?.role, 'universal-test-harness');
  const tapPlan = selectDailyProofPlan({root: REPO_ROOT, changedPaths: ['src/test-helpers/tap.js']});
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

  // 4. Moving / renaming / deleting with base + candidate edges AND accounting for unavailable tests.
  const moveDir = createSyntheticRepo(t, {
    classes: {
      'test/raft/base-consumer.test.js': 'storage-raft',
      'test/raft/new-consumer.test.js': 'storage-raft',
    },
    importers: {
      'src/raft/new-name.js': ['test/raft/new-consumer.test.js'],
    },
  });
  const movePlan = selectDailyProofPlan({
    root: moveDir,
    changedPaths: ['src/raft/old-name.js', 'src/raft/new-name.js'],
    vanishedPaths: new Set(['src/raft/old-name.js', 'test/raft/deleted-old.test.js']),
    baseImporters: {
      'src/raft/old-name.js': ['test/raft/base-consumer.test.js', 'test/raft/deleted-old.test.js'],
    },
  });
  assert.ok(movePlan.tests.some((e) => e.path === 'test/raft/base-consumer.test.js'),
    'base edge of renamed/deleted source must be evaluated');
  assert.ok(movePlan.tests.some((e) => e.path === 'test/raft/new-consumer.test.js'),
    'candidate edge of renamed source must be evaluated');
  assert.ok(
    movePlan.unavailableTests.some((u) => u.test === 'test/raft/deleted-old.test.js' &&
      u.reason === 'deleted-or-replaced'),
    'unavailable/deleted test referenced by base graph must be explicitly accounted',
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
    const refused = selectDailyProofPlan({root: REPO_ROOT, changedPaths: [unknownExec]});
    assert.equal(refused.kind, SELECTION_REFUSED, `${unknownExec} must fail closed`);
    assert.equal(refused.refusalCode, REFUSAL_UNKNOWN_SCOPE);
  }

  // Packaging, Dockerfile, and dependency changes admit packaging smoke evidence + explicit wider obligation
  // in Tier 1, while retaining RELEASE_PROOF_REQUIRED refusal in Tier 3.
  for (const releaseFile of ['Dockerfile', 'package.json', 'package-lock.json', '.npmignore']) {
    const daily = selectDailyProofPlan({root: REPO_ROOT, changedPaths: [releaseFile]});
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

test('Step 4.5: strictly additive fresh runtime coverage adds edges, surfaces dynamic-only reads, and stale/corrupt/partial snapshots NEVER prune', (t) => {
  const sourceContent = 'export function dynamicHandler() { return 42; }\n';
  const freshDir = createSyntheticRepo(t, {
    classes: {
      'test/raft/static.test.js': 'storage-raft',
      'test/query/dynamic-consumer.test.js': 'query-sql',
    },
    extraFiles: {'src/raft/dynamic-owner.js': sourceContent},
    importers: {'src/raft/dynamic-owner.js': ['test/raft/static.test.js']},
    coverageSnapshot: {
      schemaVersion: COVERAGE_SCHEMA_VERSION,
      sourceDigest: 's1',
      collectedAt: '2026-12-18T10:00:00.000Z',
      fileDigests: {'src/raft/dynamic-owner.js': sha256(sourceContent)},
      tests: {
        'test/query/dynamic-consumer.test.js': ['src/raft/dynamic-owner.js'],
      },
    },
  });
  const freshPlan = selectDailyProofPlan({root: freshDir, changedPaths: ['src/raft/dynamic-owner.js']});
  assert.ok(reasonsOf(freshPlan, 'test/raft/static.test.js').includes('direct-importer: src/raft/dynamic-owner.js'));
  assert.ok(reasonsOf(freshPlan, 'test/query/dynamic-consumer.test.js').includes(
    `${REASON_RUNTIME_COVERAGE}: src/raft/dynamic-owner.js`,
  ));
  assert.deepEqual(freshPlan.runtimeCoverage.freshPaths, ['src/raft/dynamic-owner.js']);

  // Stale digest (bytes changed) -> adds 0 runtime edges, NEVER prunes static direct importer or spine!
  writeText(freshDir, 'src/raft/dynamic-owner.js', `${sourceContent}// modified\n`);
  const stalePlan = selectDailyProofPlan({root: freshDir, changedPaths: ['src/raft/dynamic-owner.js']});
  assert.ok(reasonsOf(stalePlan, 'test/raft/static.test.js').includes('direct-importer: src/raft/dynamic-owner.js'),
    'stale coverage must never prune static tests');
  assert.equal(stalePlan.tests.some((e) => e.path === 'test/query/dynamic-consumer.test.js'), false,
    'stale digest must not trust stale runtime edge without lowering freshness threshold');
  assert.deepEqual(stalePlan.runtimeCoverage.stalePaths, ['src/raft/dynamic-owner.js']);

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

  // Zero-execution comparison smoke check (executes 0 suites, 0 removals across all sources & pushes).
  const comparison = compareChangeSelectors({root: REPO_ROOT, pushCount: 3, ref: 'HEAD'});
  assert.equal(comparison.executedTestSuites, 0);
  assert.equal(comparison.allCurrentSources.totalRemovedDirectEdges, 0);
  assert.equal(comparison.lastMainPushes.totalRemovedTests, 0);
});
