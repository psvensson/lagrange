import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {collectLiveInputs, refreshImportGraphReport, verifyImportGraphReport} from
  '../../scripts/generate-global-owner-debt-inventory.js';
import {buildInventory as buildPriorityRecoveryInventory} from
  '../../scripts/generate-priority-recovery-owner-inventory.js';
import {listJavaScriptFiles, sha256} from
  '../../scripts/global-owner-debt-inventory/helpers.js';
import {METRIC_REPORTS, OWNER_DEBT_METRIC_IDS} from '../../scripts/metric-report-constants.js';
import {
  FROM_REPORT_FLAG, beginMetricMeasurement, ensureMetricReports,
  finishMetricMeasurement, readCurrentMetricReport,
} from '../../scripts/metric-report-provenance.js';
import {
  BASELINE_CONCURRENCY,
  addComplexTest,
  cleanupOwnedPaths,
  cloneMetricFixture,
  createMetricFixture,
  createSealedMetricBaseline,
  createSiblingWorktreeFixture as createOwnedSiblingWorktreeFixture,
  runMetricProducer,
  runScriptAsync,
  runWithConcurrency,
} from './metric-report-fixture.js';

const CHECKER_CONCURRENCY = BASELINE_CONCURRENCY;

let suiteBaseline = null;

before(async () => {
  suiteBaseline = await createSealedMetricBaseline();
});

after(() => {
  if (!suiteBaseline) return;
  let assertionError = null;
  try {
    suiteBaseline.assertUnchanged();
  } catch (error) {
    assertionError = error;
  }
  const baseline = suiteBaseline;
  suiteBaseline = null;
  baseline.cleanup({originalError: assertionError});
  if (assertionError !== null) throw assertionError;
});

function reportFiles(root) {
  return Object.fromEntries(OWNER_DEBT_METRIC_IDS.map((id) => {
    const filename = path.join(root, METRIC_REPORTS[id].reportPath);
    return [id, {bytes: fs.readFileSync(filename, 'utf8'), ino: fs.statSync(filename).ino}];
  }));
}

test('fresh graph cannot authorize metrics from previous source bytes', async (t) => {
  const root = cloneMetricFixture(suiteBaseline.sealedRoot, t);
  runMetricProducer(root, 'check-circular-dependencies.js');
  await refreshImportGraphReport(root, listJavaScriptFiles(root));
  const before = await collectLiveInputs(root);
  const previousReports = reportFiles(root);
  addComplexTest(root);
  await refreshImportGraphReport(root, listJavaScriptFiles(root));
  const after = await collectLiveInputs(root);
  assert.equal(after.complexity.count, before.complexity.count + 1,
    'inventory measures the changed function despite restored source mtime');
  assert.notDeepEqual(after.identities.complexity, before.identities.complexity,
    'changed measured source payload changes inventory identity');
  const changedReports = reportFiles(root);
  for (const id of ['cognitive', 'duplicationSource']) {
    assert.deepEqual(changedReports[id], previousReports[id], `${id} was not regenerated`);
  }
  for (const id of ['complexity', 'cycles', 'duplicationTest', 'fileSize']) {
    assert.notEqual(changedReports[id].bytes, previousReports[id].bytes, `${id} refreshes its seal`);
  }
  ensureMetricReports(root);
  assert.deepEqual(reportFiles(root), changedReports, 'matching inputs neither rewrite nor replace reports');
  for (const id of OWNER_DEBT_METRIC_IDS) {
    assert.ok(readCurrentMetricReport(root, id), `${id} producer seals the current measurement`);
  }
  fs.writeFileSync(path.join(root, 'test/cycle-a.js'), 'import \'./cycle-b.js\';\n');
  fs.writeFileSync(path.join(root, 'test/cycle-b.js'), 'import \'./cycle-a.js\';\n');
  await refreshImportGraphReport(root, listJavaScriptFiles(root));
  const ratchet = await collectLiveInputs(root);
  assert.equal(ratchet.cycles.cycleGroups.length, 1,
    'a real red cycle ratchet still supplies its complete freshly sealed measurement');
  const producerFile = path.join(root, 'scripts/check-complexity.js');
  fs.writeFileSync(producerFile, fs.readFileSync(producerFile, 'utf8')
    .replace('const TARGET_THRESHOLD = 12;', 'const TARGET_THRESHOLD = 13;'));
  await refreshImportGraphReport(root, listJavaScriptFiles(root));
  const configured = await collectLiveInputs(root);
  assert.equal(configured.complexity.count, ratchet.complexity.count,
    'configuration witness preserves the violation count');
  assert.equal(configured.complexity.targetThreshold, 13, 'real producer uses changed configuration');
  assert.notDeepEqual(configured.identities.complexity, ratchet.identities.complexity,
    'changed measured configuration payload changes inventory identity');
  const savedOptions = process.env.NODE_OPTIONS;
  try {
    process.env.NODE_OPTIONS = `${savedOptions || ''} --no-warnings`.trim();
    const runtimeChanged = await collectLiveInputs(root);
    assert.deepEqual(runtimeChanged.identities, configured.identities,
      'validated semantic inventory identities remain equal across runtime cache identities');
    assert.notDeepEqual(runtimeChanged.complexity.provenance, configured.complexity.provenance,
      'the local report was actually remeasured and sealed for the changed runtime');
  } finally {
    if (savedOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedOptions;
  }
});

test('invalid report custody cannot be reused and changed measurement inputs refuse a seal', (t) => {
  const root = cloneMetricFixture(suiteBaseline.sealedRoot, t);
  const filename = path.join(root, METRIC_REPORTS.complexity.reportPath);
  const original = fs.readFileSync(filename, 'utf8');
  const report = JSON.parse(original);
  for (const broken of [null, {}, {...report, count: 99},
    {...report, provenance: {...report.provenance, id: 'cognitive'}}]) {
    fs.writeFileSync(filename, JSON.stringify(broken));
    assert.equal(readCurrentMetricReport(root, 'complexity'), null, 'unsealed or altered report is stale');
  }
  fs.writeFileSync(filename, '{');
  assert.equal(readCurrentMetricReport(root, 'complexity'), null, 'malformed JSON is stale');
  fs.writeFileSync(filename, original);
  const measurement = beginMetricMeasurement('complexity', {root});
  addComplexTest(root);
  assert.throws(() => finishMetricMeasurement(measurement, report),
    /inputs changed during measurement/, 'cannot label previous measurement with new source');
  assert.equal(readCurrentMetricReport(root, 'complexity'), null, 'previous seal remains stale');
  assert.equal(fs.readFileSync(filename, 'utf8'), original, 'failed measurement preserves prior bytes');
  const scoped = beginMetricMeasurement('complexity', {root, targets: ['test/'],
    reportPath: 'test-output/analysis/complexity-scoped.json'});
  finishMetricMeasurement(scoped, report);
  fs.copyFileSync(path.join(root, scoped.reportPath), filename);
  assert.equal(readCurrentMetricReport(root, 'complexity'), null, 'scoped report cannot certify full scope');
  fs.writeFileSync(path.join(root, 'scripts/check-complexity.js'), 'process.exit(1);\n');
  assert.throws(() => ensureMetricReports(root), /metric report refresh failed: complexity/,
    'exit 1 without a fresh report is a failed measurement, not an accepted ratchet');
  const partialProducer = 'import fs from \'node:fs\';\n' +
    `fs.writeFileSync(${JSON.stringify(filename)}, JSON.stringify({count: 0}));\n` +
    'process.exit(1);\n';
  fs.writeFileSync(path.join(root, 'scripts/check-complexity.js'), partialProducer);
  assert.throws(() => ensureMetricReports(root), /metric report refresh failed: complexity/,
    'partial unsealed output followed by exit 1 cannot authorize inventory');
});

test('import-graph and priority-recovery generators cruise sibling roots sharing an ancestor',
  async (t) => {
    const ownedPaths = [];
    t.after(() => cleanupOwnedPaths(ownedPaths));
    const templateRoot = cloneMetricFixture(suiteBaseline.unsealedRoot);
    ownedPaths.push(templateRoot);
    const siblingRoot = fs.mkdtempSync(
      path.join(path.dirname(process.cwd()), '.tmp-metric-prov-'),
    );
    ownedPaths.push(siblingRoot);
    for (const targetRoot of [templateRoot, siblingRoot]) {
      if (targetRoot !== templateRoot) {
        fs.cpSync(templateRoot, siblingRoot, {recursive: true, verbatimSymlinks: true});
      }
      fs.mkdirSync(path.join(targetRoot, 'src/admin'), {recursive: true});
      fs.writeFileSync(path.join(targetRoot, 'src/admin/priority-recovery-evidence.js'),
        'export const buildEvidence = () => ({ok: true});\n');
      fs.writeFileSync(path.join(targetRoot, 'src/admin/priority-recovery-snapshot.js'),
        'import {buildEvidence} from \'./priority-recovery-evidence.js\';\n' +
        'export const buildSnapshot = () => buildEvidence();\n');
    }
    assert.notEqual(process.cwd(), siblingRoot);

    const templateGraph = await refreshImportGraphReport(
      templateRoot, listJavaScriptFiles(templateRoot),
    );
    const siblingGraph = await refreshImportGraphReport(
      siblingRoot, listJavaScriptFiles(siblingRoot),
    );
    assert.equal(siblingGraph.snapshotDigest, templateGraph.snapshotDigest);
    assert.deepEqual(siblingGraph.importers['src/admin/priority-recovery-evidence.js'],
      ['src/admin/priority-recovery-snapshot.js']);

    const priorityInventory = await buildPriorityRecoveryInventory(siblingRoot);
    assert.equal(priorityInventory.closure.unparsedImportEdgeCount, 0);
    assert.equal(priorityInventory.metrics.moduleCount, 2);
    assert.equal(priorityInventory.metrics.importEdgeCount, 1);
  });

test('import-graph verification is read-only and rejects forged or malformed cached reports',
  async (t) => {
    const root = cloneMetricFixture(suiteBaseline.unsealedRoot, t);
    fs.mkdirSync(path.join(root, 'src/admin'), {recursive: true});
    fs.writeFileSync(path.join(root, 'src/admin/priority-recovery-evidence.js'),
      'export const buildEvidence = () => ({ok: true});\n');
    fs.writeFileSync(path.join(root, 'src/admin/priority-recovery-snapshot.js'),
      'import {buildEvidence} from \'./priority-recovery-evidence.js\';\n' +
      'export const buildSnapshot = () => buildEvidence();\n');

    const files = listJavaScriptFiles(root);
    const graphPath = path.join(root,
      'test-output/analysis/global-owner-debt-import-graph.json');
    const sealPath = path.join(root, 'test/shards/impact-graph-seal.json');
    const gitCachePath = path.join(root, '.git/lagrange-import-graph-cache.json');
    const clearGitCache = () => fs.rmSync(gitCachePath, {force: true});

    const baseline = await refreshImportGraphReport(root, files);
    const originalSeal = fs.readFileSync(sealPath, 'utf8');
    assert.deepEqual(baseline.importers['src/admin/priority-recovery-evidence.js'],
      ['src/admin/priority-recovery-snapshot.js']);

    // Read-only verification accepts a legitimate sealed graph without writing git cache.
    clearGitCache();
    const verified = await verifyImportGraphReport(root);
    assert.equal(verified.snapshotDigest, baseline.snapshotDigest);
    assert.equal(fs.existsSync(gitCachePath), false,
      'verifyImportGraphReport must stay read-only and not write git common cache');

    // Forged graph with altered importers AND recomputed snapshotDigest:
    // verifyImportGraphReport must reject it against the committed seal without
    // poisoning .git/lagrange-import-graph-cache.json, and regeneration must
    // restore the true live graph matching the original seal.
    const forgeReport = () => {
      const {snapshotDigest: _unused, ...body} = structuredClone(baseline);
      void _unused;
      body.importers['src/admin/priority-recovery-evidence.js'] = [];
      return {...body, snapshotDigest: sha256(JSON.stringify(body))};
    };

    clearGitCache();
    fs.writeFileSync(graphPath, `${JSON.stringify(forgeReport())}\n`);
    await assert.rejects(() => verifyImportGraphReport(root),
      /import graph does not match the canonical live producer/u,
      'forged graph with recomputed snapshotDigest must fail seal verification');
    assert.equal(fs.existsSync(gitCachePath), false,
      'rejected forged graph must never poison .git/lagrange-import-graph-cache.json');

    // Deleting the forged graph and refreshing regenerates the true graph and seal.
    fs.rmSync(graphPath, {force: true});
    const rebuiltAfterDelete = await refreshImportGraphReport(root, files);
    assert.equal(rebuiltAfterDelete.snapshotDigest, baseline.snapshotDigest);
    assert.equal(fs.readFileSync(sealPath, 'utf8'), originalSeal);

    // Even without deleting graphPath first, a forged graph contradicting the
    // committed seal for identical live inputs is rejected and live-regenerated.
    clearGitCache();
    fs.writeFileSync(graphPath, `${JSON.stringify(forgeReport())}\n`);
    const rebuiltOverForge = await refreshImportGraphReport(root, files);
    assert.equal(rebuiltOverForge.snapshotDigest, baseline.snapshotDigest);
    assert.deepEqual(rebuiltOverForge.importers['src/admin/priority-recovery-evidence.js'],
      ['src/admin/priority-recovery-snapshot.js']);

    // Tampered importers (stale snapshotDigest) and malformed cached structures
    // must be rejected without crashing and cleanly regenerated from live sources.
    const corruptCases = [
      ['stale snapshotDigest on tampered importers', () => {
        const copy = structuredClone(baseline);
        copy.importers['src/admin/priority-recovery-evidence.js'] = [];
        return copy;
      }],
      ['malformed non-array importers entry', () => {
        const copy = structuredClone(baseline);
        copy.importers['src/admin/priority-recovery-evidence.js'] = 123;
        return copy;
      }],
      ['non-object degrees field', () => {
        const copy = structuredClone(baseline);
        copy.degrees = true;
        return copy;
      }],
    ];
    for (const [label, buildCorrupt] of corruptCases) {
      clearGitCache();
      fs.writeFileSync(graphPath, `${JSON.stringify(buildCorrupt())}\n`);
      await assert.rejects(() => verifyImportGraphReport(root),
        /import graph does not match the canonical live producer/u,
        `${label}: verify rejects without crashing`);
      assert.equal(fs.existsSync(gitCachePath), false,
        `${label}: rejected cache does not populate git common cache`);
      const regenerated = await refreshImportGraphReport(root, files);
      assert.equal(regenerated.snapshotDigest, baseline.snapshotDigest,
        `${label}: refresh regenerates exact live graph`);
      assert.deepEqual(regenerated.importers['src/admin/priority-recovery-evidence.js'],
        ['src/admin/priority-recovery-snapshot.js'],
        `${label}: restored real importer edge`);
    }
  });

async function runProducerAsync(root, script, args = [], extraEnv = {}) {
  const result = await runScriptAsync(root, `scripts/${script}`, args, extraEnv);
  if (![0, 1].includes(result.status)) {
    throw new Error(result.stderr || 'producer failed');
  }
  return result;
}

test('all 6 metric checkers refuse missing/stale/tampered reports in --from-report mode and enforce identical ratchets', async (t) => {
  const unsealedRoot = cloneMetricFixture(suiteBaseline.unsealedRoot, t);
  const checkers = [
    {script: 'check-complexity.js', ids: ['complexity'], mutate: 'test/subject.test.js'},
    {script: 'check-cognitive-complexity.js', ids: ['cognitive'], mutate: 'src/subject.js'},
    {script: 'check-circular-dependencies.js', ids: ['cycles'], mutate: 'src/subject.js'},
    {script: 'check-duplication.js', ids: ['duplicationSource', 'duplicationTest'], mutate: 'src/subject.js'},
    {script: 'check-file-size-thresholds.js', ids: ['fileSize'], mutate: 'src/subject.js'},
    {script: 'check-unused-exports.js', ids: ['unusedExports'], mutate: 'src/subject.js'},
  ];

  // 1. Producer-before-consumer: running --from-report before producer refuses (exit 1).
  await runWithConcurrency(checkers, CHECKER_CONCURRENCY, async ({script}) => {
    const missing = await runProducerAsync(unsealedRoot, script, [FROM_REPORT_FLAG]);
    assert.equal(missing.status, 1, `${script} --from-report must refuse when report is absent`);
    assert.match(`${missing.stdout}${missing.stderr}`, /Refusing --from-report/u);
  });

  // 2. Sealed baseline (cold-generated in before()) plus root-bound cycles pass --from-report cleanly.
  const root = cloneMetricFixture(suiteBaseline.sealedRoot, t);
  const producedCycles = await runProducerAsync(root, 'check-circular-dependencies.js');
  assert.equal(
    producedCycles.status, 0,
    `check-circular-dependencies.js producer passed: ${producedCycles.stdout}${producedCycles.stderr}`,
  );
  for (const {ids} of checkers) {
    for (const id of ids) {
      assert.ok(readCurrentMetricReport(root, id), `${id} report sealed and bound to live tree`);
    }
  }
  await runWithConcurrency(checkers, CHECKER_CONCURRENCY, async ({script}) => {
    const consumed = await runProducerAsync(root, script, [FROM_REPORT_FLAG]);
    assert.equal(consumed.status, 0, `${script} --from-report passed: ${consumed.stdout}${consumed.stderr}`);
  });

  // 3. Tampered report payload fails closed (digest mismatch) on --from-report (disjoint report files).
  await runWithConcurrency(checkers, CHECKER_CONCURRENCY, async ({script, ids}) => {
    const reportPath = path.join(root, METRIC_REPORTS[ids[0]].reportPath);
    const saved = fs.readFileSync(reportPath, 'utf8');
    const tampered = JSON.parse(saved);
    tampered.tampered = true;
    fs.writeFileSync(reportPath, JSON.stringify(tampered));
    try {
      const refused = await runProducerAsync(root, script, [FROM_REPORT_FLAG]);
      assert.equal(refused.status, 1, `${script} --from-report must refuse tampered report`);
    } finally {
      fs.writeFileSync(reportPath, saved);
    }
  });

  // 4. Stale live source invalidates --from-report across all 6 checkers.
  fs.writeFileSync(path.join(root, 'src/subject.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(root, 'test/subject.test.js'), 'export const changed = 1;\n');
  await runWithConcurrency(checkers, CHECKER_CONCURRENCY, async ({script}) => {
    const stale = await runProducerAsync(root, script, [FROM_REPORT_FLAG]);
    assert.equal(stale.status, 1, `${script} --from-report must refuse stale source digest`);
  });

  // 5 & 6 concurrently on disjoint roots: red cycle on root + knip entry roots on isolated clone.
  const knipRoot = cloneMetricFixture(suiteBaseline.sealedRoot, t);
  const runRedCycleCheck = async () => {
    fs.writeFileSync(path.join(root, 'src/cycle-a.js'), 'import \'./cycle-b.js\';\nexport const a = 1;\n');
    fs.writeFileSync(path.join(root, 'src/cycle-b.js'), 'import \'./cycle-a.js\';\nexport const b = 1;\n');
    const redProducer = await runProducerAsync(root, 'check-circular-dependencies.js');
    assert.equal(redProducer.status, 1, 'real cycle fails producer');
    assert.ok(readCurrentMetricReport(root, 'cycles'), 'red cycle still seals fresh bound report');
    const redConsumer = await runProducerAsync(
      root, 'check-circular-dependencies.js', [FROM_REPORT_FLAG],
    );
    assert.equal(redConsumer.status, 1, 'real cycle fails --from-report consumer identically');
  };
  const runKnipRootsCheck = async () => {
    fs.mkdirSync(path.join(knipRoot, 'examples/demo'), {recursive: true});
    fs.mkdirSync(path.join(knipRoot, 'docs/benchmarks/cloud'), {recursive: true});
    fs.writeFileSync(path.join(knipRoot, 'src/index.js'), 'import {value} from \'./subject.js\';\nexport const main = value;\n');
    fs.writeFileSync(path.join(knipRoot, 'src/subject.js'), 'export const value = 1;\nexport const exampleOnly = 2;\n');
    fs.writeFileSync(path.join(knipRoot, 'examples/demo/app.js'), 'import {exampleOnly} from \'../../src/subject.js\';\nconsole.log(exampleOnly);\n');
    fs.writeFileSync(path.join(knipRoot, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(knipRoot, 'scripts/baselines/unused-exports-ratchet-baseline.json'), '[]\n');
    const unusedOk = await runProducerAsync(knipRoot, 'check-unused-exports.js');
    assert.equal(unusedOk.status, 0, unusedOk.stdout + unusedOk.stderr);
    assert.equal(
      (await runProducerAsync(knipRoot, 'check-unused-exports.js', [FROM_REPORT_FLAG])).status,
      0,
    );
    // Drop the import in examples/demo/app.js -> introduces real unused export src/subject.js::exampleOnly.
    fs.writeFileSync(path.join(knipRoot, 'examples/demo/app.js'), 'console.log(0);\n');
    assert.equal(readCurrentMetricReport(knipRoot, 'unusedExports'), null,
      'mutating examples/ invalidates unusedExports report digest');
    assert.equal(
      (await runProducerAsync(knipRoot, 'check-unused-exports.js', [FROM_REPORT_FLAG])).status,
      1,
      '--from-report refuses stale unusedExports report after examples/ edit',
    );
    assert.equal((await runProducerAsync(knipRoot, 'check-unused-exports.js')).status, 1,
      'live producer detects newly unused src/subject.js::exampleOnly');
    // Restore examples/ import, re-seal, then mutate docs/benchmarks/cloud/.
    fs.writeFileSync(path.join(knipRoot, 'examples/demo/app.js'), 'import {exampleOnly} from \'../../src/subject.js\';\nconsole.log(exampleOnly);\n');
    assert.equal((await runProducerAsync(knipRoot, 'check-unused-exports.js')).status, 0);
    fs.writeFileSync(path.join(knipRoot, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs'), 'export const ok = false;\n');
    assert.equal(readCurrentMetricReport(knipRoot, 'unusedExports'), null,
      'mutating docs/benchmarks/cloud/ invalidates unusedExports report digest');
    assert.equal(
      (await runProducerAsync(knipRoot, 'check-unused-exports.js', [FROM_REPORT_FLAG])).status,
      1,
      '--from-report refuses stale unusedExports report after docs/benchmarks/cloud/ edit',
    );
  };
  await runWithConcurrency(
    [runRedCycleCheck, runKnipRootsCheck],
    CHECKER_CONCURRENCY,
    (runCheck) => runCheck(),
  );
});

function createSiblingWorktreeFixture(t, {sealed = true, templateRoot = null, ...options} = {}) {
  return createOwnedSiblingWorktreeFixture(t, {
    ...options,
    templateRoot: templateRoot ??
      (sealed ? suiteBaseline.sealedRoot : suiteBaseline.unsealedRoot),
  });
}

function sharedMirrorFile(commonGitDir, id) {
  return path.join(commonGitDir, 'lagrange-metric-reports', `${id}.json`);
}

function appendBytePreservingMtime(filePath, byte = ' ') {
  const original = fs.readFileSync(filePath);
  const stat = fs.statSync(filePath);
  fs.writeFileSync(filePath, Buffer.concat([original, Buffer.from(byte)]));
  fs.utimesSync(filePath, stat.atime, stat.mtime);
  return () => {
    fs.writeFileSync(filePath, original);
    fs.utimesSync(filePath, stat.atime, stat.mtime);
  };
}

test('sibling git worktrees hydrate and reuse sealed metric reports without recomputing', async (t) => {
  const {primaryRoot, siblingRoot, commonGitDir} = createSiblingWorktreeFixture(t);
  const portableCheckers = [
    {script: 'check-complexity.js', ids: ['complexity']},
    {script: 'check-cognitive-complexity.js', ids: ['cognitive']},
    {script: 'check-duplication.js', ids: ['duplicationSource', 'duplicationTest']},
    {script: 'check-file-size-thresholds.js', ids: ['fileSize']},
    {script: 'check-unused-exports.js', ids: ['unusedExports']},
  ];
  const primaryRuns = suiteBaseline.coldRuns;
  const mirrorInodes = new Map();

  for (const {ids} of portableCheckers) {
    for (const id of ids) {
      const mirror = sharedMirrorFile(commonGitDir, id);
      assert.equal(fs.existsSync(mirror), true, `${id} mirrored under common git dir`);
      mirrorInodes.set(id, fs.statSync(mirror).ino);
      assert.equal(fs.existsSync(path.join(siblingRoot, METRIC_REPORTS[id].reportPath)), false,
        `${id} absent in sibling worktree before hydration`);
    }
  }

  const stripJscpdBanner = (output) => output.replace(/^.*JSON report saved to .*\n/gmu, '');
  await runWithConcurrency(portableCheckers, CHECKER_CONCURRENCY, async ({script, ids}) => {
    const sibling = await runProducerAsync(siblingRoot, script);
    const primary = primaryRuns.get(script);
    assert.equal(sibling.status, primary.status, `${script} status matches across worktrees`);
    assert.equal(
      stripJscpdBanner(sibling.stdout),
      stripJscpdBanner(primary.stdout),
      `${script} verdict matches across worktrees`,
    );
    if (script === 'check-duplication.js') {
      assert.match(primary.stdout, /JSON report saved to/u,
        'cold duplication run invoked jscpd live');
      assert.doesNotMatch(sibling.stdout, /JSON report saved to/u,
        'sibling worktree reused sealed duplication report without invoking jscpd');
    }
    for (const id of ids) {
      const mirror = sharedMirrorFile(commonGitDir, id);
      const localPrimary = path.join(primaryRoot, METRIC_REPORTS[id].reportPath);
      const localSibling = path.join(siblingRoot, METRIC_REPORTS[id].reportPath);
      assert.equal(fs.existsSync(localSibling), true, `${id} hydrated into sibling worktree`);
      assert.equal(fs.readFileSync(localSibling, 'utf8'), fs.readFileSync(localPrimary, 'utf8'),
        `${id} hydrated report is byte-identical`);
      assert.equal(fs.statSync(mirror).ino, mirrorInodes.get(id),
        `${id} shared mirror inode stays untouched (no live recompute)`);
    }
  });

  // Escape hatch LAGRANGE_METRIC_NO_REUSE=1 forces live recomputation.
  const forced = await runProducerAsync(siblingRoot, 'check-complexity.js', [], {
    LAGRANGE_METRIC_NO_REUSE: '1',
  });
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.notEqual(
    fs.statSync(sharedMirrorFile(commonGitDir, 'complexity')).ino,
    mirrorInodes.get('complexity'),
    'LAGRANGE_METRIC_NO_REUSE=1 bypasses reuse and rewrites sealed report',
  );

  // Escape hatch LAGRANGE_METRIC_NO_SHARED_CACHE=1 disables shared mirror lookup.
  const siblingComplexityPath = path.join(siblingRoot, METRIC_REPORTS.complexity.reportPath);
  fs.rmSync(siblingComplexityPath, {force: true});
  const savedNoShared = process.env.LAGRANGE_METRIC_NO_SHARED_CACHE;
  try {
    process.env.LAGRANGE_METRIC_NO_SHARED_CACHE = '1';
    assert.equal(readCurrentMetricReport(siblingRoot, 'complexity'), null,
      'LAGRANGE_METRIC_NO_SHARED_CACHE=1 refuses shared mirror lookup');
    assert.equal(fs.existsSync(siblingComplexityPath), false,
      'disabled shared cache does not hydrate local report');
  } finally {
    if (savedNoShared === undefined) delete process.env.LAGRANGE_METRIC_NO_SHARED_CACHE;
    else process.env.LAGRANGE_METRIC_NO_SHARED_CACHE = savedNoShared;
  }

  // Root-bound cycle resolver facts fail closed across different worktrees and rehydrate in-root.
  const primaryCycles = await runProducerAsync(primaryRoot, 'check-circular-dependencies.js');
  assert.equal(primaryCycles.status, 0, primaryCycles.stdout + primaryCycles.stderr);
  assert.equal(readCurrentMetricReport(siblingRoot, 'cycles'), null,
    'cycles resolver custody refuses cross-worktree reuse fail-closed');
  const primaryCyclesPath = path.join(primaryRoot, METRIC_REPORTS.cycles.reportPath);
  fs.rmSync(primaryCyclesPath, {force: true});
  assert.ok(readCurrentMetricReport(primaryRoot, 'cycles'),
    'same-root cycles report rehydrates from verified shared mirror');
});

async function assertMutationRefusesSharedMirror(
  {siblingRoot, commonGitDir}, {label, apply, extraEnv = {}},
) {
  const mirrorPath = sharedMirrorFile(commonGitDir, 'complexity');
  const siblingLocalPath = path.join(siblingRoot, METRIC_REPORTS.complexity.reportPath);
  const mirrorInoBefore = fs.statSync(mirrorPath).ino;
  fs.rmSync(siblingLocalPath, {force: true});
  const restore = apply();
  try {
    assert.equal(readCurrentMetricReport(siblingRoot, 'complexity'), null,
      `${label}: refuses shared mirror`);
    assert.equal(fs.existsSync(siblingLocalPath), false,
      `${label}: never hydrates refused mirror`);
    const recomputed = await runProducerAsync(siblingRoot, 'check-complexity.js', [], extraEnv);
    assert.equal(recomputed.status, 0, `${label}: ${recomputed.stdout}${recomputed.stderr}`);
    assert.equal(fs.existsSync(siblingLocalPath), true,
      `${label}: writes fresh local report`);
    assert.notEqual(fs.statSync(mirrorPath).ino, mirrorInoBefore,
      `${label}: forced live recomputation updated mirror`);
  } finally {
    restore();
  }
}

test('1-byte mutation in source, scripts, root config, or NODE_OPTIONS refuses shared mirror', async (t) => {
  const fsCases = [
    {label: '1-byte mutation in measured test file', relPath: 'test/subject.test.js', byte: ' '},
    {label: '1-byte mutation in scripts/', relPath: 'scripts/check-complexity.js', byte: ' '},
    {label: '1-byte mutation in root package.json', relPath: 'package.json', byte: '\n'},
  ];

  // Run the 3 independent filesystem-mutation clones under bounded concurrency without mutating process.env.
  await runWithConcurrency(fsCases, CHECKER_CONCURRENCY, async (item) => {
    const fixture = createSiblingWorktreeFixture(t);
    await assertMutationRefusesSharedMirror(fixture, {
      label: item.label,
      apply: () => appendBytePreservingMtime(
        path.join(fixture.siblingRoot, item.relPath), item.byte,
      ),
    });
  });

  // Keep the process.env.NODE_OPTIONS mutation strictly isolated and serialized.
  const envFixture = createSiblingWorktreeFixture(t);
  const saved = process.env.NODE_OPTIONS;
  const nextNodeOptions = `${saved || ''} --no-warnings`.trim();
  await assertMutationRefusesSharedMirror(envFixture, {
    label: 'NODE_OPTIONS runtime change',
    apply: () => {
      process.env.NODE_OPTIONS = nextNodeOptions;
      return () => {
        if (saved === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = saved;
      };
    },
    extraEnv: {NODE_OPTIONS: nextNodeOptions},
  });
});

test('corrupt local report is never silently rescued by a valid shared mirror', async (t) => {
  const {siblingRoot, commonGitDir} = createSiblingWorktreeFixture(t);
  const mirrorPath = sharedMirrorFile(commonGitDir, 'complexity');
  const validReport = JSON.parse(fs.readFileSync(mirrorPath, 'utf8'));
  const siblingLocalPath = path.join(siblingRoot, METRIC_REPORTS.complexity.reportPath);
  assert.ok(readCurrentMetricReport(siblingRoot, 'complexity'),
    'valid mirror hydrates clean sibling worktree');

  const corruptPayloads = [
    JSON.stringify({...validReport, count: 999}),
    JSON.stringify({...validReport, provenance: {...validReport.provenance, schema: 'forged'}}),
    '{',
  ];
  for (const corrupt of corruptPayloads) {
    fs.writeFileSync(siblingLocalPath, corrupt);
    assert.equal(readCurrentMetricReport(siblingRoot, 'complexity'), null,
      'corrupt local report fails closed without consulting valid mirror');
    assert.equal(fs.readFileSync(siblingLocalPath, 'utf8'), corrupt,
      'corrupt local bytes remain untouched');
    const fromReport = await runProducerAsync(
      siblingRoot, 'check-complexity.js', [FROM_REPORT_FLAG],
    );
    assert.equal(fromReport.status, 1, '--from-report refuses corrupt local report');
  }
});

test('tampered shared mirror is rejected fail-closed and never written to local worktree', async (t) => {
  const {siblingRoot, commonGitDir} = createSiblingWorktreeFixture(t);
  const mirrorPath = sharedMirrorFile(commonGitDir, 'complexity');
  const validReport = JSON.parse(fs.readFileSync(mirrorPath, 'utf8'));
  const siblingLocalPath = path.join(siblingRoot, METRIC_REPORTS.complexity.reportPath);

  const tamperedMirrors = [
    JSON.stringify({...validReport, count: 777}),
    JSON.stringify({...validReport, provenance: {...validReport.provenance, id: 'cognitive'}}),
    '{not-json',
  ];
  for (const tampered of tamperedMirrors) {
    fs.rmSync(siblingLocalPath, {force: true});
    fs.writeFileSync(mirrorPath, tampered);
    assert.equal(readCurrentMetricReport(siblingRoot, 'complexity'), null,
      'tampered shared mirror is rejected fail-closed');
    assert.equal(fs.existsSync(siblingLocalPath), false,
      'tampered shared mirror is never hydrated to local worktree');
  }

  const liveRun = await runProducerAsync(siblingRoot, 'check-complexity.js');
  assert.equal(liveRun.status, 0, liveRun.stdout + liveRun.stderr);
  const restored = readCurrentMetricReport(siblingRoot, 'complexity');
  assert.ok(restored, 'live execution replaces tampered mirror with verified seal');
  assert.equal(restored.count, validReport.count, 'live recomputation matches true count');
});

function writeDrainProbeScripts({
  sealedRoot, unsealedRoot, probeDir, siblingExitCode, siblingStderr,
}) {
  const startedFile = path.join(probeDir, 'sibling-started');
  const finishedFile = path.join(probeDir, 'sibling-finished.json');
  const queuedAfterFile = path.join(probeDir, 'queued-after-failure.log');
  const scriptsDir = path.join(sealedRoot, 'scripts');

  fs.writeFileSync(path.join(scriptsDir, 'probe-fail-fast.js'), [
    'import fs from \'node:fs\';',
    `const startedFile = ${JSON.stringify(startedFile)};`,
    'const deadline = Date.now() + 5000;',
    'while (!fs.existsSync(startedFile) && Date.now() < deadline) {',
    '  await new Promise((resolve) => setTimeout(resolve, 10));',
    '}',
    'if (!fs.existsSync(startedFile)) {',
    '  console.error(\'SIBLING_NEVER_STARTED\');',
    '  process.exit(2);',
    '}',
    'console.error(\'FIRST_INJECTED_FAILURE\');',
    'process.exit(1);',
  ].join('\n'));

  fs.writeFileSync(path.join(scriptsDir, 'probe-delayed-sibling.js'), [
    'import fs from \'node:fs\';',
    `const startedFile = ${JSON.stringify(startedFile)};`,
    `const finishedFile = ${JSON.stringify(finishedFile)};`,
    `const sealedRoot = ${JSON.stringify(sealedRoot)};`,
    `const unsealedRoot = ${JSON.stringify(unsealedRoot)};`,
    'fs.writeFileSync(startedFile, String(process.pid));',
    'await new Promise((resolve) => setTimeout(resolve, 180));',
    'fs.writeFileSync(finishedFile, JSON.stringify({',
    '  sealedExistedWhileRunning: fs.existsSync(sealedRoot),',
    '  unsealedExistedWhileRunning: fs.existsSync(unsealedRoot),',
    '  pid: process.pid,',
    '}));',
    ...(siblingStderr ? [`console.error(${JSON.stringify(siblingStderr)});`] : []),
    `process.exit(${siblingExitCode});`,
  ].join('\n'));

  for (const name of ['probe-never-3.js', 'probe-never-4.js', 'probe-never-5.js']) {
    fs.writeFileSync(path.join(scriptsDir, name), [
      'import fs from \'node:fs\';',
      `fs.appendFileSync(${JSON.stringify(queuedAfterFile)}, ${JSON.stringify(`${name}\n`)});`,
      'process.exit(0);',
    ].join('\n'));
  }

  return {
    producers: [
      'probe-fail-fast.js',
      'probe-delayed-sibling.js',
      'probe-never-3.js',
      'probe-never-4.js',
      'probe-never-5.js',
    ],
    finishedFile,
    queuedAfterFile,
  };
}

test('createSealedMetricBaseline bounds parallelism to BASELINE_CONCURRENCY and validates concurrency',
  async (t) => {
    assert.equal(BASELINE_CONCURRENCY, 2);
    for (const invalid of [0, -1, 1.5, Number.NaN, '2']) {
      await assert.rejects(
        () => runWithConcurrency(['a'], invalid, async (item) => item),
        RangeError,
        `invalid concurrency ${String(invalid)} must reject with RangeError`,
      );
    }
    assert.deepEqual(await runWithConcurrency([], BASELINE_CONCURRENCY, async () => 1), []);

    const producers = ['p1.js', 'p2.js', 'p3.js', 'p4.js', 'p5.js'];
    let inFlight = 0;
    let peakInFlight = 0;
    let capturedRoots = null;
    const baseline = await createSealedMetricBaseline({
      producers,
      onRootsCreated({unsealedRoot, sealedRoot}) {
        capturedRoots = {unsealedRoot, sealedRoot};
        for (const script of producers) {
          fs.writeFileSync(
            path.join(sealedRoot, 'scripts', script),
            'await new Promise((resolve) => setTimeout(resolve, 40));\n',
          );
        }
      },
      async runProducer(root, scriptPath) {
        inFlight += 1;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        try {
          return await runScriptAsync(root, scriptPath);
        } finally {
          inFlight -= 1;
        }
      },
    });
    t.after(() => baseline.cleanup());

    assert.equal(peakInFlight, BASELINE_CONCURRENCY,
      'peak concurrent baseline producers must equal bounded BASELINE_CONCURRENCY (2)');
    assert.equal(baseline.coldRuns.size, producers.length);
    baseline.cleanup();
    assert.equal(fs.existsSync(capturedRoots.unsealedRoot), false);
    assert.equal(fs.existsSync(capturedRoots.sealedRoot), false);
  });

test('createSealedMetricBaseline stops queuing after failure, drains delayed sibling child before cleanup, and preserves first failure',
  async (t) => {
    const scenarios = [
      {label: 'delayed sibling fails later', siblingExitCode: 1,
        siblingStderr: 'SECOND_LATER_FAILURE'},
      {label: 'delayed sibling exits cleanly', siblingExitCode: 0, siblingStderr: null},
    ];
    for (const scenario of scenarios) {
      const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metric-drain-probe-'));
      t.after(() => fs.rmSync(probeDir, {recursive: true, force: true}));
      let capturedRoots = null;
      let files = null;
      const producers = [
        'probe-fail-fast.js',
        'probe-delayed-sibling.js',
        'probe-never-3.js',
        'probe-never-4.js',
        'probe-never-5.js',
      ];
      await assert.rejects(
        () => createSealedMetricBaseline({
          producers,
          onRootsCreated({unsealedRoot, sealedRoot}) {
            capturedRoots = {unsealedRoot, sealedRoot};
            files = writeDrainProbeScripts({
              sealedRoot,
              unsealedRoot,
              probeDir,
              siblingExitCode: scenario.siblingExitCode,
              siblingStderr: scenario.siblingStderr,
            });
          },
        }),
        (error) => {
          assert.match(error.message, /FIRST_INJECTED_FAILURE/u,
            `${scenario.label}: must preserve the first injected failure`);
          assert.doesNotMatch(error.message, /SECOND_LATER_FAILURE/u,
            `${scenario.label}: later sibling error must not overwrite first failure`);
          return true;
        },
      );
      assert.equal(fs.existsSync(files.finishedFile), true,
        `${scenario.label}: delayed sibling child must finish before rejection and cleanup`);
      const finished = JSON.parse(fs.readFileSync(files.finishedFile, 'utf8'));
      assert.equal(finished.sealedExistedWhileRunning, true,
        `${scenario.label}: sealedRoot must remain present until delayed sibling finishes`);
      assert.equal(finished.unsealedExistedWhileRunning, true,
        `${scenario.label}: unsealedRoot must remain present until delayed sibling finishes`);
      assert.equal(fs.existsSync(files.queuedAfterFile), false,
        `${scenario.label}: producers 3-5 must never start after first failure`);
      assert.equal(fs.existsSync(capturedRoots.unsealedRoot), false,
        `${scenario.label}: unsealedRoot must be removed after drain`);
      assert.equal(fs.existsSync(capturedRoots.sealedRoot), false,
        `${scenario.label}: sealedRoot must be removed after drain`);
    }
  });

test('createMetricFixture and createSealedMetricBaseline remove temporary roots on partial initialization failure',
  async () => {
    let fixtureRoot = null;
    assert.throws(
      () => createMetricFixture({
        onRootCreated(root) {
          fixtureRoot = root;
          assert.equal(fs.existsSync(root), true);
        },
        beforeGitInit() {
          throw new Error('PARTIAL_FIXTURE_INIT_FAILURE');
        },
      }),
      /PARTIAL_FIXTURE_INIT_FAILURE/u,
    );
    assert.ok(fixtureRoot);
    assert.equal(fs.existsSync(fixtureRoot), false,
      'createMetricFixture removes root on partial initialization error');

    let baselineRoots = null;
    let producerInvocations = 0;
    await assert.rejects(
      () => createSealedMetricBaseline({
        onRootsCreated({unsealedRoot, sealedRoot}) {
          baselineRoots = {unsealedRoot, sealedRoot};
          assert.equal(fs.existsSync(unsealedRoot), true);
          assert.equal(fs.existsSync(sealedRoot), true);
          throw new Error('PARTIAL_BASELINE_INIT_FAILURE');
        },
        async runProducer() {
          producerInvocations += 1;
          return {status: 0, stdout: '', stderr: ''};
        },
      }),
      /PARTIAL_BASELINE_INIT_FAILURE/u,
    );
    assert.equal(producerInvocations, 0,
      'no producers may start when partial initialization fails');
    assert.equal(fs.existsSync(baselineRoots.unsealedRoot), false,
      'unsealedRoot removed on partial baseline initialization failure');
    assert.equal(fs.existsSync(baselineRoots.sealedRoot), false,
      'sealedRoot removed on partial baseline initialization failure');

    let postProducerRoots = null;
    await assert.rejects(
      () => createSealedMetricBaseline({
        producers: ['corrupt-git.js'],
        onRootsCreated({unsealedRoot, sealedRoot}) {
          postProducerRoots = {unsealedRoot, sealedRoot};
        },
        async runProducer(root) {
          fs.rmSync(path.join(root, '.git'), {recursive: true, force: true});
          return {status: 0, stdout: '', stderr: ''};
        },
      }),
      /metric fixture git rev-parse HEAD failed/u,
    );
    assert.equal(fs.existsSync(postProducerRoots.unsealedRoot), false,
      'unsealedRoot removed on post-producer snapshot failure');
    assert.equal(fs.existsSync(postProducerRoots.sealedRoot), false,
      'sealedRoot removed on post-producer snapshot failure');
  });

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return {promise, resolve};
}

test('runWithConcurrency bounds mutation/multi-check workloads, drains started sibling on failure, and preserves first error',
  async () => {
    // 1. Bounded concurrency across 3 mutation-style items never exceeds CHECKER_CONCURRENCY (2).
    const gate = createDeferred();
    let inFlight = 0;
    let peakInFlight = 0;
    const started = [];
    const resultsPromise = runWithConcurrency(['case-1', 'case-2', 'case-3'], CHECKER_CONCURRENCY,
      async (item, index) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        started.push(item);
        if (started.length === CHECKER_CONCURRENCY) gate.resolve();
        try {
          if (index < CHECKER_CONCURRENCY) await gate.promise;
          await new Promise((resolve) => setTimeout(resolve, 25));
          return `${item}:ok`;
        } finally {
          inFlight -= 1;
        }
      });
    const results = await resultsPromise;
    assert.equal(peakInFlight, CHECKER_CONCURRENCY,
      'peak concurrency on 3-item mutation pool must stay bounded to CHECKER_CONCURRENCY');
    assert.deepEqual(results, ['case-1:ok', 'case-2:ok', 'case-3:ok']);

    // 2. Failure drains the already-started sibling before rejection, skips item 3, and preserves first error.
    for (const siblingThrowsLater of [false, true]) {
      const siblingStarted = createDeferred();
      const firstError = new Error('MUTATION_FIRST_ERROR');
      let active = 0;
      let peak = 0;
      let siblingDrained = false;
      let thirdItemStarted = false;
      await assert.rejects(
        () => runWithConcurrency(['mut-1', 'mut-2', 'mut-3'], CHECKER_CONCURRENCY,
          async (item) => {
            active += 1;
            peak = Math.max(peak, active);
            try {
              if (item === 'mut-1') {
                await siblingStarted.promise;
                throw firstError;
              }
              if (item === 'mut-2') {
                siblingStarted.resolve();
                await new Promise((resolve) => setTimeout(resolve, 40));
                siblingDrained = true;
                if (siblingThrowsLater) throw new Error('MUTATION_LATER_SIBLING_ERROR');
                return 'mut-2:done';
              }
              thirdItemStarted = true;
              return 'mut-3:should-not-run';
            } finally {
              active -= 1;
            }
          }),
        (error) => error === firstError,
      );
      assert.equal(peak, CHECKER_CONCURRENCY,
        'peak concurrency stays bounded to CHECKER_CONCURRENCY during failure');
      assert.equal(active, 0, 'all started workers must drain before rejection settles');
      assert.equal(siblingDrained, true,
        'started sibling must complete before runWithConcurrency rejects');
      assert.equal(thirdItemStarted, false,
        'queued 3rd item must never start after first failure');
    }

    // 3. 2-check pair (red cycle + knip roots pattern) drains sibling cleanly before rejecting.
    const pairSiblingStarted = createDeferred();
    const pairError = new Error('RED_CYCLE_CHECK_FAILED');
    let pairSiblingDrained = false;
    await assert.rejects(
      () => runWithConcurrency(
        [
          async () => {
            await pairSiblingStarted.promise;
            throw pairError;
          },
          async () => {
            pairSiblingStarted.resolve();
            await new Promise((resolve) => setTimeout(resolve, 30));
            pairSiblingDrained = true;
          },
        ],
        CHECKER_CONCURRENCY,
        (runCheck) => runCheck(),
      ),
      (error) => error === pairError,
    );
    assert.equal(pairSiblingDrained, true,
      '2-check bounded pool must drain the sibling check before rejecting');
  });

test('createSiblingWorktreeFixture cleans up all owned paths on partial setup failure and preserves original error',
  () => {
    const teardownHooks = [];
    const fakeT = {after(fn) {
      teardownHooks.push(fn);
    }};

    // 1. Failure during mkdtempSync after primaryRoot creation cleans up primaryRoot.
    let createdPrimary = null;
    const mkdtempError = new Error('MKDTEMP_SIBLING_FAILED');
    assert.throws(
      () => createSiblingWorktreeFixture(fakeT, {
        onPrimaryCreated(root) {
          createdPrimary = root;
          assert.equal(fs.existsSync(root), true);
        },
        mkdtempSync() {
          throw mkdtempError;
        },
      }),
      (error) => error === mkdtempError,
    );
    assert.ok(createdPrimary);
    assert.equal(fs.existsSync(createdPrimary), false,
      'primaryRoot must be removed when sibling mkdtempSync fails');

    // 2. Failure during git worktree add cleans up BOTH primaryRoot and siblingParent.
    let gitFailPaths = null;
    assert.throws(
      () => createSiblingWorktreeFixture(fakeT, {
        onSiblingParentCreated(paths) {
          gitFailPaths = paths;
          assert.equal(fs.existsSync(paths.primaryRoot), true);
          assert.equal(fs.existsSync(paths.siblingParent), true);
        },
        spawnGitFn() {
          return {status: 128, stdout: '', stderr: 'INJECTED_GIT_WORKTREE_ADD_FAILURE'};
        },
      }),
      /INJECTED_GIT_WORKTREE_ADD_FAILURE/u,
    );
    assert.ok(gitFailPaths);
    assert.equal(fs.existsSync(gitFailPaths.primaryRoot), false,
      'primaryRoot must be removed when git worktree add fails');
    assert.equal(fs.existsSync(gitFailPaths.siblingParent), false,
      'siblingParent must be removed when git worktree add fails');

    // 3. Failure during symlinkSync cleans up BOTH primaryRoot and siblingParent.
    let symlinkFailPaths = null;
    const symlinkError = Object.assign(new Error('INJECTED_SYMLINK_FAILURE'), {code: 'EACCES'});
    assert.throws(
      () => createSiblingWorktreeFixture(fakeT, {
        onSiblingParentCreated(paths) {
          symlinkFailPaths = paths;
        },
        beforeSymlink({siblingModules}) {
          fs.rmSync(siblingModules, {force: true});
        },
        symlinkSync() {
          throw symlinkError;
        },
      }),
      (error) => error === symlinkError && error.code === 'EACCES',
    );
    assert.ok(symlinkFailPaths);
    assert.equal(fs.existsSync(symlinkFailPaths.primaryRoot), false,
      'primaryRoot must be removed when symlinkSync fails');
    assert.equal(fs.existsSync(symlinkFailPaths.siblingParent), false,
      'siblingParent must be removed when symlinkSync fails');
    assert.equal(teardownHooks.length, 0,
      'failed setup must not register stale teardown callbacks');
  });

test('failing cleanup on one owned path still cleans remaining paths and preserves original error',
  async (t) => {
    // 1. Partial setup failure + failing siblingParent cleanup preserves setup error and removes primaryRoot.
    let setupFailPaths = null;
    const setupError = Object.assign(new Error('ORIGINAL_SYMLINK_SETUP_ERROR'), {code: 'EPERM'});
    const siblingRmError = new Error('SIBLING_PARENT_RM_FAILED');
    const setupAttempted = [];
    let thrownSetupError = null;
    try {
      createSiblingWorktreeFixture(null, {
        onSiblingParentCreated(paths) {
          setupFailPaths = paths;
          t.after(() => fs.rmSync(paths.siblingParent, {recursive: true, force: true}));
          t.after(() => fs.rmSync(paths.primaryRoot, {recursive: true, force: true}));
        },
        beforeSymlink({siblingModules}) {
          fs.rmSync(siblingModules, {force: true});
        },
        symlinkSync() {
          throw setupError;
        },
        rmSync(target, opts) {
          setupAttempted.push(target);
          if (setupFailPaths && target === setupFailPaths.siblingParent) {
            throw siblingRmError;
          }
          fs.rmSync(target, opts);
        },
      });
    } catch (error) {
      thrownSetupError = error;
    }
    assert.equal(thrownSetupError, setupError,
      'cleanup error must never overwrite the original setup failure');
    assert.equal(thrownSetupError.code, 'EPERM');
    assert.deepEqual(setupAttempted, [setupFailPaths.siblingParent, setupFailPaths.primaryRoot],
      'both owned paths must be attempted during partial-setup cleanup');
    assert.equal(fs.existsSync(setupFailPaths.primaryRoot), false,
      'primaryRoot must still be removed when siblingParent cleanup throws');
    assert.equal(Array.isArray(thrownSetupError.cleanupErrors), true);
    assert.equal(thrownSetupError.cleanupErrors.length, 1);
    assert.equal(thrownSetupError.cleanupErrors[0].path, setupFailPaths.siblingParent);
    assert.equal(thrownSetupError.cleanupErrors[0].error, siblingRmError);

    // 2. Normal teardown + failing siblingParent cleanup still removes primaryRoot and surfaces cleanup error.
    let teardownPaths = null;
    const teardownHooks = [];
    const fakeT = {after(fn) {
      teardownHooks.push(fn);
    }};
    const teardownRmError = new Error('TEARDOWN_SIBLING_RM_FAILED');
    const teardownAttempted = [];
    createSiblingWorktreeFixture(fakeT, {
      onSiblingParentCreated(paths) {
        teardownPaths = paths;
        t.after(() => fs.rmSync(paths.siblingParent, {recursive: true, force: true}));
        t.after(() => fs.rmSync(paths.primaryRoot, {recursive: true, force: true}));
      },
      rmSync(target, opts) {
        teardownAttempted.push(target);
        if (teardownPaths && target === teardownPaths.siblingParent) {
          throw teardownRmError;
        }
        fs.rmSync(target, opts);
      },
    });
    assert.equal(teardownHooks.length, 1);
    assert.throws(() => teardownHooks[0](), (error) => error === teardownRmError);
    assert.deepEqual(teardownAttempted, [teardownPaths.siblingParent, teardownPaths.primaryRoot],
      'normal teardown must attempt every owned path even after an earlier rmSync throws');
    assert.equal(fs.existsSync(teardownPaths.primaryRoot), false,
      'primaryRoot must still be removed during teardown when siblingParent cleanup throws');

    // 3. Multiple cleanup failures without an original error throw AggregateError after attempting every path.
    const multiAttempted = [];
    const errA = new Error('RM_A_FAILED');
    const errB = new Error('RM_B_FAILED');
    assert.throws(
      () => cleanupOwnedPaths(['/owned/first', '/owned/second'], {
        rmSync(target) {
          multiAttempted.push(target);
          throw target === '/owned/second' ? errB : errA;
        },
      }),
      (error) => {
        assert.equal(error instanceof AggregateError, true);
        assert.deepEqual(error.errors, [errB, errA]);
        assert.deepEqual(error.cleanupErrors.map((entry) => entry.path),
          ['/owned/second', '/owned/first']);
        return true;
      },
    );
    assert.deepEqual(multiAttempted, ['/owned/second', '/owned/first']);

    // 4. createSealedMetricBaseline shares the same cleanupOwnedPaths guarantee on partial init failure.
    let baselinePaths = null;
    const baselineSetupError = new Error('BASELINE_INIT_CAUSE');
    const sealedRmError = new Error('SEALED_ROOT_RM_FAILED');
    const baselineAttempted = [];
    let caughtBaselineError = null;
    try {
      await createSealedMetricBaseline({
        onRootsCreated(roots) {
          baselinePaths = roots;
          t.after(() => fs.rmSync(roots.sealedRoot, {recursive: true, force: true}));
          t.after(() => fs.rmSync(roots.unsealedRoot, {recursive: true, force: true}));
          throw baselineSetupError;
        },
        rmSync(target, opts) {
          baselineAttempted.push(target);
          if (baselinePaths && target === baselinePaths.sealedRoot) {
            throw sealedRmError;
          }
          fs.rmSync(target, opts);
        },
      });
    } catch (error) {
      caughtBaselineError = error;
    }
    assert.equal(caughtBaselineError, baselineSetupError,
      'baseline partial init must preserve original error even when sealedRoot cleanup throws');
    assert.deepEqual(baselineAttempted, [baselinePaths.sealedRoot, baselinePaths.unsealedRoot]);
    assert.equal(fs.existsSync(baselinePaths.unsealedRoot), false,
      'unsealedRoot must still be removed when sealedRoot cleanup throws');
    assert.equal(caughtBaselineError.cleanupErrors.length, 1);
    assert.equal(caughtBaselineError.cleanupErrors[0].path, baselinePaths.sealedRoot);
    assert.equal(caughtBaselineError.cleanupErrors[0].error, sealedRmError);
  });
