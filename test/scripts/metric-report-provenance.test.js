import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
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
import {addComplexTest, createMetricFixture, PRODUCERS, runMetricProducer} from
  './metric-report-fixture.js';

function reportFiles(root) {
  return Object.fromEntries(OWNER_DEBT_METRIC_IDS.map((id) => {
    const filename = path.join(root, METRIC_REPORTS[id].reportPath);
    return [id, {bytes: fs.readFileSync(filename, 'utf8'), ino: fs.statSync(filename).ino}];
  }));
}

test('fresh graph cannot authorize metrics from previous source bytes', async (t) => {
  const root = createMetricFixture();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  for (const producer of PRODUCERS) runMetricProducer(root, producer);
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
  fs.writeFileSync(path.join(root, 'src/cycle-a.js'), 'import \'./cycle-b.js\';\n');
  fs.writeFileSync(path.join(root, 'src/cycle-b.js'), 'import \'./cycle-a.js\';\n');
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
  const root = createMetricFixture();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  runMetricProducer(root, 'check-complexity.js');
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
  async () => {
    const templateRoot = createMetricFixture();
    const siblingRoot = fs.mkdtempSync(
      path.join(path.dirname(process.cwd()), '.tmp-metric-prov-'),
    );
    try {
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
    } finally {
      fs.rmSync(templateRoot, {recursive: true, force: true});
      fs.rmSync(siblingRoot, {recursive: true, force: true});
    }
  });

test('import-graph verification is read-only and rejects forged or malformed cached reports',
  async (t) => {
    const root = createMetricFixture();
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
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

test('all 6 metric checkers refuse missing/stale/tampered reports in --from-report mode and enforce identical ratchets', (t) => {
  const root = createMetricFixture();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const checkers = [
    {script: 'check-complexity.js', ids: ['complexity'], mutate: 'test/subject.test.js'},
    {script: 'check-cognitive-complexity.js', ids: ['cognitive'], mutate: 'src/subject.js'},
    {script: 'check-circular-dependencies.js', ids: ['cycles'], mutate: 'src/subject.js'},
    {script: 'check-duplication.js', ids: ['duplicationSource', 'duplicationTest'], mutate: 'src/subject.js'},
    {script: 'check-file-size-thresholds.js', ids: ['fileSize'], mutate: 'src/subject.js'},
    {script: 'check-unused-exports.js', ids: ['unusedExports'], mutate: 'src/subject.js'},
  ];

  // 1. Producer-before-consumer: running --from-report before producer refuses (exit 1).
  for (const {script} of checkers) {
    const missing = runMetricProducer(root, script, [FROM_REPORT_FLAG]);
    assert.equal(missing.status, 1, `${script} --from-report must refuse when report is absent`);
    assert.match(`${missing.stdout}${missing.stderr}`, /Refusing --from-report/u);
  }

  // 2. Run every producer to seal valid bound reports, then verify --from-report passes cleanly.
  for (const {script, ids} of checkers) {
    const produced = runMetricProducer(root, script);
    assert.equal(produced.status, 0, `${script} producer passed: ${produced.stdout}${produced.stderr}`);
    for (const id of ids) {
      assert.ok(readCurrentMetricReport(root, id), `${id} report sealed and bound to live tree`);
    }
    const consumed = runMetricProducer(root, script, [FROM_REPORT_FLAG]);
    assert.equal(consumed.status, 0, `${script} --from-report passed: ${consumed.stdout}${consumed.stderr}`);
  }

  // 3. Tampered report payload fails closed (digest mismatch) on --from-report.
  for (const {script, ids} of checkers) {
    const reportPath = path.join(root, METRIC_REPORTS[ids[0]].reportPath);
    const saved = fs.readFileSync(reportPath, 'utf8');
    const tampered = JSON.parse(saved);
    tampered.tampered = true;
    fs.writeFileSync(reportPath, JSON.stringify(tampered));
    const refused = runMetricProducer(root, script, [FROM_REPORT_FLAG]);
    assert.equal(refused.status, 1, `${script} --from-report must refuse tampered report`);
    fs.writeFileSync(reportPath, saved);
  }

  // 4. Stale live source invalidates --from-report across all 6 checkers.
  fs.writeFileSync(path.join(root, 'src/subject.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(root, 'test/subject.test.js'), 'export const changed = 1;\n');
  for (const {script} of checkers) {
    const stale = runMetricProducer(root, script, [FROM_REPORT_FLAG]);
    assert.equal(stale.status, 1, `${script} --from-report must refuse stale source digest`);
  }

  // 5. No weakened ratchet: a real red cycle fails in BOTH producer and --from-report consumer.
  fs.writeFileSync(path.join(root, 'src/cycle-a.js'), 'import \'./cycle-b.js\';\nexport const a = 1;\n');
  fs.writeFileSync(path.join(root, 'src/cycle-b.js'), 'import \'./cycle-a.js\';\nexport const b = 1;\n');
  const redProducer = runMetricProducer(root, 'check-circular-dependencies.js');
  assert.equal(redProducer.status, 1, 'real cycle fails producer');
  assert.ok(readCurrentMetricReport(root, 'cycles'), 'red cycle still seals fresh bound report');
  const redConsumer = runMetricProducer(root, 'check-circular-dependencies.js', [FROM_REPORT_FLAG]);
  assert.equal(redConsumer.status, 1, 'real cycle fails --from-report consumer identically');

  // 6. Knip entry/project roots outside src/scripts/test (examples/ and docs/benchmarks/cloud/)
  // invalidate unusedExports report custody so --from-report cannot false-green on stale imports.
  fs.mkdirSync(path.join(root, 'examples/demo'), {recursive: true});
  fs.mkdirSync(path.join(root, 'docs/benchmarks/cloud'), {recursive: true});
  fs.writeFileSync(path.join(root, 'src/index.js'), 'import {value} from \'./subject.js\';\nexport const main = value;\n');
  fs.writeFileSync(path.join(root, 'src/subject.js'), 'export const value = 1;\nexport const exampleOnly = 2;\n');
  fs.writeFileSync(path.join(root, 'examples/demo/app.js'), 'import {exampleOnly} from \'../../src/subject.js\';\nconsole.log(exampleOnly);\n');
  fs.writeFileSync(path.join(root, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs'), 'export const ok = true;\n');
  fs.writeFileSync(path.join(root, 'scripts/baselines/unused-exports-ratchet-baseline.json'), '[]\n');
  const unusedOk = runMetricProducer(root, 'check-unused-exports.js');
  assert.equal(unusedOk.status, 0, unusedOk.stdout + unusedOk.stderr);
  assert.equal(runMetricProducer(root, 'check-unused-exports.js', [FROM_REPORT_FLAG]).status, 0);
  // Drop the import in examples/demo/app.js -> introduces real unused export src/subject.js::exampleOnly.
  fs.writeFileSync(path.join(root, 'examples/demo/app.js'), 'console.log(0);\n');
  assert.equal(readCurrentMetricReport(root, 'unusedExports'), null,
    'mutating examples/ invalidates unusedExports report digest');
  assert.equal(runMetricProducer(root, 'check-unused-exports.js', [FROM_REPORT_FLAG]).status, 1,
    '--from-report refuses stale unusedExports report after examples/ edit');
  assert.equal(runMetricProducer(root, 'check-unused-exports.js').status, 1,
    'live producer detects newly unused src/subject.js::exampleOnly');
  // Restore examples/ import, re-seal, then mutate docs/benchmarks/cloud/.
  fs.writeFileSync(path.join(root, 'examples/demo/app.js'), 'import {exampleOnly} from \'../../src/subject.js\';\nconsole.log(exampleOnly);\n');
  assert.equal(runMetricProducer(root, 'check-unused-exports.js').status, 0);
  fs.writeFileSync(path.join(root, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs'), 'export const ok = false;\n');
  assert.equal(readCurrentMetricReport(root, 'unusedExports'), null,
    'mutating docs/benchmarks/cloud/ invalidates unusedExports report digest');
  assert.equal(runMetricProducer(root, 'check-unused-exports.js', [FROM_REPORT_FLAG]).status, 1,
    '--from-report refuses stale unusedExports report after docs/benchmarks/cloud/ edit');
});
