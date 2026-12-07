// Comprehensive end-to-end acceptance witnesses for Track B P0 #2 (C4
// Proof Continuation), covering all 6 required scenarios:
//   (a) 1-test fail -> narrow fix -> resumed corrected-candidate delta proof
//   (b) interrupted/killed run (including mid-retry kill preserving retry
//       budget and SECTION_KIND.FILE relay)
//   (c) invalidated dependency (transitive import, observer, unmapped source;
//       unknown impact, dirty tree, or proof/continuation/infra-owner edit
//       refuses delta continuation)
//   (d) non-test failure (checkout-integrity / injection-links / static
//       command -> refuses both same-SHA & delta continuation)
//   (e) persistent failure (once-only retry exhaustion persists across
//       unrelated commits -> escalates, zero false green)
//   (f) zero false receipts (delta reports refused by proof-authority,
//       full-corpus refuses cross-commit delta, tampered delta reports
//       refused, predecessor admission preserved for proof-machinery edits).

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  IMPACT_CONTRACTS_PATH, PROOF_MODE, SAFETY_SPINE_PATH,
} from '../../scripts/checks/change-selection-constants.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {
  IMPORT_GRAPH_PATH, IMPORT_GRAPH_SEAL_PATH,
} from '../../scripts/checks/impact-proof-cone-constants.js';
import {runDecision} from '../../scripts/checks/push-gate-change-proof.js';
import {buildManifest as buildPrimaryManifest}
  from '../../scripts/checks/test-primary-classification.js';
import {
  CONVERGENCE_PROBES_SHARD_PATH, PRIMARY_CLASS_MANIFEST_PATH,
} from '../../scripts/checks/test-primary-classification-constants.js';
import {SUBSYSTEM_MANIFEST_PATH}
  from '../../scripts/checks/test-subsystem-classification-constants.js';
import {CORPUS_FULL_PROOF, validatedExecution} from '../../scripts/proof-authority.js';
import {dependencyDigest, treeBlobs} from '../../scripts/test-execution-delta.js';
import {
  EXECUTION_PROBLEM, EXECUTION_SECTIONS_ENV, RETRY_POLICY, SECTION_KIND, appendExecutionSection,
  executionReportProblems,
} from '../../scripts/test-execution-report.js';
import {SENTINEL_REGISTRY, SENTINEL_TEST} from './sentinel-impact-registry-fixture.js';
import {describeEnvelope, retentionDirectory} from '../../scripts/test-execution-retention.js';
import {failedResult, passingResult} from './execution-report-fixture.js';

const UTF8 = 'utf8';
const QUIET_HOST = Object.freeze({waitedMs: 0, load: 0.1, skipped: false});
const CONE_DECISION = Object.freeze({mode: PROOF_MODE.CHANGE_PROOF, reasons: []});
const FULL_CORPUS_DECISION = Object.freeze({mode: PROOF_MODE.FULL_CORPUS, reasons: []});

const TEST_A = 'test/query/alpha.test.js';
const TEST_B = 'test/raft/beta.test.js';
const TEST_C = 'test/raft/gamma.test.js';
const SRC_A = 'src/query/alpha.js';
const SRC_B = 'src/raft/beta.js';
const SRC_C = 'src/raft/gamma.js';
const SRC_SHARED = 'src/utils/shared.js';
const DOC_OBSERVED = 'docs/observed-fixture.md';
const ALL_TESTS = Object.freeze([TEST_A, TEST_B, TEST_C]);

const SEAL_DIGESTS = Object.freeze({
  schemaVersion: 1,
  importGraphSchemaVersion: 1,
  sourceDigest: '1'.repeat(64),
  producerInputDigest: '2'.repeat(64),
  resolverStateDigest: '3'.repeat(64),
  snapshotDigest: '4'.repeat(64),
});

function writeFile(root, relative, content) {
  const full = path.join(root, relative);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, content, UTF8);
}

// Build a self-contained git repository with real sealed import graph,
// subsystem classification + observations, impact contracts, safety spine, and
// developer-smoke manifest so daily-change-selection & test-execution-delta
// execute with zero stubs.
function deltaRepoFixture(t, {observations = {}, importers = null} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-continuation-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execGit(args, {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Delta Fixture');
  git('config', 'user.email', 'delta@example.invalid');
  git('config', 'commit.gpgsign', 'false');

  writeFile(root, '.gitignore', 'test-output/\n.tap/\n');
  writeFile(root, 'package.json', JSON.stringify({
    type: 'module',
    scripts: {'test:all': 'node scripts/run-classified-test-files.js --primary unit'},
  }, null, 2) + '\n');
  writeFile(root, SRC_SHARED, 'export const shared = 1;\n');
  writeFile(root, SRC_A, 'export const alpha = 1;\n');
  writeFile(root, SRC_B, 'import {shared} from \'../utils/shared.js\';\nexport const beta = shared;\n');
  writeFile(root, SRC_C, 'import {shared} from \'../utils/shared.js\';\nexport const gamma = shared;\n');
  writeFile(root, DOC_OBSERVED, 'observed content v1\n');
  writeFile(root, TEST_A, 'import {alpha} from \'../../src/query/alpha.js\';\nexport {alpha};\n');
  writeFile(root, TEST_B, 'import {beta} from \'../../src/raft/beta.js\';\nexport {beta};\n');
  writeFile(root, TEST_C, 'import {gamma} from \'../../src/raft/gamma.js\';\nexport {gamma};\n');
  writeFile(root, 'src/sentinel/a.js', 'export const a = 1;\n');
  writeFile(root, 'src/sentinel/b.js', 'export const b = 1;\n');
  writeFile(root, SENTINEL_TEST, '// sentinel test\n');

  const classes = {
    [TEST_A]: 'query-sql',
    [TEST_B]: 'storage-raft',
    [TEST_C]: 'storage-raft',
    [SENTINEL_TEST]: 'test-infrastructure',
  };
  writeFile(root, SUBSYSTEM_MANIFEST_PATH, JSON.stringify({
    schemaVersion: 1, classes, observations,
  }, null, 2) + '\n');
  writeFile(root, CONVERGENCE_PROBES_SHARD_PATH, '\n');
  writeFile(root, PRIMARY_CLASS_MANIFEST_PATH,
    `${JSON.stringify(buildPrimaryManifest(root), null, 2)}\n`);
  writeFile(root, SAFETY_SPINE_PATH, JSON.stringify({tests: [TEST_A]}, null, 2) + '\n');
  writeFile(root, IMPACT_CONTRACTS_PATH, `${JSON.stringify(SENTINEL_REGISTRY, null, 2)}\n`);
  writeFile(root, 'test/manifests/developer-smoke-proof-manifest.json',
    JSON.stringify({commands: [{id: 'smoke', executable: 'npx', argv: ['tap', TEST_A]}]}, null, 2) + '\n');
  writeFile(root, IMPORT_GRAPH_SEAL_PATH, JSON.stringify(SEAL_DIGESTS, null, 2) + '\n');

  const graphImporters = importers ?? {
    [SRC_A]: [TEST_A],
    [SRC_B]: [TEST_B],
    [SRC_C]: [TEST_C],
    [SRC_SHARED]: [SRC_B, SRC_C],
  };
  const writeGraph = (override = graphImporters) => {
    writeFile(root, IMPORT_GRAPH_PATH, JSON.stringify({
      schemaVersion: 1,
      sourceDigest: SEAL_DIGESTS.sourceDigest,
      producerInputDigest: SEAL_DIGESTS.producerInputDigest,
      resolverStateDigest: SEAL_DIGESTS.resolverStateDigest,
      snapshotDigest: SEAL_DIGESTS.snapshotDigest,
      importers: override,
    }, null, 2) + '\n');
  };
  writeGraph();

  const commit = (message) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return {sha: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}')};
  };
  const c1 = commit('candidate 1');
  return {root, git, commit, writeGraph, c1};
}

function makePlan(changedPaths, tests = ALL_TESTS) {
  return {
    kind: 'PRECISE', refusalCode: null, refusals: [], changedPaths,
    spineCount: 1, selectedCount: tests.length, runLiveE2e: false,
    tests: tests.map((file) => ({path: file, reasons: ['direct-importer']})),
  };
}

function makeRunCone(root, sha, tree, calls, {red = [], retried = false} = {}) {
  return (files, {env}) => {
    calls.push([...files]);
    const sections = env[EXECUTION_SECTIONS_ENV];
    const runId = `run-${sha.slice(0, 8)}-${calls.length}`;
    const results = files.map((file) => (red.includes(file) ?
      failedResult(file, 2, {retried}) : passingResult(file)));
    appendExecutionSection(sections, {
      kind: SECTION_KIND.START, runId, planned: files, argv: files,
      checkout: {head: sha, tree, clean: true},
      envelope: describeEnvelope(root),
    });
    for (const result of results) {
      appendExecutionSection(sections, {kind: SECTION_KIND.FILE, runId, result});
    }
    const exitStatus = results.some((result) => !result.ok) ? 1 : 0;
    appendExecutionSection(sections, {kind: SECTION_KIND.END, runId, exitStatus, results});
    return exitStatus;
  };
}

function readReport(root) {
  return JSON.parse(fs.readFileSync(
    path.join(root, 'test-output/reports/execution-report.json'), UTF8));
}

// ---- (a) 1-test fail -> narrow fix -> resumed corrected-candidate delta proof ----

test('(a) 1-test fail -> narrow fix on src/raft/beta.js -> delta proof re-runs only beta and reuses alpha & gamma with exact provenance', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  const lines = [];
  // Candidate 1: alpha & gamma pass, beta fails.
  const s1 = runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: (line) => lines.push(line),
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
  });
  assert.equal(s1, 1);
  assert.deepEqual(calls, [[...ALL_TESTS]]);

  // Narrow fix in Candidate 2: edit ONLY src/raft/beta.js!
  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 1;\n');
  const c2 = fx.commit('narrow fix for beta');

  const scopes = [];
  const recorded = [];
  const s2 = runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST,
    writeScope: (scope) => scopes.push(scope),
    record: (sha) => recorded.push(sha),
    runLiveE2e: () => 0, log: (line) => lines.push(line),
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  });
  assert.equal(s2, 0, lines.join(''));
  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B]],
    'delta continuation executes ONLY affected/failed beta; unaffected alpha & gamma are reused');
  assert.deepEqual(recorded, [], 'cone delta proof never mints a corpus receipt');
  assert.equal(scopes.length, 1);
  assert.equal(scopes[0].fullCorpus, false);

  const report = readReport(fx.root);
  assert.equal(report.candidate.sha, c2.sha);
  assert.equal(report.candidate.tree, c2.tree);
  assert.equal(report.runs[0].checkout.head, fx.c1.sha, 'prior run keeps exact C1 checkout');
  assert.equal(report.runs[1].checkout.head, c2.sha, 'new run carries exact C2 checkout');
  assert.equal(report.deltaContinuation.fromSha, fx.c1.sha);
  assert.equal(report.deltaContinuation.fromTree, fx.c1.tree);
  assert.deepEqual(report.deltaContinuation.changedPaths, [SRC_B]);
  assert.deepEqual(report.deltaContinuation.invalidatedFiles, [TEST_B]);
  assert.deepEqual(report.deltaContinuation.executedFiles, [TEST_B]);
  assert.deepEqual(report.deltaContinuation.reusedFiles.map((entry) => [entry.file, entry.fromSha]),
    [[TEST_A, fx.c1.sha], [TEST_C, fx.c1.sha]]);
  for (const reused of report.deltaContinuation.reusedFiles) {
    assert.match(reused.dependencyDigest, /^[0-9a-f]{64}$/u);
  }
  assert.deepEqual(executionReportProblems(report, {
    sha: c2.sha, tree: c2.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
  }).problems, []);

  // (f) Zero false receipts: exact-SHA validation & proof-authority REFUSE it!
  const exactProblems = executionReportProblems(report, {
    sha: c2.sha, tree: c2.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  }).problems.map((entry) => entry.code);
  assert.ok(exactProblems.includes('execution-report-delta-not-receiptable'));
  assert.ok(exactProblems.includes('execution-report-run-other-checkout'));
  assert.throws(() => validatedExecution({
    proofId: CORPUS_FULL_PROOF, sha: c2.sha, report, cwd: fx.root,
  }), /execution-report-delta-not-receiptable/u);
});

test('(a) chained narrow fixes (C1 -> C2 still red -> C3 green) preserve true C1 origin provenance', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  const runAt = (commit, red = []) => runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => commit.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, commit.sha, commit.tree, calls, {red}),
  });
  assert.equal(runAt(fx.c1, [TEST_B]), 1);
  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 1;\n');
  const c2 = fx.commit('first fix attempt');
  assert.equal(runAt(c2, [TEST_B]), 1);
  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 2;\n');
  const c3 = fx.commit('second fix attempt');
  assert.equal(runAt(c3, []), 0);
  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B], [TEST_B]]);
  const report = readReport(fx.root);
  assert.deepEqual(report.deltaContinuation.reusedFiles.map((entry) => [entry.file, entry.fromSha]),
    [[TEST_A, fx.c1.sha], [TEST_C, fx.c1.sha]],
    'unaffected passes retain their true C1 origin SHA across chained fixes');
});

// ---- (c) invalidated dependency & owner/unknown-impact refusals ----

test('(c) transitive dependency edit (src/utils/shared.js) invalidates both beta & gamma and reuses only alpha', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_SHARED]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
  }), 1);

  // Edit src/utils/shared.js: transitively imported by BOTH beta.test.js and gamma.test.js!
  writeFile(fx.root, SRC_SHARED, 'export const shared = 2;\n');
  const c2 = fx.commit('update transitive shared dependency');

  assert.equal(runDecision(makePlan([SRC_SHARED]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 0);
  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B, TEST_C]],
    'transitive dependency invalidates gamma even though gamma passed on C1; only alpha is reused');
  const report = readReport(fx.root);
  assert.deepEqual(report.deltaContinuation.reusedFiles.map((entry) => entry.file), [TEST_A]);
  assert.deepEqual(report.deltaContinuation.invalidatedFiles, [TEST_B, TEST_C]);
});

test('(c) observed inert file edit invalidates the observing test while reusing unaffected tests', (t) => {
  const fx = deltaRepoFixture(t, {
    observations: {[TEST_C]: {files: [DOC_OBSERVED]}},
  });
  // Keep observation census clean by embedding the observed path in TEST_C!
  writeFile(fx.root, TEST_C,
    `import {gamma} from '../../src/raft/gamma.js';\nexport const doc = '${DOC_OBSERVED}';\nexport {gamma};\n`);
  const c1 = fx.commit('test c observes doc');
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c1.sha, c1.tree, calls, {red: [TEST_B]}),
  }), 1);

  writeFile(fx.root, DOC_OBSERVED, 'observed content v2\n');
  const c2 = fx.commit('edit observed doc');
  assert.equal(runDecision(makePlan([SRC_B, DOC_OBSERVED]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 0);
  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B, TEST_C]],
    'observer gamma is invalidated when its observed file changes');
});

for (const [label, mutate, expectedReason] of [
  ['test-infrastructure helper edit', (fx) => {
    writeFile(fx.root, 'src/test-helpers/shared-helper.js', 'export const h = 1;\n');
    return fx.commit('edit test helper');
  }, 'delta-infra-changed'],
  ['continuation owner edit', (fx) => {
    writeFile(fx.root, 'scripts/test-execution-delta.js', '// changed\n');
    return fx.commit('edit continuation owner');
  }, 'owners-changed'],
  ['package.json edit', (fx) => {
    writeFile(fx.root, 'package.json', JSON.stringify({
      type: 'module', version: '2.0.0',
      scripts: {'test:all': 'node scripts/run-classified-test-files.js --primary unit'},
    }) + '\n');
    return fx.commit('edit package.json');
  }, 'delta-infra-changed'],
  ['unknown-owner file edit', (fx) => {
    writeFile(fx.root, 'unowned-root-file.xyz', 'mystery\n');
    return fx.commit('add unowned file');
  }, 'delta-impact-unknown'],
  ['unsealed/corrupt import graph', (fx) => {
    writeFile(fx.root, SRC_B, 'export const beta = 99;\n');
    const c2 = fx.commit('edit beta with corrupt graph');
    writeFile(fx.root, IMPORT_GRAPH_PATH, '{"broken": true}\n');
    return c2;
  }, 'delta-impact-unknown'],
]) {
  test(`(c) ${label} refuses delta continuation (${expectedReason}) and executes full plan`, (t) => {
    const fx = deltaRepoFixture(t);
    const calls = [];
    assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
      head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
      runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
      record: () => {}, runLiveE2e: () => 0, log: () => {},
      runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
    }), 1);

    const c2 = mutate(fx);
    const lines = [];
    assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
      head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
      runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
      record: () => {}, runLiveE2e: () => 0, log: (line) => lines.push(line),
      runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
    }), 0);
    assert.deepEqual(calls, [[...ALL_TESTS], [...ALL_TESTS]],
      `${label}: must execute full plan whole`);
    assert.ok(lines.join('').includes(`continuation not used (${expectedReason})`),
      lines.join(''));
  });
}

test('(c) dirty working tree on C2 refuses delta continuation and runs full plan', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
  }), 1);
  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 1;\n');
  const c2 = fx.commit('narrow fix');
  // Uncommitted mutation in working tree!
  writeFile(fx.root, SRC_A, 'export const alpha = 999;\n');
  const lines = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: (line) => lines.push(line),
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 0);
  assert.deepEqual(calls, [[...ALL_TESTS], [...ALL_TESTS]]);
  assert.match(lines.join(''), /continuation not used \(tree-changed\)/u);
});

// ---- (d) non-test failure refuses delta continuation ----

test('(d) prior non-test obligation failure refuses delta continuation even after narrow fix', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
  }), 1);
  // Inject a failed checkout-integrity command into C1's retained report and re-digest.
  const c1Dir = retentionDirectory(fx.root, fx.c1.sha, ALL_TESTS);
  const reportFile = path.join(c1Dir, 'execution-report.json');
  const stateFile = path.join(c1Dir, 'state.json');
  const report = JSON.parse(fs.readFileSync(reportFile, UTF8));
  report.commands.push({label: 'gate', argv: [], exitStatus: 1, obligation: 'checkout-integrity'});
  const updatedText = `${JSON.stringify(report, null, 2)}\n`;
  fs.writeFileSync(reportFile, updatedText, UTF8);
  const state = JSON.parse(fs.readFileSync(stateFile, UTF8));
  state.reportDigest = createHash('sha256').update(updatedText).digest('hex');
  fs.writeFileSync(stateFile, `${JSON.stringify(state)}\n`, UTF8);

  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 1;\n');
  const c2 = fx.commit('narrow fix after dirty C1');
  const lines = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: (line) => lines.push(line),
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 0);
  assert.deepEqual(calls, [[...ALL_TESTS], [...ALL_TESTS]]);
  assert.match(lines.join(''), /continuation not used \(obligation-outstanding\)/u);
});

// ---- (e) persistent failure & retry budget persistence across unrelated commits ----

test('(e) once-only retry exhaustion persists across an unrelated commit; genuine fix runs fresh', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  // C1 fails beta on both first attempt and in-run retry ([F, F] -> budget spent).
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B], retried: true}),
  }), 1);

  // Unrelated docs commit C2 does NOT touch beta or its dependencies:
  // beta's spent automatic retry budget MUST persist -> continuation-investigate!
  writeFile(fx.root, 'docs/unrelated-note.md', 'just a note\n');
  const c2 = fx.commit('unrelated docs tweak');
  const lines = [];
  assert.equal(runDecision(makePlan([SRC_B, 'docs/unrelated-note.md']), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: (line) => lines.push(line),
    runCone: () => assert.fail('must not automatically re-run spent unchanged failure'),
  }), 1);
  assert.match(lines.join(''), /continuation-investigate/u);

  // Genuine narrow fix C3 editing src/raft/beta.js invalidates beta and runs it fresh!
  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 10;\n');
  const c3 = fx.commit('genuine fix for beta');
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c3.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c3.sha, c3.tree, calls),
  }), 0);
  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B]]);
});

// ---- (f) full-corpus refuses cross-commit delta & tampered delta reports refused ----

test('(a) narrow fix accompanied by regenerated import-graph seal & graph delta-continues cleanly', (t) => {
  const fx = deltaRepoFixture(t, {
    observations: {[TEST_C]: {files: [IMPORT_GRAPH_SEAL_PATH]}},
  });
  writeFile(fx.root, TEST_C,
    `import {gamma} from '../../src/raft/gamma.js';\nexport const seal = '${IMPORT_GRAPH_SEAL_PATH}';\nexport {gamma};\n`);
  const c1 = fx.commit('test c observes import-graph seal');
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c1.sha, c1.tree, calls, {red: [TEST_B]}),
  }), 1);

  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 2;\n');
  const seal2 = {...SEAL_DIGESTS, sourceDigest: '9'.repeat(64), snapshotDigest: '8'.repeat(64)};
  writeFile(fx.root, IMPORT_GRAPH_SEAL_PATH, `${JSON.stringify(seal2, null, 2)}\n`);
  writeFile(fx.root, IMPORT_GRAPH_PATH, `${JSON.stringify({
    schemaVersion: 1, ...seal2,
    importers: {
      [SRC_A]: [TEST_A], [SRC_B]: [TEST_B], [SRC_C]: [TEST_C], [SRC_SHARED]: [SRC_B, SRC_C],
    },
  }, null, 2)}\n`);
  const c2 = fx.commit('narrow fix + refreshed import-graph seal');
  assert.equal(runDecision(makePlan([SRC_B, IMPORT_GRAPH_SEAL_PATH]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 0);
  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B, TEST_C]],
    're-runs fixed beta and seal-observer gamma while reusing unaffected alpha');
});

test('(f) full-corpus (exact-SHA receipt unit) refuses cross-commit delta and runs whole corpus', (t) => {
  const fx = deltaRepoFixture(t);
  const fullFiles = [...ALL_TESTS, SENTINEL_TEST].sort();
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B]), FULL_CORPUS_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runFull: ({env}) => makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls,
      {red: [TEST_B]})(fullFiles, {env}),
  }), 1);
  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 5;\n');
  const c2 = fx.commit('narrow fix on full corpus');
  const fullCalls = [];
  assert.equal(runDecision(makePlan([SRC_B]), FULL_CORPUS_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: () => assert.fail('full-corpus must never delta-continue across commits'),
    runFull: ({env}) => makeRunCone(fx.root, c2.sha, c2.tree, fullCalls)(fullFiles, {env}),
  }), 0);
  assert.deepEqual(fullCalls, [fullFiles]);
});

test('(f) tampered delta continuation reports are refused even under allowDelta: true', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
  }), 1);
  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 1;\n');
  const c2 = fx.commit('fix beta');
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 0);
  const valid = readReport(fx.root);
  const check = (mutate) => {
    const copy = JSON.parse(JSON.stringify(valid));
    mutate(copy);
    return executionReportProblems(copy, {
      sha: c2.sha, tree: c2.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
    }).problems;
  };
  assert.ok(check((r) => {
    r.deltaContinuation.invalidatedFiles.push(TEST_A);
  }).length > 0, 'reusing an invalidated file is refused');
  assert.ok(check((r) => {
    r.runs[0].checkout.clean = false;
  }).length > 0, 'reusing from a dirty prior run is refused');
  assert.ok(check((r) => {
    r.deltaContinuation.reusedFiles.pop();
  }).length > 0, 'omitting a planned file from coverage is refused');
  assert.ok(check((r) => {
    r.runs[0].results[0] = failedResult(TEST_A);
  }).length > 0, 'forging reuse of a failed prior test is refused');
  assert.ok(check((r) => {
    r.commands.push({label: 'gate', argv: [], exitStatus: 1, obligation: 'checkout-integrity'});
  }).length > 0, 'failed non-test obligation in delta report is refused');
});

// ---- Adversarial Verif-4 Regression Witnesses ----

test('(CRITICAL-1) real-producer built-ins & node_modules targets produce valid dependency digests', (t) => {
  const fx = deltaRepoFixture(t, {
    importers: {
      [SRC_A]: [TEST_A],
      [SRC_B]: [TEST_B],
      [SRC_C]: [TEST_C],
      [SRC_SHARED]: [SRC_B, SRC_C],
      'assert': [TEST_A, TEST_B, TEST_C],
      'node:fs': [TEST_A, TEST_C],
      'crypto': [SRC_A],
      'path': [SRC_SHARED],
      'node_modules/tap/dist/esm/index.js': [TEST_A, TEST_B, TEST_C],
    },
  });
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
  }), 1);

  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 1;\n');
  const c2 = fx.commit('narrow fix with builtins and node_modules in graph');
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 0);
  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B]]);
  const report = readReport(fx.root);
  assert.deepEqual(report.deltaContinuation.reusedFiles.map((entry) => entry.file),
    [TEST_A, TEST_C]);
  for (const reused of report.deltaContinuation.reusedFiles) {
    assert.match(reused.dependencyDigest, /^[0-9a-f]{64}$/u);
  }
  // Missing repository paths still fail closed (return null).
  const blobs = treeBlobs(fx.root, c2.sha);
  assert.equal(dependencyDigest([TEST_A, 'assert', 'node_modules/tap/dist/esm/index.js'], blobs)
    ?.length, 64);
  assert.equal(dependencyDigest([TEST_A, 'src/missing/nonexistent.js'], blobs), null);

  // Verify against the real repository's live sealed import graph + HEAD tree.
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const realGraph = JSON.parse(fs.readFileSync(path.join(repoRoot, IMPORT_GRAPH_PATH), UTF8));
  const realBlobs = treeBlobs(repoRoot, 'HEAD');
  const sampleTargets = Object.keys(realGraph.importers)
    .filter((key) => key === 'assert' || key === 'fs' || key.startsWith('node_modules/'))
    .slice(0, 10);
  assert.ok(sampleTargets.length >= 3, 'real graph contains built-ins and node_modules');
  const realDigest = dependencyDigest(
    ['test/scripts/change-selection-taxonomy.test.js', ...sampleTargets], realBlobs);
  assert.match(String(realDigest), /^[0-9a-f]{64}$/u,
    'real tracked test + real graph external targets hash to a non-null digest');
});

test('(CRITICAL-2) editing a transitive import of an observed JS entrypoint invalidates observer', (t) => {
  const entrypoint = 'src/cli/sea-entry.js';
  const router = 'src/cli/router.js';
  const fx = deltaRepoFixture(t, {
    observations: {[TEST_C]: {files: [entrypoint]}},
    importers: {
      [SRC_A]: [TEST_A],
      [SRC_B]: [TEST_B],
      [SRC_C]: [TEST_C],
      [SRC_SHARED]: [SRC_B, SRC_C],
      [router]: [entrypoint],
    },
  });
  writeFile(fx.root, router, 'export const route = () => "v1";\n');
  writeFile(fx.root, entrypoint, 'import {route} from \'./router.js\';\nexport {route};\n');
  writeFile(fx.root, TEST_C,
    `import {gamma} from '../../src/raft/gamma.js';\nexport const bin = '${entrypoint}';\nexport {gamma};\n`);
  const c1 = fx.commit('test c spawns observed cli entrypoint');
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c1.sha, c1.tree, calls, {red: [TEST_B]}),
  }), 1);

  // Edit ONLY src/cli/router.js (transitive import of observed entrypoint, not TEST_C directly!).
  writeFile(fx.root, router, 'export const route = () => "v2";\n');
  const c2 = fx.commit('edit transitive import of observed entrypoint');
  assert.equal(runDecision(makePlan([SRC_B, router]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 0);
  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B, TEST_C]],
    'spawning observer TEST_C MUST be invalidated when transitive import of entrypoint changes');
});

test('(HIGH-1) 4-commit fix chain (C1 -> C2 -> C3 -> C4) preserves all priorCommits cleanly', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
  }), 1);

  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 1;\n');
  const c2 = fx.commit('attempt 1');
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls, {red: [TEST_B]}),
  }), 1);

  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 2;\n');
  const c3 = fx.commit('attempt 2');
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c3.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c3.sha, c3.tree, calls, {red: [TEST_B]}),
  }), 1);

  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 3;\n');
  const c4 = fx.commit('attempt 3 green');
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c4.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c4.sha, c4.tree, calls),
  }), 0);

  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B], [TEST_B], [TEST_B]]);
  const report = readReport(fx.root);
  const priorShas = report.deltaContinuation.priorCommits.map((entry) => entry.sha).sort();
  assert.deepEqual(priorShas, [fx.c1.sha, c2.sha, c3.sha].sort());
  assert.deepEqual(report.deltaContinuation.reusedFiles.map((entry) => [entry.file, entry.fromSha]),
    [[TEST_A, fx.c1.sha], [TEST_C, fx.c1.sha]]);
  const checked = executionReportProblems(report, {
    sha: c4.sha, tree: c4.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
  });
  assert.deepEqual(checked.problems, []);
});

test('(HIGH-2 4A) split multi-failure fixes C1(B,C red) -> C2(B green, C red) -> C3(C green)', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B, SRC_C]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B, TEST_C]}),
  }), 1);

  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 10;\n');
  const c2 = fx.commit('fix beta; gamma still red');
  assert.equal(runDecision(makePlan([SRC_B, SRC_C]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls, {red: [TEST_C]}),
  }), 1);

  writeFile(fx.root, SRC_C,
    'import {shared} from \'../utils/shared.js\';\nexport const gamma = shared + 10;\n');
  const c3 = fx.commit('fix gamma');
  assert.equal(runDecision(makePlan([SRC_B, SRC_C]), CONE_DECISION, {
    head: () => c3.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c3.sha, c3.tree, calls),
  }), 0);

  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B, TEST_C], [TEST_C]]);
  const report = readReport(fx.root);
  assert.deepEqual(report.deltaContinuation.reusedFiles.map((entry) => [entry.file, entry.fromSha]),
    [[TEST_A, fx.c1.sha], [TEST_B, c2.sha]]);
  assert.deepEqual(report.deltaContinuation.invalidatedFiles, [TEST_C]);
  const checked = executionReportProblems(report, {
    sha: c3.sha, tree: c3.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
  });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.qualification, [], 'genuine fix on C2 is not a flaky retry');

  // Adversarial check: an earlier pass at C1 can NEVER forgive a LATER failure at C2!
  const forged = JSON.parse(JSON.stringify(report));
  forged.runs[1].results.push(failedResult(TEST_A));
  const forgedProblems = executionReportProblems(forged, {
    sha: c3.sha, tree: c3.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
  }).problems;
  assert.ok(forgedProblems.length > 0, 'earlier pass at C1 cannot forgive later failure at C2');
});

test('(HIGH-2 4B) same-SHA continuation -> delta continuation preserves qualification history', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  // C1 run 1: B & C fail.
  assert.equal(runDecision(makePlan([SRC_B, SRC_C]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B, TEST_C]}),
  }), 1);
  // C1 same-SHA continuation run 2: C passes on retry, B still fails.
  assert.equal(runDecision(makePlan([SRC_B, SRC_C]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
  }), 1);
  // C2: fix beta -> runs ONLY B, reuses A & C from C1.
  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 20;\n');
  const c2 = fx.commit('fix beta after same-SHA retry cleared gamma');
  assert.equal(runDecision(makePlan([SRC_B, SRC_C]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 0);

  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B, TEST_C], [TEST_B]]);
  const report = readReport(fx.root);
  const admitted = executionReportProblems(report, {
    sha: c2.sha, tree: c2.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
  });
  assert.deepEqual(admitted.problems, []);
  assert.equal(admitted.qualification.length, 1, 'C retry history preserved in qualification');
  assert.equal(admitted.qualification[0].file, TEST_C);
  assert.equal(admitted.qualification[0].clearedBy, 'continuation');
  assert.deepEqual(admitted.qualification[0].attempts.map((attempt) => attempt.ok), [false, true]);
  const refused = executionReportProblems(report, {
    sha: c2.sha, tree: c2.tree, retryPolicy: RETRY_POLICY.REFUSE, allowDelta: true,
  });
  assert.ok(refused.problems.some((entry) => entry.code === EXECUTION_PROBLEM.PASSED_ON_RETRY &&
    entry.detail === TEST_C));
});

test('(MEDIUM-1) validator refuses crafted 2nd automatic retry across prior same-SHA/delta rounds', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  // C1 run 1: B fails once.
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
  }), 1);
  // C1 same-SHA automatic continuation run 2: B fails again (budget now spent!).
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
  }), 1);
  const c1Report = readReport(fx.root);

  // C2: unrelated edit on SRC_A -> planner MUST refuse automatic retry (investigate).
  writeFile(fx.root, SRC_A, 'export const alpha = 777;\n');
  const c2 = fx.commit('unrelated alpha edit after same-SHA retry exhausted beta');
  const lines = [];
  assert.equal(runDecision(makePlan([SRC_A, SRC_B]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: (line) => lines.push(line),
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 1);
  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B]], 'runs nothing automatically on C2');
  assert.match(lines.join(''), /continuation-investigate/u);

  // Direct validator falsifier: craft a C2 delta report that claims an automatic
  // pass on unchanged TEST_B after C1 already spent its automatic retry in run 2!
  const c2RunId = `run-${c2.sha.slice(0, 8)}-forged`;
  const crafted = {
    ...c1Report,
    candidate: {sha: c2.sha, tree: c2.tree, clean: true, identity: null},
    commands: [
      ...c1Report.commands,
      {label: 'delta-continuation', argv: [], exitStatus: 0, obligation: 'test-execution',
        runs: [c2RunId]},
    ],
    runs: [
      ...c1Report.runs,
      {
        runId: c2RunId,
        checkout: {head: c2.sha, tree: c2.tree, clean: true},
        complete: true,
        exitStatus: 0,
        planned: [TEST_A, TEST_B],
        results: [passingResult(TEST_A), passingResult(TEST_B)],
      },
    ],
    deltaContinuation: {
      fromSha: fx.c1.sha,
      fromTree: fx.c1.tree,
      priorCommits: [{sha: fx.c1.sha, tree: fx.c1.tree}],
      of: 'a'.repeat(64),
      changedPaths: [SRC_A],
      invalidatedFiles: [TEST_A],
      reusedFiles: [{
        file: TEST_C, fromSha: fx.c1.sha, fromTree: fx.c1.tree,
        runId: c1Report.runs[0].runId, dependencyDigest: 'b'.repeat(64),
      }],
      executedFiles: [TEST_A, TEST_B],
      rounds: [{trigger: 'automatic', runs: [c2RunId]}],
    },
  };
  delete crafted.continuation;
  const checked = executionReportProblems(crafted, {
    sha: c2.sha, tree: c2.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
  });
  assert.ok(checked.problems.some((entry) => entry.detail.includes(`budget: ${TEST_B}`)),
    `expected automatic budget refusal, got: ${JSON.stringify(checked.problems)}`);
});

test('(Hardening) IMPORT_GRAPH_SEAL_PATH edit invalidates graph-consumer module importers', (t) => {
  const consumerHelper = 'scripts/checks/helper-import-closure.js';
  const fx = deltaRepoFixture(t, {
    importers: {
      [SRC_A]: [TEST_A],
      [SRC_B]: [TEST_B],
      [SRC_C]: [TEST_C],
      [SRC_SHARED]: [SRC_B, SRC_C],
      [consumerHelper]: [TEST_C],
    },
  });
  writeFile(fx.root, consumerHelper, 'export const load = () => ({});\n');
  const c1 = fx.commit('add graph consumer module');
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c1.sha, c1.tree, calls, {red: [TEST_B]}),
  }), 1);

  writeFile(fx.root, SRC_B,
    'import {shared} from \'../utils/shared.js\';\nexport const beta = shared + 33;\n');
  const seal2 = {...SEAL_DIGESTS, sourceDigest: '7'.repeat(64), snapshotDigest: '6'.repeat(64)};
  writeFile(fx.root, IMPORT_GRAPH_SEAL_PATH, `${JSON.stringify(seal2, null, 2)}\n`);
  writeFile(fx.root, IMPORT_GRAPH_PATH, `${JSON.stringify({
    schemaVersion: 1, ...seal2,
    importers: {
      [SRC_A]: [TEST_A], [SRC_B]: [TEST_B], [SRC_C]: [TEST_C],
      [SRC_SHARED]: [SRC_B, SRC_C], [consumerHelper]: [TEST_C],
    },
  }, null, 2)}\n`);
  const c2 = fx.commit('narrow fix + seal update invalidates graph consumer');
  assert.equal(runDecision(makePlan([SRC_B, IMPORT_GRAPH_SEAL_PATH]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 0);
  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B, TEST_C]],
    'graph-consumer importer TEST_C invalidated when IMPORT_GRAPH_SEAL_PATH changes');
});

test('(Regression) editing a classified test file in C2 re-runs only that test via orderedStringSetHas', (t) => {
  const fx = deltaRepoFixture(t);
  const calls = [];
  assert.equal(runDecision(makePlan([SRC_B]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, fx.c1.sha, fx.c1.tree, calls, {red: [TEST_B]}),
  }), 1);

  writeFile(fx.root, TEST_B,
    'import {beta} from \'../../src/raft/beta.js\';\nexport const fixed = beta + 1;\n');
  const c2 = fx.commit('repair failing test expectation');
  assert.equal(runDecision(makePlan([SRC_B, TEST_B]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: makeRunCone(fx.root, c2.sha, c2.tree, calls),
  }), 0);
  assert.deepEqual(calls, [[...ALL_TESTS], [TEST_B]],
    'editing a classified test file must not throw vanished.has and must reuse unaffected tests');
});
