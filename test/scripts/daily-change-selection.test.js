import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  loadDeveloperSmokeTests,
  selectDailyProofPlan,
} from '../../scripts/checks/daily-change-selection.js';
import {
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
} from '../../scripts/checks/test-primary-classification-constants.js';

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
  const cfg = {...SYNTHETIC_DEFAULTS, ...options};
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
