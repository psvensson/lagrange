import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  loadDeveloperSmokeTests,
  requiresLiveMovieLensE2e,
  selectDailyProofPlan,
} from '../../scripts/checks/daily-change-selection.js';
import {
  IMPACT_CONTRACTS_PATH,
  REASON_COUPLED_WITNESS,
  REASON_HELPER_IMPORTER,
  REASON_IMPACT_WITNESS,
  REASON_SAFETY_SPINE,
  REFUSAL_UNKNOWN_SCOPE,
  SAFETY_SPINE_PATH,
  SELECTION_PRECISE,
  SELECTION_REFUSED,
} from '../../scripts/checks/change-selection-constants.js';
import {loadSafetySpine} from '../../scripts/select-change-tests.js';
import {
  IMPORT_GRAPH_PATH,
  IMPORT_GRAPH_SEAL_PATH,
} from '../../scripts/checks/impact-proof-cone-constants.js';
import {
  SUBSYSTEM_MANIFEST_PATH,
} from '../../scripts/checks/test-subsystem-classification-constants.js';
import {
  CONVERGENCE_PROBES_SHARD_PATH,
  PRIMARY_CLASS_MANIFEST_PATH,
} from '../../scripts/checks/test-primary-classification-constants.js';
import {buildManifest as buildPrimaryManifest} from '../../scripts/checks/test-primary-classification.js';
import {SENTINEL_REGISTRY, SENTINEL_TEST} from './sentinel-impact-registry-fixture.js';

const REPO_ROOT = process.cwd();
const UTF8 = 'utf8';

function writeSyntheticText(dir, rel, value) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), {recursive: true});
  fs.writeFileSync(abs, value, UTF8);
}

function writeSyntheticJson(dir, rel, value) {
  writeSyntheticText(dir, rel, `${JSON.stringify(value, null, 2)}\n`);
}

function writeSealedImportGraph(dir, importers) {
  const digests = {
    sourceDigest: 's1',
    producerInputDigest: 'p1',
    resolverStateDigest: 'r1',
    snapshotDigest: 'n1',
  };
  writeSyntheticJson(dir, IMPORT_GRAPH_PATH, {schemaVersion: 1, ...digests, importers});
  writeSyntheticJson(dir, IMPORT_GRAPH_SEAL_PATH, {importGraphSchemaVersion: 1, ...digests});
}

const SYNTHETIC_DEFAULTS = Object.freeze({
  classes: Object.freeze({}),
  observations: Object.freeze({}),
  testSources: Object.freeze({}),
  extraFiles: Object.freeze({}),
  importers: Object.freeze({}),
  convergenceProbes: Object.freeze([]),
  smokeTests: Object.freeze(['test/smoke/core.test.js']),
  spineTests: Object.freeze(['test/spine/core.test.js']),
  omitImportGraph: false,
  impactRegistry: null,
  omitImpactRegistry: false,
});

function populateSyntheticFiles(dir, cfg) {
  for (const testPath of Object.keys(cfg.classes)) {
    writeSyntheticText(dir, testPath, cfg.testSources[testPath] || '// synthetic test\n');
  }
  for (const [rel, value] of Object.entries(cfg.extraFiles)) {
    writeSyntheticText(dir, rel, value);
  }
}

function createSyntheticRepo(t, options = {}) {
  const given = {...SYNTHETIC_DEFAULTS, ...options};
  const cfg = {
    ...given,
    classes: {...given.classes, [SENTINEL_TEST]: 'test-infrastructure'},
    extraFiles: {...given.extraFiles, 'src/sentinel/a.js': '// a\n', 'src/sentinel/b.js': '// b\n'},
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-selection-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  populateSyntheticFiles(dir, cfg);
  writeSyntheticJson(dir, SUBSYSTEM_MANIFEST_PATH, {
    version: 1, classes: cfg.classes, observations: cfg.observations,
  });
  writeSyntheticText(dir, CONVERGENCE_PROBES_SHARD_PATH,
    `${cfg.convergenceProbes.join('\n')}\n`);
  writeSyntheticJson(dir, 'test/manifests/developer-smoke-proof-manifest.json', {
    commands: [{id: 'smoke', executable: 'npx', argv: ['tap', ...cfg.smokeTests]}],
  });
  writeSyntheticJson(dir, SAFETY_SPINE_PATH, {tests: cfg.spineTests});
  if (!cfg.omitImportGraph) writeSealedImportGraph(dir, cfg.importers);
  if (!cfg.omitImpactRegistry) {
    writeSyntheticJson(dir, IMPACT_CONTRACTS_PATH, cfg.impactRegistry || SENTINEL_REGISTRY);
  }
  writeSyntheticJson(dir, PRIMARY_CLASS_MANIFEST_PATH, buildPrimaryManifest(dir));
  return dir;
}

test('loadDeveloperSmokeTests reads the 17 developer-smoke tests from the real repository', () => {
  const smoke = loadDeveloperSmokeTests(REPO_ROOT);
  assert.equal(smoke.length, 17);
  assert.ok(smoke.includes('test/release/project-hardening-contracts.test.js'));
});

test('selectDailyProofPlan treats inert documentation diffs as zero tests and skips live E2E', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {'test/smoke/core.test.js': 'test-infrastructure'},
  });
  const plan = selectDailyProofPlan({
    root: dir,
    changedPaths: ['docs/development/solver-runbook.md', 'solve/notes.md'],
  });
  assert.equal(plan.kind, SELECTION_PRECISE);
  assert.equal(plan.inert, true);
  assert.deepEqual(plan.tests, []);
  assert.equal(plan.runLiveE2e, false);
});

test('selectDailyProofPlan bounds source edits to direct 1-hop importers + exact file observers + developer smoke without directory-census blowup', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {
      'test/scripts/direct.test.js': 'test-infrastructure',
      'test/scripts/observer-file.test.js': 'test-infrastructure',
      'test/scripts/observer-dir.test.js': 'test-infrastructure',
      'test/scripts/unrelated.test.js': 'test-infrastructure',
      'test/smoke/core.test.js': 'test-infrastructure',
    },
    observations: {
      'test/scripts/observer-file.test.js': {files: ['scripts/checks/push-gate-change-proof.js']},
      'test/scripts/observer-dir.test.js': {directories: ['scripts/checks']},
    },
    extraFiles: {
      'scripts/checks/push-gate-change-proof.js': '// synthetic script\n',
    },
    testSources: {
      'test/scripts/observer-file.test.js':
        'import fs from \'node:fs\';\n' +
        'fs.readFileSync(\'scripts/checks/push-gate-change-proof.js\');\n',
      'test/scripts/observer-dir.test.js':
        'import fs from \'node:fs\';\n' +
        'fs.readdirSync(\'scripts/checks\');\n',
    },
    importers: {
      'scripts/checks/push-gate-change-proof.js': ['test/scripts/direct.test.js'],
    },
  });
  const plan = selectDailyProofPlan({
    root: dir,
    changedPaths: ['scripts/checks/push-gate-change-proof.js'],
  });
  assert.equal(plan.kind, SELECTION_PRECISE);
  assert.equal(plan.inert, false);
  assert.equal(plan.runLiveE2e, true);
  assert.deepEqual(
    plan.tests.map((entry) => entry.path),
    [
      'test/scripts/direct.test.js',
      'test/scripts/observer-file.test.js',
      'test/smoke/core.test.js',
      'test/spine/core.test.js',
    ],
    'selects direct importers + exact file observers + developer smoke + safety spine, excluding directory census scans and unrelated subsystem tests',
  );
});

test('selectDailyProofPlan falls back 1 hop to same-directory non-barrel parents when direct test importers are zero', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {
      'test/raft/parent.test.js': 'storage-raft',
      'test/raft/other.test.js': 'storage-raft',
      'test/query/cross.test.js': 'query-sql',
      'test/smoke/core.test.js': 'test-infrastructure',
    },
    importers: {
      'src/raft/helper.js': ['src/raft/parent.js', 'src/raft/index.js'],
      'src/raft/parent.js': ['test/raft/parent.test.js', 'test/query/cross.test.js'],
      'src/raft/index.js': ['test/raft/other.test.js'],
    },
  });
  const plan = selectDailyProofPlan({
    root: dir,
    changedPaths: ['src/raft/helper.js'],
  });
  assert.equal(plan.kind, SELECTION_PRECISE);
  assert.equal(plan.runLiveE2e, true);
  assert.deepEqual(
    plan.tests.map((entry) => entry.path),
    ['test/raft/parent.test.js', 'test/smoke/core.test.js', 'test/spine/core.test.js'],
    'follows same-dir non-barrel parent inside owner subsystem without following index.js barrel or widening',
  );
});

test('selectDailyProofPlan fails closed on unclassified changed tests and missing import graph', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {'test/smoke/core.test.js': 'test-infrastructure'},
  });
  const unclassified = selectDailyProofPlan({
    root: dir,
    changedPaths: ['test/raft/brand-new-unclassified.test.js'],
  });
  assert.equal(unclassified.kind, SELECTION_REFUSED);
  assert.equal(unclassified.refusalCode, REFUSAL_UNKNOWN_SCOPE);
  assert.equal(unclassified.runLiveE2e, false);

  const noGraphDir = createSyntheticRepo(t, {
    classes: {'test/smoke/core.test.js': 'test-infrastructure'},
    omitImportGraph: true,
  });
  const missingGraph = selectDailyProofPlan({
    root: noGraphDir,
    changedPaths: ['src/raft/log.js'],
  });
  assert.equal(missingGraph.kind, SELECTION_REFUSED);
  assert.equal(missingGraph.refusalCode, REFUSAL_UNKNOWN_SCOPE);
  assert.equal(missingGraph.runLiveE2e, false);
});

test('selectDailyProofPlan partitions convergence probes into observedElsewhere', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {
      'test/convergence/probe.test.js': 'convergence-topology',
      'test/smoke/core.test.js': 'test-infrastructure',
    },
    convergenceProbes: ['test/convergence/probe.test.js'],
  });
  const plan = selectDailyProofPlan({
    root: dir,
    changedPaths: ['test/convergence/probe.test.js'],
  });
  assert.equal(plan.kind, SELECTION_PRECISE);
  assert.deepEqual(plan.tests.map((entry) => entry.path),
    ['test/smoke/core.test.js', 'test/spine/core.test.js']);
  assert.deepEqual(
    plan.observedElsewhere.map((entry) => entry.path),
    ['test/convergence/probe.test.js'],
  );
});

test('selectDailyProofPlan fails closed on observation drift in an unchanged test', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {
      'test/scripts/drifted.test.js': 'test-infrastructure',
      'test/smoke/core.test.js': 'test-infrastructure',
    },
    extraFiles: {
      'scripts/checks/push-gate-change-proof.js': '// synthetic\n',
    },
    testSources: {
      'test/scripts/drifted.test.js':
        'import fs from \'node:fs\';\n' +
        'fs.readFileSync(\'scripts/checks/push-gate-change-proof.js\');\n',
    },
    // Manifest omits the file observation -> stale observation census must refuse.
    observations: {},
  });
  const plan = selectDailyProofPlan({
    root: dir,
    changedPaths: ['scripts/checks/push-gate-change-proof.js'],
  });
  assert.equal(plan.kind, SELECTION_REFUSED);
  assert.equal(plan.refusalCode, REFUSAL_UNKNOWN_SCOPE);
  assert.equal(plan.runLiveE2e, false);
});

test('selectDailyProofPlan fails closed on unowned non-inert source paths while admitting release-surface paths', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {'test/smoke/core.test.js': 'test-infrastructure'},
  });
  for (const unownedPath of ['mystery/unowned.js', 'src/brand-new-subsystem/foo.js']) {
    const refused = selectDailyProofPlan({root: dir, changedPaths: [unownedPath]});
    assert.equal(refused.kind, SELECTION_REFUSED, `${unownedPath} must refuse`);
    assert.equal(refused.refusalCode, REFUSAL_UNKNOWN_SCOPE);
    assert.equal(refused.runLiveE2e, false);
    assert.ok(refused.refusals.some((line) => line.includes(unownedPath)));
  }
  const releaseSurface = selectDailyProofPlan({
    root: dir,
    changedPaths: ['vendor/raft-rs-wasm/artifact-digest.json', 'package.json'],
  });
  assert.equal(releaseSurface.kind, SELECTION_PRECISE);
  assert.equal(releaseSurface.runLiveE2e, true);
});

const SPINE_FILES = Object.freeze([
  'test/spine/one.test.js', 'test/spine/two.test.js', 'test/smoke/core.test.js',
]);

function spineRepo(t, options = {}) {
  return createSyntheticRepo(t, {
    classes: {
      'test/smoke/core.test.js': 'test-infrastructure',
      'test/spine/one.test.js': 'test-infrastructure',
      'test/spine/two.test.js': 'test-infrastructure',
    },
    spineTests: SPINE_FILES,
    ...options,
  });
}

test('the Tier 1 plan for a one-file source range contains the whole safety spine', (t) => {
  const dir = spineRepo(t, {
    classes: {
      'test/smoke/core.test.js': 'test-infrastructure',
      'test/spine/one.test.js': 'test-infrastructure',
      'test/spine/two.test.js': 'test-infrastructure',
      'test/raft/parent.test.js': 'storage-raft',
    },
    importers: {'src/raft/helper.js': ['test/raft/parent.test.js']},
  });
  const plan = selectDailyProofPlan({root: dir, changedPaths: ['src/raft/helper.js']});
  assert.equal(plan.kind, SELECTION_PRECISE);
  const planned = plan.tests.map((entry) => entry.path);
  for (const spineFile of SPINE_FILES) {
    assert.ok(planned.includes(spineFile), `${spineFile} is in the plan`);
    assert.ok(plan.tests.find((entry) => entry.path === spineFile)
      .reasons.includes(REASON_SAFETY_SPINE), `${spineFile} carries the spine reason`);
  }
  assert.deepEqual(planned, ['test/raft/parent.test.js', 'test/smoke/core.test.js',
    'test/spine/one.test.js', 'test/spine/two.test.js']);
  assert.equal(plan.spineCount, SPINE_FILES.length, 'the spine count is the loaded spine');
  assert.equal(plan.smokeCount, 1, 'the smoke count stays the smoke manifest');
  assert.equal(plan.selectedCount, 1, 'the selected count is the direct selection only');
  assert.deepEqual(plan.tests.find((entry) => entry.path === 'test/smoke/core.test.js').reasons,
    ['developer-smoke', REASON_SAFETY_SPINE], 'a smoke file that is also spine keeps both reasons');
});

test('the Tier 1 plan takes its spine from the one spine loader, not the smoke manifest', (t) => {
  const dir = spineRepo(t, {spineTests: ['test/spine/one.test.js']});
  const plan = selectDailyProofPlan({root: dir, changedPaths: ['src/raft/helper.js']});
  assert.equal(plan.spineCount, loadSafetySpine(dir).length);
  assert.equal(plan.spineCount, 1);
  assert.equal(plan.smokeCount, 1);
  assert.deepEqual(plan.tests.map((entry) => entry.path),
    ['test/smoke/core.test.js', 'test/spine/one.test.js']);
});

test('inert ranges select no spine and report none', (t) => {
  const dir = spineRepo(t);
  const plan = selectDailyProofPlan({root: dir, changedPaths: ['docs/development/solver-runbook.md']});
  assert.equal(plan.inert, true);
  assert.deepEqual(plan.tests, []);
  assert.equal(plan.spineCount, 0);
  assert.equal(plan.runLiveE2e, false);
});

test('an inert path that a test observes selects that observer but still no spine', (t) => {
  const dir = spineRepo(t, {
    classes: {
      'test/smoke/core.test.js': 'test-infrastructure',
      'test/spine/one.test.js': 'test-infrastructure',
      'test/spine/two.test.js': 'test-infrastructure',
      'test/docs/observer.test.js': 'test-infrastructure',
    },
    observations: {'test/docs/observer.test.js': {files: ['docs/development/solver-runbook.md']}},
    extraFiles: {'docs/development/solver-runbook.md': '# runbook\n'},
    testSources: {'test/docs/observer.test.js': 'import fs from \'node:fs\';\n' +
      'fs.readFileSync(\'docs/development/solver-runbook.md\');\n'},
  });
  const plan = selectDailyProofPlan({root: dir, changedPaths: ['docs/development/solver-runbook.md']});
  assert.equal(plan.inert, false, 'an observer was admitted, so this is not the empty inert plan');
  assert.equal(plan.runLiveE2e, false);
  assert.equal(plan.spineCount, 0, 'no spine for a range with no non-inert path');
  const planned = plan.tests.map((entry) => entry.path);
  assert.ok(planned.includes('test/docs/observer.test.js'));
  for (const spineFile of ['test/spine/one.test.js', 'test/spine/two.test.js']) {
    assert.equal(planned.includes(spineFile), false, `${spineFile} is not selected`);
  }
});

test('a range mixing an inert and a source path includes the spine; a spine test is never left out as a convergence probe', (t) => {
  const dir = spineRepo(t, {convergenceProbes: ['test/spine/two.test.js']});
  const plan = selectDailyProofPlan({root: dir,
    changedPaths: ['docs/development/solver-runbook.md', 'src/raft/helper.js']});
  const planned = plan.tests.map((entry) => entry.path);
  assert.ok(planned.includes('test/spine/one.test.js'));
  assert.ok(planned.includes('test/spine/two.test.js'),
    'the spine is unconditional whatever the primary class');
  assert.deepEqual(plan.observedElsewhere, []);
});

test('a missing or invalid safety spine refuses the plan loudly instead of dropping it', (t) => {
  const dir = spineRepo(t);
  fs.rmSync(path.join(dir, SAFETY_SPINE_PATH));
  assert.throws(() => selectDailyProofPlan({root: dir, changedPaths: ['src/raft/helper.js']}),
    /ENOENT/u);
  writeSyntheticJson(dir, SAFETY_SPINE_PATH, {tests: []});
  assert.throws(() => selectDailyProofPlan({root: dir, changedPaths: ['src/raft/helper.js']}),
    /safety spine/u);
});

const WITNESS_CLASSES = Object.freeze({
  'test/smoke/core.test.js': 'test-infrastructure',
  'test/spine/core.test.js': 'test-infrastructure',
  'test/contract/alpha.test.js': 'storage-raft',
  'test/contract/dir/one.test.js': 'storage-raft',
  'test/contract/dir/two.test.js': 'storage-raft',
  'test/contract/beta.test.js': 'query-sql',
  'test/contract/doc.test.js': 'test-infrastructure',
  'test/pair/named.test.js': 'placement-rebalance',
  'test/rebalancer/in-opposite-subsystem.test.js': 'placement-rebalance',
  'test/partition/in-opposite-subsystem.test.js': 'storage-partition',
});

const WITNESS_FILES = Object.freeze({
  'src/raft/helper.js': '// owned\n',
  'src/query/executor.js': '// owned\n',
  'src/partition/service.js': '// owned\n',
  'src/rebalancer/coordinator.js': '// owned\n',
  'docs/development/solver-runbook.md': '# runbook\n',
});

const WITNESS_REGISTRY = Object.freeze({
  schemaVersion: 2,
  id: 'impact-contracts',
  contracts: {
    'alpha-contract': {
      description: 'alpha',
      owners: ['src/raft/'],
      tests: ['test/contract/alpha.test.js', 'test/contract/dir/'],
    },
    'beta-contract': {
      description: 'beta', owners: ['src/query/'], tests: ['test/contract/beta.test.js'],
    },
    'doc-contract': {
      description: 'doc', owners: ['docs/development/'], tests: ['test/contract/doc.test.js'],
    },
    'pair-contract': {
      description: 'pair',
      owners: ['src/partition/', 'src/rebalancer/'],
      tests: ['test/pair/named.test.js'],
    },
  },
  coupledPairs: {
    'left-right': {
      description: 'left right',
      contract: 'pair-contract',
      endpoints: [
        {id: 'left', owners: ['src/partition/']},
        {id: 'right', owners: ['src/rebalancer/']},
      ],
      witnessTests: ['test/pair/named.test.js'],
    },
  },
});

function witnessRepo(t, options = {}) {
  return createSyntheticRepo(t, {
    classes: WITNESS_CLASSES,
    spineTests: ['test/spine/core.test.js'],
    impactRegistry: WITNESS_REGISTRY,
    ...options,
    extraFiles: {...WITNESS_FILES, ...options.extraFiles},
  });
}

function reasonsOf(plan, testPath) {
  return plan.tests.find((entry) => entry.path === testPath)?.reasons;
}

function withoutClass(testPath) {
  return Object.fromEntries(Object.entries(WITNESS_CLASSES).filter(([key]) => key !== testPath));
}

test('a source path matching an impact contract selects exactly that contract witnesses, with the contract as reason', (t) => {
  const dir = witnessRepo(t);
  const plan = selectDailyProofPlan({root: dir, changedPaths: ['src/raft/helper.js']});
  assert.equal(plan.kind, SELECTION_PRECISE);
  const impact = `${REASON_IMPACT_WITNESS}: alpha-contract`;
  for (const witness of ['test/contract/alpha.test.js', 'test/contract/dir/one.test.js',
    'test/contract/dir/two.test.js']) {
    assert.deepEqual(reasonsOf(plan, witness), [impact], `${witness} is in the plan because of its contract`);
  }
  assert.deepEqual(plan.tests.map((entry) => entry.path), [
    'test/contract/alpha.test.js', 'test/contract/dir/one.test.js', 'test/contract/dir/two.test.js',
    'test/smoke/core.test.js', 'test/spine/core.test.js',
  ], 'no other contract and no unrelated test is selected');
  assert.equal(plan.witnessCount, 3);
  assert.equal(plan.spineCount, 1, 'the spine count stays the spine');
  assert.equal(plan.selectedCount, 0, 'the selected count stays the direct selection');
  assert.deepEqual(plan.coupledPairs, []);
  assert.deepEqual(plan.explanation,
    ['interaction witnesses: 3 tests (1 impact contracts, 0 coupled pairs fired)']);
});

test('every changed source path contributes its own contracts, and each witness names the right contract', (t) => {
  const dir = witnessRepo(t);
  const plan = selectDailyProofPlan({root: dir,
    changedPaths: ['src/raft/helper.js', 'src/query/executor.js']});
  assert.deepEqual(reasonsOf(plan, 'test/contract/beta.test.js'),
    [`${REASON_IMPACT_WITNESS}: beta-contract`]);
  assert.deepEqual(reasonsOf(plan, 'test/contract/alpha.test.js'),
    [`${REASON_IMPACT_WITNESS}: alpha-contract`]);
  assert.equal(plan.witnessCount, 4);
});

test('a deleted source path still fires its contract', (t) => {
  const dir = witnessRepo(t);
  const plan = selectDailyProofPlan({root: dir, changedPaths: ['src/raft/helper.js'],
    vanishedPaths: new Set(['src/raft/helper.js'])});
  assert.equal(plan.witnessCount, 3, 'a removed owner file still owes its contract witnesses');
  assert.deepEqual(reasonsOf(plan, 'test/contract/alpha.test.js'),
    [`${REASON_IMPACT_WITNESS}: alpha-contract`]);
});

test('a path matching two contracts adds both after an earlier path matched the first', (t) => {
  const bravo = {
    description: 'bravo', owners: ['src/raft/helper.js'],
    tests: ['test/contract/alpha.test.js', 'test/contract/bravo.test.js'],
  };
  const dir = witnessRepo(t, {
    classes: {...WITNESS_CLASSES, 'test/contract/bravo.test.js': 'storage-raft'},
    impactRegistry: {...WITNESS_REGISTRY,
      contracts: {...WITNESS_REGISTRY.contracts, 'bravo-contract': bravo}},
  });
  const plan = selectDailyProofPlan({root: dir,
    changedPaths: ['src/raft/other.js', 'src/raft/helper.js']});
  assert.deepEqual(reasonsOf(plan, 'test/contract/bravo.test.js'),
    [`${REASON_IMPACT_WITNESS}: bravo-contract`], 'the second contract of the later path is selected');
  assert.deepEqual(reasonsOf(plan, 'test/contract/alpha.test.js'),
    [`${REASON_IMPACT_WITNESS}: alpha-contract`, `${REASON_IMPACT_WITNESS}: bravo-contract`],
    'a test both contracts name carries both contract ids');
  assert.equal(plan.witnessCount, 4);
  const alone = selectDailyProofPlan({root: dir, changedPaths: ['src/raft/helper.js']});
  assert.equal(alone.witnessCount, 4, 'one path matching two contracts adds both');
});

test('a source path matching no contract adds no witness, and a changed test adds none either', (t) => {
  const dir = witnessRepo(t);
  const source = selectDailyProofPlan({root: dir, changedPaths: ['src/transport/channel.js']});
  assert.equal(source.witnessCount, 0);
  assert.deepEqual(source.tests.map((entry) => entry.path), ['test/smoke/core.test.js', 'test/spine/core.test.js']);
  assert.deepEqual(source.explanation,
    ['interaction witnesses: 0 tests (0 impact contracts, 0 coupled pairs fired)']);
  const changedTest = selectDailyProofPlan({root: dir, changedPaths: ['test/contract/beta.test.js']});
  assert.equal(changedTest.witnessCount, 0, 'a changed test file is not a contract owner path');
  assert.deepEqual(reasonsOf(changedTest, 'test/contract/beta.test.js'), ['changed-test']);
});

test('a range with a source path selects witnesses whether or not any test file changed', (t) => {
  const dir = witnessRepo(t);
  const mixed = selectDailyProofPlan({root: dir,
    changedPaths: ['src/raft/helper.js', 'test/contract/beta.test.js']});
  const sourceOnly = selectDailyProofPlan({root: dir, changedPaths: ['src/raft/helper.js']});
  assert.equal(mixed.witnessCount, 3);
  assert.equal(sourceOnly.witnessCount, 3);
});

test('an inert range selects no interaction witness even when a contract owns the inert path', (t) => {
  const dir = witnessRepo(t);
  const plan = selectDailyProofPlan({root: dir, changedPaths: ['docs/development/solver-runbook.md']});
  assert.equal(plan.inert, true);
  assert.deepEqual(plan.tests, []);
  assert.equal(plan.witnessCount, 0);
  assert.deepEqual(plan.coupledPairs, []);
  assert.deepEqual(plan.explanation, []);
  fs.rmSync(path.join(dir, IMPACT_CONTRACTS_PATH));
  assert.doesNotThrow(() => selectDailyProofPlan({root: dir,
    changedPaths: ['docs/development/solver-runbook.md']}), 'an inert range never reads the registry');
});

test('an inert path a test observes keeps its observer and gains no interaction witness', (t) => {
  const dir = witnessRepo(t, {
    observations: {'test/contract/doc.test.js': {files: ['docs/development/solver-runbook.md']}},
    testSources: {'test/contract/doc.test.js': 'import fs from \'node:fs\';\n' +
      'fs.readFileSync(\'docs/development/solver-runbook.md\');\n'},
  });
  const plan = selectDailyProofPlan({root: dir, changedPaths: ['docs/development/solver-runbook.md']});
  assert.equal(plan.runLiveE2e, false);
  assert.equal(plan.witnessCount, 0);
  assert.equal(reasonsOf(plan, 'test/contract/doc.test.js').some((reason) =>
    reason.startsWith(REASON_IMPACT_WITNESS)), false, 'selected as an observer only');
  assert.deepEqual(plan.explanation, []);
});

test('a refused plan carries no interaction witness and does not read the registry', (t) => {
  const dir = witnessRepo(t);
  const plan = selectDailyProofPlan({root: dir,
    changedPaths: ['src/raft/helper.js', 'test/raft/brand-new-unclassified.test.js']});
  assert.equal(plan.kind, SELECTION_REFUSED);
  assert.deepEqual(plan.tests, []);
  assert.equal(plan.witnessCount, 0);
  assert.deepEqual(plan.coupledPairs, []);
  assert.deepEqual(plan.explanation, []);
  fs.rmSync(path.join(dir, IMPACT_CONTRACTS_PATH));
  assert.equal(selectDailyProofPlan({root: dir,
    changedPaths: ['mystery/unowned.js']}).kind, SELECTION_REFUSED);
});

test('a touched coupled pair puts its named witnesses in the plan and names the owed subsystem proof, without joining the subsystem', (t) => {
  const dir = witnessRepo(t);
  const plan = selectDailyProofPlan({root: dir, changedPaths: ['src/partition/service.js']});
  assert.deepEqual(reasonsOf(plan, 'test/pair/named.test.js'),
    [`${REASON_COUPLED_WITNESS}: left-right`, `${REASON_IMPACT_WITNESS}: pair-contract`]);
  assert.equal(plan.tests.some((entry) => entry.path === 'test/rebalancer/in-opposite-subsystem.test.js'),
    false, 'the opposite endpoint subsystem is not joined in Tier 1');
  assert.deepEqual(plan.coupledPairs, [{
    id: 'left-right',
    changedPaths: ['src/partition/service.js'],
    owedSubsystems: ['placement-rebalance'],
  }]);
  assert.equal(plan.explanation.length, 2);
  assert.equal(plan.explanation[0],
    'interaction witnesses: 1 tests (1 impact contracts, 1 coupled pairs fired)');
  assert.equal(plan.explanation[1],
    'coupled pair left-right fired by src/partition/service.js: its named witness tests are in ' +
    'the plan; its subsystem-wide proof is owed to nightly or release: placement-rebalance');
  const other = selectDailyProofPlan({root: dir, changedPaths: ['src/rebalancer/coordinator.js']});
  assert.deepEqual(other.coupledPairs.map((pair) => pair.owedSubsystems), [['storage-partition']]);
  assert.equal(other.tests.some((entry) => entry.path === 'test/partition/in-opposite-subsystem.test.js'), false);
});

test('a coupled pair touched by several changed paths is named once with all of them', (t) => {
  const dir = witnessRepo(t);
  const plan = selectDailyProofPlan({root: dir,
    changedPaths: ['src/partition/service.js', 'src/partition/other.js']});
  assert.deepEqual(plan.coupledPairs.map((pair) => [pair.id, pair.changedPaths]),
    [['left-right', ['src/partition/other.js', 'src/partition/service.js']]]);
});

test('a witness the registry names but no classified test backs fails the selection loudly', (t) => {
  const unclassified = witnessRepo(t, {
    classes: withoutClass('test/contract/alpha.test.js'),
    extraFiles: {'test/contract/alpha.test.js': '// on disk, not classified\n'},
  });
  assert.throws(() => selectDailyProofPlan({root: unclassified, changedPaths: ['src/raft/helper.js']}),
    /not a classified test: contract alpha-contract: test\/contract\/alpha\.test\.js/u);
  const nothing = witnessRepo(t, {
    classes: Object.fromEntries(Object.entries(WITNESS_CLASSES)
      .filter(([key]) => !key.startsWith('test/contract/dir/'))),
    extraFiles: {'test/contract/dir/one.test.js': '// on disk, not classified\n'},
    impactRegistry: {
      ...WITNESS_REGISTRY,
      contracts: {...WITNESS_REGISTRY.contracts,
        'alpha-contract': {description: 'alpha', owners: ['src/raft/'], tests: ['test/contract/dir/']}},
    },
  });
  assert.throws(() => selectDailyProofPlan({root: nothing, changedPaths: ['src/raft/helper.js']}),
    /not a classified test: contract alpha-contract: no classified test/u);
});

test('a witness missing on disk fails the selection through the registry owner, whichever path changed', (t) => {
  for (const witness of ['test/contract/alpha.test.js', 'test/pair/named.test.js']) {
    const dir = witnessRepo(t);
    fs.rmSync(path.join(dir, witness));
    assert.throws(() => selectDailyProofPlan({root: dir, changedPaths: ['src/transport/channel.js']}),
      new RegExp(`impact contract registry is unusable: .*dead path: ${witness.replace(/\./gu, '\\.')}`, 'u'),
      witness);
  }
});

test('a missing, unparsable or unsound impact registry fails the selection loudly with the owner problems, whatever path changed', (t) => {
  const missing = witnessRepo(t, {omitImpactRegistry: true});
  assert.throws(() => selectDailyProofPlan({root: missing, changedPaths: ['src/transport/channel.js']}),
    /impact contract registry is unusable: missing impact contract registry: test\/shards\/impact-contracts\.json/u);
  const unparsable = witnessRepo(t);
  fs.writeFileSync(path.join(unparsable, IMPACT_CONTRACTS_PATH), '{not json', UTF8);
  assert.throws(() => selectDailyProofPlan({root: unparsable, changedPaths: ['src/transport/channel.js']}),
    /impact contract registry is unusable: invalid JSON/u);
  const unsound = {
    'schema version': {...WITNESS_REGISTRY, schemaVersion: 1},
    'contracts is not a record': {...WITNESS_REGISTRY, contracts: []},
    'no coupled pairs': {...WITNESS_REGISTRY, coupledPairs: {}},
    'contract without tests': {...WITNESS_REGISTRY, contracts: {...WITNESS_REGISTRY.contracts,
      'beta-contract': {description: 'beta', owners: ['src/query/']}}},
    'contract owner is dead': {...WITNESS_REGISTRY, contracts: {...WITNESS_REGISTRY.contracts,
      'beta-contract': {description: 'beta', owners: ['src/nowhere/'], tests: ['test/contract/beta.test.js']}}},
    'pair without witnessTests': {...WITNESS_REGISTRY, coupledPairs: {'left-right':
      {...WITNESS_REGISTRY.coupledPairs['left-right'], witnessTests: undefined}}},
  };
  for (const [label, registry] of Object.entries(unsound)) {
    const dir = witnessRepo(t, {impactRegistry: registry});
    assert.throws(() => selectDailyProofPlan({root: dir, changedPaths: ['src/transport/channel.js']}),
      /impact contract registry is unusable: \S/u, label);
  }
});

test('a witness that is a convergence probe is observed elsewhere and not counted as an executed witness', (t) => {
  const dir = witnessRepo(t, {convergenceProbes: ['test/contract/alpha.test.js']});
  const plan = selectDailyProofPlan({root: dir, changedPaths: ['src/raft/helper.js']});
  assert.deepEqual(plan.observedElsewhere.map((entry) => entry.path), ['test/contract/alpha.test.js']);
  assert.equal(plan.witnessCount, 2);
});

test('selectDailyProofPlan invokes helperImportClosure transitively for changed test-support helpers without widening product imports', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {
      'test/distributed/cluster-readiness.test.js': 'distributed-harness',
      'test/query/uses-fixture.test.js': 'query-sql',
      'test/raft/transitive-product.test.js': 'storage-raft',
      'test/smoke/core.test.js': 'test-infrastructure',
    },
    importers: {
      'test/distributed/harness/topology.js': ['test/distributed/harness/cluster.js'],
      'test/distributed/harness/cluster.js': ['test/distributed/cluster-readiness.test.js'],
      'src/test-helpers/shared-fixture.js': ['test/query/uses-fixture.test.js'],
      'src/raft/core.js': ['src/raft/mid.js'],
      'src/raft/mid.js': ['src/raft/top.js'],
      'src/raft/top.js': ['test/raft/transitive-product.test.js'],
    },
  });
  const helperPlan = selectDailyProofPlan({
    root: dir,
    changedPaths: ['test/distributed/harness/topology.js', 'src/test-helpers/shared-fixture.js'],
  });
  assert.equal(helperPlan.kind, SELECTION_PRECISE);
  assert.deepEqual(reasonsOf(helperPlan, 'test/distributed/cluster-readiness.test.js'),
    [`${REASON_HELPER_IMPORTER}: test/distributed/harness/topology.js`]);
  assert.deepEqual(reasonsOf(helperPlan, 'test/query/uses-fixture.test.js'), [
    'direct-importer: src/test-helpers/shared-fixture.js',
    `${REASON_HELPER_IMPORTER}: src/test-helpers/shared-fixture.js`,
  ]);
  const productPlan = selectDailyProofPlan({root: dir, changedPaths: ['src/raft/core.js']});
  assert.equal(
    productPlan.tests.some((entry) => entry.path === 'test/raft/transitive-product.test.js'),
    false,
    'product imports stay bounded and do not transitively close like test-support helpers',
  );
});

test('selectDailyProofPlan admits genuine 1-hop cross-subsystem direct test importers while keeping 2-hop parent fallback within owner subsystem', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {
      'test/transaction/locking-read.test.js': 'transactions',
      'test/query/local.test.js': 'query-sql',
      'test/smoke/core.test.js': 'test-infrastructure',
    },
    importers: {
      'src/query/locking-read.js': ['test/transaction/locking-read.test.js'],
    },
  });
  const plan = selectDailyProofPlan({root: dir, changedPaths: ['src/query/locking-read.js']});
  assert.equal(plan.kind, SELECTION_PRECISE);
  assert.deepEqual(reasonsOf(plan, 'test/transaction/locking-read.test.js'),
    ['direct-importer: src/query/locking-read.js']);
});

test('real repository Tier 1 selector catches all 9 witnesses from 9e176795e on their breaking ranges', () => {
  const topologyPlan = selectDailyProofPlan({
    root: REPO_ROOT,
    changedPaths: ['test/distributed/harness/scenario-host-topology.js'],
  });
  assert.equal(topologyPlan.kind, SELECTION_PRECISE);
  assert.ok(
    topologyPlan.tests.some((entry) =>
      entry.path === 'test/distributed/harness/__tests__/cluster-stop-load-config-readiness.test.js'),
    'scenario-host-topology.js helper closure catches cluster-stop-load-config-readiness.test.js',
  );
  const routingPlan = selectDailyProofPlan({
    root: REPO_ROOT,
    changedPaths: ['src/partition/partition-routing-completeness.js'],
  });
  assert.equal(routingPlan.kind, SELECTION_PRECISE);
  const selected = new Set(routingPlan.tests.map((entry) => entry.path));
  for (const witness of [
    'test/query/torn-partition-map-routing-completeness.test.js',
    'test/transaction/queryable-core-j4-locking-read-journey.test.js',
    'test/index-management/queryable-core-j3-local-compound-index-journey.test.js',
    'test/migration/sql-query-engine-dual-write-mode.test.js',
    'test/query/distributed-sql-baseline-gaps.test.js',
    'test/query/sql-query-engine-distributed-transactions.test.js',
    'test/query/sql-query-engine-transaction-owned-commit-mode.test.js',
    'test/query/tx-metadata-pgwire-and-result-representation.test.js',
    'test/transaction/transaction-support.test.js',
  ]) {
    assert.ok(selected.has(witness), `partition-routing-completeness must select ${witness}`);
  }
});

test('TE-6: runLiveE2e skips edits outside live MovieLens E2E closure and fires on any mixed closure/static/machinery change', (t) => {
  const dir = createSyntheticRepo(t, {
    classes: {
      'test/query/unit-only.test.js': 'query-sql',
      'test/smoke/core.test.js': 'test-infrastructure',
    },
    importers: {
      'src/runtime/server.js': ['src/index.js'],
      'src/query/executor.js': ['src/runtime/server.js'],
      'test/distributed/harness/cluster.js': [
        'examples/service-data-affinity/run-movielens-3node-e2e.js',
      ],
      'scripts/test-machine-factor.js': [
        'examples/service-data-affinity/run-movielens-3node-e2e.js',
      ],
    },
  });

  // Pure edits outside the live E2E closure skip live MovieLens E2E.
  for (const exemptPaths of [
    ['test/query/unit-only.test.js'],
    ['scripts/solve/board.js'],
    ['models/active-gate.tla'],
  ]) {
    const plan = selectDailyProofPlan({root: dir, changedPaths: exemptPaths});
    assert.equal(plan.kind, SELECTION_PRECISE, JSON.stringify(exemptPaths));
    assert.equal(plan.runLiveE2e, false, `${JSON.stringify(exemptPaths)} should skip live E2E`);
  }

  // Adversarial mixed-change controls: exempt unit test + ANY closure/static/machinery path
  // MUST trigger runLiveE2e = true.
  for (const trigger of [
    'src/query/executor.js',
    'test/distributed/harness/cluster.js',
    'wit/lagrange-service.wit',
    'vendor/raft-rs-wasm/artifact-digest.json',
    'package.json',
    'package-lock.json',
    'data/examples/movielens-100k/u.data',
    'scripts/test-machine-factor.js',
    'examples/service-data-affinity/movie-ranking.js',
    'scripts/checks/daily-change-selection.js',
  ]) {
    const plan = selectDailyProofPlan({
      root: dir,
      changedPaths: ['test/query/unit-only.test.js', trigger],
    });
    assert.equal(plan.kind, SELECTION_PRECISE, trigger);
    assert.equal(plan.runLiveE2e, true, `mixed edit with ${trigger} must trigger live E2E`);
  }

  // Vanished/deleted file inside closure or non-test source fails closed -> runLiveE2e = true.
  const vanishedInClosure = selectDailyProofPlan({
    root: dir,
    changedPaths: ['test/query/unit-only.test.js', 'src/query/executor.js'],
    vanishedPaths: new Set(['src/query/executor.js']),
  });
  assert.equal(vanishedInClosure.runLiveE2e, true, 'vanished closure file must trigger live E2E');

  const vanishedUnlistedSource = selectDailyProofPlan({
    root: dir,
    changedPaths: ['test/query/unit-only.test.js', 'src/query/deleted-old.js'],
    vanishedPaths: new Set(['src/query/deleted-old.js']),
  });
  assert.equal(vanishedUnlistedSource.runLiveE2e, true,
    'vanished non-test source file must fail closed to runLiveE2e = true');
});

test('TE-6: requiresLiveMovieLensE2e fails closed on missing/unsealed import graph, missing entrypoints, and unclassifiable paths', (t) => {
  const noGraph = createSyntheticRepo(t, {
    classes: {'test/query/unit-only.test.js': 'query-sql', 'test/smoke/core.test.js': 'test-infrastructure'},
    omitImportGraph: true,
  });
  assert.equal(requiresLiveMovieLensE2e({
    root: noGraph,
    changedPaths: ['test/query/unit-only.test.js'],
  }), true, 'missing import graph must fail closed to runLiveE2e = true');

  const unsealed = createSyntheticRepo(t, {
    classes: {'test/query/unit-only.test.js': 'query-sql', 'test/smoke/core.test.js': 'test-infrastructure'},
    importers: {
      'src/runtime/server.js': ['src/index.js'],
      'scripts/test-machine-factor.js': [
        'examples/service-data-affinity/run-movielens-3node-e2e.js',
      ],
    },
  });
  fs.writeFileSync(path.join(unsealed, IMPORT_GRAPH_SEAL_PATH), JSON.stringify({
    importGraphSchemaVersion: 1,
    sourceDigest: 'mismatch',
    producerInputDigest: 'p1',
    resolverStateDigest: 'r1',
    snapshotDigest: 'n1',
  }));
  assert.equal(requiresLiveMovieLensE2e({
    root: unsealed,
    changedPaths: ['test/query/unit-only.test.js'],
  }), true, 'unsealed import graph must fail closed to runLiveE2e = true');

  // Incomplete graph missing one entrypoint fails closed.
  const incompleteGraph = createSyntheticRepo(t, {
    classes: {'test/query/unit-only.test.js': 'query-sql', 'test/smoke/core.test.js': 'test-infrastructure'},
    importers: {'src/runtime/server.js': ['src/index.js']},
  });
  assert.equal(selectDailyProofPlan({
    root: incompleteGraph,
    changedPaths: ['test/query/unit-only.test.js'],
  }).runLiveE2e, true, 'graph missing run-movielens-3node-e2e.js must fail closed');

  // Real repository sanity check: pure unit test or solve script skips E2E, while
  // mixing with scripts/test-machine-factor.js or src/query/sql-query-engine.js triggers E2E.
  assert.equal(selectDailyProofPlan({
    root: REPO_ROOT,
    changedPaths: ['test/query/distributed-sql-baseline-gaps.test.js'],
  }).runLiveE2e, false, 'pure unit test outside closure skips live E2E in real repo');
  assert.equal(selectDailyProofPlan({
    root: REPO_ROOT,
    changedPaths: ['scripts/solve/board.js'],
  }).runLiveE2e, false, 'scripts/solve edit skips live E2E in real repo');
  assert.equal(selectDailyProofPlan({
    root: REPO_ROOT,
    changedPaths: ['test/query/distributed-sql-baseline-gaps.test.js', 'scripts/test-machine-factor.js'],
  }).runLiveE2e, true, 'mixed edit with scripts/test-machine-factor.js triggers live E2E in real repo');
  assert.equal(selectDailyProofPlan({
    root: REPO_ROOT,
    changedPaths: ['test/query/distributed-sql-baseline-gaps.test.js', 'src/query/sql-query-engine.js'],
  }).runLiveE2e, true, 'mixed edit with src/index.js closure file triggers live E2E in real repo');
  assert.equal(requiresLiveMovieLensE2e({
    root: REPO_ROOT,
    changedPaths: ['mystery/unclassifiable.foo'],
  }), true, 'unclassifiable path fails closed to runLiveE2e = true');

  // Dynamically spawned runtime workers and their transitive imports MUST trigger live E2E.
  for (const workerFile of [
    'src/runtime/wasi-component-cell-worker.js',
    'src/runtime/component-export-resolution.js',
    'src/runtime/wasi-component-derivation-worker.js',
    'src/threading/service-worker.js',
  ]) {
    assert.equal(selectDailyProofPlan({
      root: REPO_ROOT,
      changedPaths: [workerFile],
    }).runLiveE2e, true, `${workerFile} must trigger live E2E`);
    assert.equal(selectDailyProofPlan({
      root: REPO_ROOT,
      changedPaths: ['test/query/distributed-sql-baseline-gaps.test.js', workerFile],
    }).runLiveE2e, true, `mixed edit with ${workerFile} must trigger live E2E`);
  }
});

test('TE-1: primary-classes.json change selects test-primary-classification.test.js without false-positive observers', () => {
  const plan = selectDailyProofPlan({
    root: REPO_ROOT,
    changedPaths: ['test/shards/primary-classes.json'],
  });
  assert.equal(plan.kind, SELECTION_PRECISE);
  const selected = new Set(plan.tests.map((entry) => entry.path));
  assert.ok(
    selected.has('test/scripts/test-primary-classification.test.js'),
    'primary-classes.json change must select test/scripts/test-primary-classification.test.js',
  );
  assert.equal(
    selected.has('test/active-gate/active-gate-authoritative-repair-convergence.test.js'),
    false,
    'unrelated active-gate test must not falsely observe test/shards/primary-classes.json',
  );
});
