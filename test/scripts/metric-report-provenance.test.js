import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile, spawnSync} from 'node:child_process';
import {after, before, test} from 'node:test';
import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {collectLiveInputs, refreshImportGraphReport, verifyImportGraphReport} from
  '../../scripts/generate-global-owner-debt-inventory.js';
import {buildInventory as buildPriorityRecoveryInventory} from
  '../../scripts/generate-priority-recovery-owner-inventory.js';
import {listJavaScriptFiles, sha256} from
  '../../scripts/global-owner-debt-inventory/helpers.js';
import {METRIC_REPORTS, OWNER_DEBT_METRIC_IDS} from '../../scripts/metric-report-constants.js';
import {fileSizeCheckArgs} from '../../scripts/check-fast-static.js';
import {
  normalizePosixPath, targetCoveredByDescriptor, tryConsumeVerifiedLocalReport,
} from '../../scripts/check-scoped-ratchets.js';
import {
  FROM_REPORT_FLAG, beginMetricMeasurement, ensureMetricReports,
  finishMetricMeasurement, readCurrentMetricReport,
} from '../../scripts/metric-report-provenance.js';
import {addComplexTest, createMetricFixture, PRODUCERS, runMetricProducer} from
  './metric-report-fixture.js';

let templateFixtureRoot = null;

before(() => {
  templateFixtureRoot = createMetricFixture();
});

after(() => {
  if (templateFixtureRoot) {
    fs.rmSync(templateFixtureRoot, {recursive: true, force: true});
    templateFixtureRoot = null;
  }
});

function cloneMetricFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metric-provenance-'));
  fs.cpSync(templateFixtureRoot, root, {recursive: true, verbatimSymlinks: true});
  if (t) t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

function runProducerAsync(root, script, args = [], extraEnv = {}) {
  const env = gitProcessEnvironment();
  delete env.LAGRANGE_CHECK_BASE;
  delete env.LAGRANGE_WORKSPACE_INJECTIONS;
  Object.assign(env, extraEnv);
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [`scripts/${script}`, ...args],
      {cwd: root, encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024},
      (error, stdout, stderr) => {
        const status = error ? (typeof error.code === 'number' ? error.code : null) : 0;
        if (![0, 1].includes(status)) {
          reject(new Error(stderr || error?.message || 'producer failed'));
          return;
        }
        resolve({status, stdout, stderr});
      },
    );
  });
}

function reportFiles(root) {
  return Object.fromEntries(OWNER_DEBT_METRIC_IDS.map((id) => {
    const filename = path.join(root, METRIC_REPORTS[id].reportPath);
    return [id, {bytes: fs.readFileSync(filename, 'utf8'), ino: fs.statSync(filename).ino}];
  }));
}

test('fresh graph cannot authorize metrics from previous source bytes', async (t) => {
  const root = cloneMetricFixture(t);
  await Promise.all(PRODUCERS.map((producer) => runProducerAsync(root, producer)));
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
  const root = cloneMetricFixture(t);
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
    const templateRoot = cloneMetricFixture();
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
    const root = cloneMetricFixture(t);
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

test('all 6 metric checkers refuse missing/stale/tampered reports in --from-report mode and enforce identical ratchets', async (t) => {
  const root = cloneMetricFixture(t);
  const checkers = [
    {script: 'check-complexity.js', ids: ['complexity'], mutate: 'test/subject.test.js'},
    {script: 'check-cognitive-complexity.js', ids: ['cognitive'], mutate: 'src/subject.js'},
    {script: 'check-circular-dependencies.js', ids: ['cycles'], mutate: 'src/subject.js'},
    {script: 'check-duplication.js', ids: ['duplicationSource', 'duplicationTest'], mutate: 'src/subject.js'},
    {script: 'check-file-size-thresholds.js', ids: ['fileSize'], mutate: 'src/subject.js'},
    {script: 'check-unused-exports.js', ids: ['unusedExports'], mutate: 'src/subject.js'},
  ];

  // 1. Producer-before-consumer: running --from-report before producer refuses (exit 1).
  await Promise.all(checkers.map(async ({script}) => {
    const missing = await runProducerAsync(root, script, [FROM_REPORT_FLAG]);
    assert.equal(missing.status, 1, `${script} --from-report must refuse when report is absent`);
    assert.match(`${missing.stdout}${missing.stderr}`, /Refusing --from-report/u);
  }));

  // 2. Run every producer to seal valid bound reports, then verify --from-report passes cleanly.
  await Promise.all(checkers.map(async ({script, ids}) => {
    const produced = await runProducerAsync(root, script);
    assert.equal(produced.status, 0, `${script} producer passed: ${produced.stdout}${produced.stderr}`);
    for (const id of ids) {
      assert.ok(readCurrentMetricReport(root, id), `${id} report sealed and bound to live tree`);
    }
    const consumed = await runProducerAsync(root, script, [FROM_REPORT_FLAG]);
    assert.equal(consumed.status, 0, `${script} --from-report passed: ${consumed.stdout}${consumed.stderr}`);
  }));

  // 3. Tampered report payload fails closed (digest mismatch) on --from-report.
  await Promise.all(checkers.map(async ({script, ids}) => {
    const reportPath = path.join(root, METRIC_REPORTS[ids[0]].reportPath);
    const saved = fs.readFileSync(reportPath, 'utf8');
    try {
      const tampered = JSON.parse(saved);
      tampered.tampered = true;
      fs.writeFileSync(reportPath, JSON.stringify(tampered));
      const refused = await runProducerAsync(root, script, [FROM_REPORT_FLAG]);
      assert.equal(refused.status, 1, `${script} --from-report must refuse tampered report`);
    } finally {
      fs.writeFileSync(reportPath, saved);
    }
  }));

  // 4. Stale live source invalidates --from-report across all 6 checkers.
  fs.writeFileSync(path.join(root, 'src/subject.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(root, 'test/subject.test.js'), 'export const changed = 1;\n');
  await Promise.all(checkers.map(async ({script}) => {
    const stale = await runProducerAsync(root, script, [FROM_REPORT_FLAG]);
    assert.equal(stale.status, 1, `${script} --from-report must refuse stale source digest`);
  }));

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

function createSiblingWorktreeFixture(t) {
  const primaryRoot = cloneMetricFixture();
  const siblingParent = fs.mkdtempSync(path.join(os.tmpdir(), 'metric-provenance-sibling-'));
  const siblingRoot = path.join(siblingParent, 'worktree');
  const env = gitProcessEnvironment();
  const added = spawnGit(['worktree', 'add', '--quiet', '--detach', siblingRoot, 'HEAD'], {
    cwd: primaryRoot, encoding: 'utf8', env,
  });
  assert.equal(added.status, 0, added.stderr || 'git worktree add succeeded');
  const siblingModules = path.join(siblingRoot, 'node_modules');
  if (!fs.existsSync(siblingModules)) {
    fs.symlinkSync(
      fs.realpathSync(path.join(primaryRoot, 'node_modules')),
      siblingModules,
    );
  }
  const commonGitDir = path.join(primaryRoot, '.git');
  t.after(() => {
    fs.rmSync(siblingParent, {recursive: true, force: true});
    fs.rmSync(primaryRoot, {recursive: true, force: true});
  });
  return {primaryRoot, siblingRoot, commonGitDir};
}

function runProducerWithEnv(root, script, args = [], extraEnv = {}) {
  return runProducerAsync(root, script, args, extraEnv);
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
  const primaryRuns = new Map();
  const mirrorInodes = new Map();

  await Promise.all(portableCheckers.map(async ({script, ids}) => {
    const primary = await runProducerWithEnv(primaryRoot, script);
    assert.equal(primary.status, 0, `${script} in primaryRoot: ${primary.stdout}${primary.stderr}`);
    primaryRuns.set(script, primary);
    for (const id of ids) {
      const mirror = sharedMirrorFile(commonGitDir, id);
      assert.equal(fs.existsSync(mirror), true, `${id} mirrored under common git dir`);
      mirrorInodes.set(id, fs.statSync(mirror).ino);
      assert.equal(fs.existsSync(path.join(siblingRoot, METRIC_REPORTS[id].reportPath)), false,
        `${id} absent in sibling worktree before hydration`);
    }
  }));

  const stripJscpdBanner = (output) => output.replace(/^.*JSON report saved to .*\n/gmu, '');
  await Promise.all(portableCheckers.map(async ({script, ids}) => {
    const sibling = await runProducerWithEnv(siblingRoot, script);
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
  }));

  // Escape hatch LAGRANGE_METRIC_NO_REUSE=1 forces live recomputation.
  const forced = await runProducerWithEnv(siblingRoot, 'check-complexity.js', [], {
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
  const primaryCycles = await runProducerWithEnv(primaryRoot, 'check-circular-dependencies.js');
  assert.equal(primaryCycles.status, 0, primaryCycles.stdout + primaryCycles.stderr);
  assert.equal(readCurrentMetricReport(siblingRoot, 'cycles'), null,
    'cycles resolver custody refuses cross-worktree reuse fail-closed');
  const primaryCyclesPath = path.join(primaryRoot, METRIC_REPORTS.cycles.reportPath);
  fs.rmSync(primaryCyclesPath, {force: true});
  assert.ok(readCurrentMetricReport(primaryRoot, 'cycles'),
    'same-root cycles report rehydrates from verified shared mirror');
});

test('1-byte mutation in source, scripts, root config, or NODE_OPTIONS refuses shared mirror', async (t) => {
  const {primaryRoot, siblingRoot, commonGitDir} = createSiblingWorktreeFixture(t);
  const mirrorPath = sharedMirrorFile(commonGitDir, 'complexity');
  const siblingLocalPath = path.join(siblingRoot, METRIC_REPORTS.complexity.reportPath);
  const seeded = await runProducerWithEnv(primaryRoot, 'check-complexity.js', [], {
    LAGRANGE_METRIC_NO_REUSE: '1',
  });
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
  const cleanMirrorBytes = fs.readFileSync(mirrorPath);
  const cases = [
    {
      label: '1-byte mutation in measured test file',
      apply: () => appendBytePreservingMtime(path.join(siblingRoot, 'test/subject.test.js')),
      extraEnv: {},
    },
    {
      label: '1-byte mutation in scripts/',
      apply: () => appendBytePreservingMtime(path.join(siblingRoot, 'scripts/check-complexity.js')),
      extraEnv: {},
    },
    {
      label: '1-byte mutation in root package.json',
      apply: () => appendBytePreservingMtime(path.join(siblingRoot, 'package.json'), '\n'),
      extraEnv: {},
    },
    {
      label: 'NODE_OPTIONS runtime change',
      apply: () => {
        const saved = process.env.NODE_OPTIONS;
        process.env.NODE_OPTIONS = `${saved || ''} --no-warnings`.trim();
        return () => {
          if (saved === undefined) delete process.env.NODE_OPTIONS;
          else process.env.NODE_OPTIONS = saved;
        };
      },
      extraEnv: {NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --no-warnings`.trim()},
    },
  ];

  for (let index = 0; index < cases.length; index += 1) {
    const item = cases[index];
    if (index > 0) {
      fs.writeFileSync(mirrorPath, cleanMirrorBytes);
    }
    const mirrorInoBefore = fs.statSync(mirrorPath).ino;
    fs.rmSync(siblingLocalPath, {force: true});
    const restore = item.apply();
    try {
      assert.equal(readCurrentMetricReport(siblingRoot, 'complexity'), null,
        `${item.label}: refuses shared mirror`);
      assert.equal(fs.existsSync(siblingLocalPath), false,
        `${item.label}: never hydrates refused mirror`);
      const recomputed = await runProducerWithEnv(
        siblingRoot, 'check-complexity.js', [], item.extraEnv,
      );
      assert.equal(recomputed.status, 0, `${item.label}: ${recomputed.stdout}${recomputed.stderr}`);
      assert.equal(fs.existsSync(siblingLocalPath), true,
        `${item.label}: writes fresh local report`);
      assert.notEqual(fs.statSync(mirrorPath).ino, mirrorInoBefore,
        `${item.label}: forced live recomputation updated mirror`);
    } finally {
      restore();
    }
  }
});

test('corrupt local report is never silently rescued by a valid shared mirror', async (t) => {
  const {primaryRoot, siblingRoot, commonGitDir} = createSiblingWorktreeFixture(t);
  const seeded = await runProducerWithEnv(primaryRoot, 'check-complexity.js');
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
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
    const fromReport = await runProducerWithEnv(siblingRoot, 'check-complexity.js', [FROM_REPORT_FLAG]);
    assert.equal(fromReport.status, 1, '--from-report refuses corrupt local report');
  }
});

test('tampered shared mirror is rejected fail-closed and never written to local worktree', async (t) => {
  const {primaryRoot, siblingRoot, commonGitDir} = createSiblingWorktreeFixture(t);
  const seeded = await runProducerWithEnv(primaryRoot, 'check-complexity.js');
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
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

  const liveRun = await runProducerWithEnv(siblingRoot, 'check-complexity.js');
  assert.equal(liveRun.status, 0, liveRun.stdout + liveRun.stderr);
  const restored = readCurrentMetricReport(siblingRoot, 'complexity');
  assert.ok(restored, 'live execution replaces tampered mirror with verified seal');
  assert.equal(restored.count, validReport.count, 'live recomputation matches true count');
});

test('TE-7: provenance-sealed duplication report transfer reuses verified reports and rejects tampering fail-closed', (t) => {
  const {primaryRoot, siblingRoot} = createSiblingWorktreeFixture(t);
  const env = {...process.env, LAGRANGE_METRIC_NO_SHARED_CACHE: '1'};
  const produced = spawnSync(process.execPath, ['scripts/check-duplication.js'], {
    cwd: primaryRoot, encoding: 'utf8', env,
  });
  assert.equal(produced.status, 0, produced.stdout + produced.stderr);

  // Transfer both provenance-sealed duplication reports (simulating CI artifact upload -> download).
  for (const id of ['duplicationSource', 'duplicationTest']) {
    const rel = METRIC_REPORTS[id].reportPath;
    const src = path.join(primaryRoot, rel);
    const dst = path.join(siblingRoot, rel);
    fs.mkdirSync(path.dirname(dst), {recursive: true});
    fs.copyFileSync(src, dst);
  }

  // Positive control: analysis consumes transferred reports via --from-report and ensureMetricReports
  // without recomputing (inodes stay identical).
  const beforeInodes = ['duplicationSource', 'duplicationTest'].map((id) =>
    fs.statSync(path.join(siblingRoot, METRIC_REPORTS[id].reportPath)).ino);
  const verified = spawnSync(process.execPath, ['scripts/check-duplication.js', FROM_REPORT_FLAG], {
    cwd: siblingRoot, encoding: 'utf8', env,
  });
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  ensureMetricReports(siblingRoot, ['duplicationSource', 'duplicationTest']);
  const afterInodes = ['duplicationSource', 'duplicationTest'].map((id) =>
    fs.statSync(path.join(siblingRoot, METRIC_REPORTS[id].reportPath)).ino);
  assert.deepEqual(afterInodes, beforeInodes,
    'transferred provenance-sealed duplication reports are reused without recomputation');

  // Negative control: tampering with either transferred duplication report fails --from-report closed.
  const srcDupPath = path.join(siblingRoot, METRIC_REPORTS.duplicationSource.reportPath);
  const original = JSON.parse(fs.readFileSync(srcDupPath, 'utf8'));
  const tampered = structuredClone(original);
  tampered.statistics.total.clones = 999;
  tampered.statistics.total.duplicatedLines = 9999;
  fs.writeFileSync(srcDupPath, JSON.stringify(tampered));
  assert.equal(readCurrentMetricReport(siblingRoot, 'duplicationSource'), null,
    'tampered duplication report fails provenance verification');
  const refused = spawnSync(process.execPath, ['scripts/check-duplication.js', FROM_REPORT_FLAG], {
    cwd: siblingRoot, encoding: 'utf8', env,
  });
  assert.notEqual(refused.status, 0, 'tampered duplication report must fail --from-report closed');
  assert.match(refused.stderr + refused.stdout, /missing or stale metric report/u);
});

test('TE-7: check-fast-static reuses fresh verified local file-size report via --from-report and falls back when absent or tampered', (t) => {
  const root = createMetricFixture();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const range = {base: 'HEAD'};
  const changedJs = ['src/a.js'];

  // Without a local file-size report, falls back to explicit changed paths (no write).
  assert.deepEqual(fileSizeCheckArgs(range, changedJs, {targetRoot: root}),
    ['--base', 'HEAD', 'src/a.js']);

  // After whole-tree audit:file-size seals the local report, reuses it via --from-report.
  runMetricProducer(root, 'check-file-size-thresholds.js');
  assert.deepEqual(fileSizeCheckArgs(range, changedJs, {targetRoot: root}),
    [FROM_REPORT_FLAG, '--base', 'HEAD']);

  // Tampering with the local file-size report rejects reuse fail-closed and runs live check.
  const reportFile = path.join(root, METRIC_REPORTS.fileSize.reportPath);
  const parsed = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  parsed.sourceEntries = [{scope: 'source', path: 'src/forged.js', lines: 9999, threshold: 800}];
  fs.writeFileSync(reportFile, JSON.stringify(parsed));
  assert.deepEqual(fileSizeCheckArgs(range, changedJs, {targetRoot: root}),
    ['--base', 'HEAD', 'src/a.js']);
});

test('TE-7: check-scoped-ratchets canonicalizes paths, rejects root escapes/nonexistent targets, and checks scanCompleteness', (t) => {
  const root = createMetricFixture();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  runMetricProducer(root, 'check-complexity.js');

  assert.equal(normalizePosixPath('src/../scripts/foo.js'), 'scripts/foo.js');
  assert.equal(targetCoveredByDescriptor('src/../scripts/foo.js', ['src/', 'test/']), false);
  assert.equal(targetCoveredByDescriptor('..', ['src/', 'test/']), false);
  assert.equal(targetCoveredByDescriptor('../src/subject.js', ['src/', 'test/']), false);
  assert.equal(targetCoveredByDescriptor('/src/subject.js', ['src/', 'test/']), false);
  assert.equal(targetCoveredByDescriptor('./src/subject.js', ['src/', 'test/']), true);

  const logs = [];
  const log = (line) => logs.push(line);
  assert.equal(
    tryConsumeVerifiedLocalReport('complexity', ['src/subject.js'], {root, log}),
    true,
    'existing covered target with fresh complete complexity report is reused',
  );
  assert.equal(logs.length, 1);
  assert.equal(
    tryConsumeVerifiedLocalReport('complexity', ['src/does-not-exist.js'], {root, log}),
    false,
    'nonexistent target must fall through to live ESLint',
  );
  assert.equal(
    tryConsumeVerifiedLocalReport('complexity', ['src/../scripts/foo.js'], {root, log}),
    false,
    'traversal outside descriptor targets must fall through to live ESLint',
  );

  // Incomplete scanCompleteness in a freshly-sealed report must not be reused.
  // Re-seal via a clean child Node script (process.execArgv === []) so runner
  // flags from run-test-files.js do not invalidate canonical runtime provenance.
  const reportFile = path.join(root, METRIC_REPORTS.complexity.reportPath);
  const resealDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metric-reseal-'));
  t.after(() => fs.rmSync(resealDir, {recursive: true, force: true}));
  const resealScript = path.join(resealDir, 'reseal.mjs');
  const provenanceUrl = new URL('../../scripts/metric-report-provenance.js', import.meta.url).href;
  fs.writeFileSync(resealScript, [
    'import fs from \'node:fs\';',
    `import {beginMetricMeasurement, finishMetricMeasurement} from ${JSON.stringify(provenanceUrl)};`,
    'const [reportFile, targetRoot] = process.argv.slice(2);',
    'const {provenance: _old, ...body} = JSON.parse(fs.readFileSync(reportFile, \'utf8\'));',
    'const measurement = beginMetricMeasurement(\'complexity\', {root: targetRoot});',
    'finishMetricMeasurement(measurement, {',
    '  ...body,',
    '  scanCompleteness: {...body.scanCompleteness, complete: false, failedFiles: 1},',
    '});',
  ].join('\n'));
  const reseal = spawnSync(process.execPath, [resealScript, reportFile, root], {
    cwd: process.cwd(), encoding: 'utf8', env: gitProcessEnvironment(),
  });
  assert.equal(reseal.status, 0, `clean child re-seal failed: ${reseal.stderr}`);
  assert.notEqual(readCurrentMetricReport(root, 'complexity'), null,
    're-sealed incomplete report passes provenance verification so scanCompleteness gates reuse');
  assert.equal(
    tryConsumeVerifiedLocalReport('complexity', ['src/subject.js'], {root, log}),
    false,
    'report with incomplete scanCompleteness must not be reused',
  );
});
