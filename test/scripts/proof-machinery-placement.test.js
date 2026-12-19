// Predecessor placed-execution admission and fail-closed closure tests.
//
// Proves that `predecessorExecutionClosureIdentical` and `provePredecessor`
// admit placed execution ONLY when every file in the predecessor-derived
// execution/placement/reporting/preparation closure (plus `scripts/lab/`,
// `package.json`, `package-lock.json` and `.taprc`) has the exact same git
// `mode:type:oid` in `base` and `HEAD` on a clean candidate checkout, and fail
// closed to local `predecessorLeaf(directory)` on any 1-byte mutation, added
// lab file, dirty working tree, dynamic import or directory escape.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {parse as parseJavaScript} from 'espree';

import {
  SELECTION_PRECISE,
} from '../../scripts/checks/change-selection-constants.js';
import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {
  loadPredecessor,
  predecessorExecutionClosureIdentical,
  provePredecessor,
} from '../../scripts/checks/proof-machinery.js';
import {
  executionReportProblems,
} from '../../scripts/test-execution-report.js';
import {
  FAILING_TEST,
  PASSING_TEST,
  commitAll,
  testOf,
  writeFiles,
} from './push-gate-change-proof-fixture.js';

const UTF8 = 'utf8';
const IMPACT_CONTRACTS = 'test/shards/impact-contracts.json';
const DAILY_SELECTION = 'scripts/checks/daily-change-selection.js';
const LEAF_RUNNER = 'scripts/run-test-files.js';
const LAB_PROBE = 'scripts/lab/probe.js';
const PLACEMENT_TIMING = 'scripts/lab/placement-timing.js';
const THERMAL_GATE = 'scripts/checks/wait-for-thermal-headroom.js';
const CONTINUATION = 'scripts/test-execution-continuation.js';
const CHECKOUT_PREP = 'scripts/checks/proof-checkout-preparation.js';
const DEBT_INVENTORY = 'scripts/generate-global-owner-debt-inventory.js';
const DEBT_DEP_POLICY = 'scripts/global-owner-debt-inventory/dependency-policy.js';
const FILE_SIZE_RATCHET = 'scripts/checks/file-size-change-ratchet.js';
const MOVIELENS_FETCH = 'examples/service-data-affinity/download-movielens.js';
const MOVIE_RANKING = 'examples/service-data-affinity/movie-ranking.js';
const ESLINT_CONFIG = 'eslint.config.js';
const DEPENDENCY_POLICY = 'dependency-policy.json';
const FIXTURE_ROOTS = Object.freeze([
  DAILY_SELECTION,
  'scripts/select-change-tests.js',
  'scripts/run-classified-test-files.js',
  LEAF_RUNNER,
  LAB_PROBE,
  'scripts/lab/placement-worker.js',
  'scripts/lab/placement-execution-report-relay.js',
  'scripts/test-execution-report.js',
  CHECKOUT_PREP,
  DEBT_INVENTORY,
  FILE_SIZE_RATCHET,
  MOVIELENS_FETCH,
  ESLINT_CONFIG,
]);
const FIXED_CLOSURE_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  '.taprc',
  'dependency-cruiser.config.cjs',
  DEPENDENCY_POLICY,
]);
const TEMPLATE_EXTRA_FILES = Object.freeze({
  '.gitignore': 'test-output/\nnode_modules/\n',
  [IMPACT_CONTRACTS]: '{"contracts":[]}\n',
  [PASSING_TEST]: testOf('assert.equal(1, 1)'),
  [FAILING_TEST]: testOf('assert.equal(1, 2)'),
});

let cachedTemplate = null;

function collectRelativeImports(source, fromPath) {
  const ast = parseJavaScript(source, {ecmaVersion: 'latest', sourceType: 'module'});
  const targets = [];
  for (const node of ast.body) {
    if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' ||
        node.type === 'ExportAllDeclaration') && typeof node.source?.value === 'string') {
      const spec = node.source.value;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        targets.push(path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), spec)));
      }
    }
  }
  return targets;
}

function repoClosureFiles() {
  const files = new Set(FIXED_CLOSURE_FILES);
  const queue = [...FIXTURE_ROOTS];
  const visited = new Set();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const relative = queue[cursor];
    if (visited.has(relative)) continue;
    visited.add(relative);
    files.add(relative);
    if (!/\.[cm]?js$/u.test(relative)) continue;
    for (const target of collectRelativeImports(fs.readFileSync(relative, UTF8), relative)) {
      if (!visited.has(target)) queue.push(target);
    }
  }
  const listed = spawnGit(['ls-tree', '-r', '-z', '--name-only', 'HEAD', 'scripts/lab'],
    {encoding: UTF8});
  assert.equal(listed.status, 0, listed.stderr);
  for (const file of listed.stdout.split('\0').filter(Boolean)) files.add(file);
  return [...files].sort();
}

function initGitRepo(root) {
  for (const args of [
    ['init', '-q'],
    ['config', 'maintenance.auto', 'false'],
    ['config', 'gc.auto', '0'],
  ]) {
    const result = spawnGit(args, {cwd: root, encoding: UTF8});
    assert.equal(result.status, 0, result.stderr);
  }
}

function placementClosureTemplate() {
  if (cachedTemplate !== null) return cachedTemplate;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-machinery-placement-tpl-'));
  process.on('exit', () => fs.rmSync(root, {recursive: true, force: true}));
  initGitRepo(root);
  for (const file of repoClosureFiles()) {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.copyFileSync(file, dest);
  }
  writeFiles(root, TEMPLATE_EXTRA_FILES);
  const sha = commitAll(root, 'base');
  cachedTemplate = {root, sha};
  return cachedTemplate;
}

function createClosureFixture(t, {baseEdits = null, candidateEdits = {}, dirtyEdits = null} = {}) {
  const template = placementClosureTemplate();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-machinery-placement-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.cpSync(template.root, root, {recursive: true});
  fs.symlinkSync(fs.realpathSync('node_modules'), path.join(root, 'node_modules'));
  let baseSha = template.sha;
  if (baseEdits !== null) {
    writeFiles(root, baseEdits);
    baseSha = commitAll(root, 'base-override');
  }
  writeFiles(root, candidateEdits);
  const sha = commitAll(root, 'candidate');
  if (dirtyEdits !== null) writeFiles(root, dirtyEdits);
  return {root, baseSha, sha};
}

function appendOneByte(root, relativePath) {
  return `${fs.readFileSync(path.join(root, relativePath), UTF8)}\n`;
}

async function loadFixturePredecessor(t, {root, baseSha, changedPaths, selectedTests}) {
  const loaded = await loadPredecessor({root, base: baseSha, changedPaths, vanishedPaths: {}});
  t.after(() => loaded.predecessor?.remove());
  assert.equal(loaded.problem, undefined, loaded.problem);
  assert.notEqual(loaded.predecessor.report.executionReportProblems, executionReportProblems,
    'admission must use the extracted predecessor authority');
  return {
    ...loaded.predecessor,
    plan: () => ({
      kind: SELECTION_PRECISE,
      refusalCode: null,
      refusals: [],
      tests: selectedTests.map((file) => ({path: file})),
    }),
  };
}

function runPredecessorProof({predecessor, candidateTests, root, sha}) {
  const lines = [];
  const result = provePredecessor({
    predecessor,
    candidateTests,
    checkoutRoot: root,
    reportRoot: root,
    sha,
    write: (line) => lines.push(line),
  });
  return {...result, output: lines.join('')};
}

test('positive: non-execution proof-machinery edits admit placed predecessor execution while preserving predecessor selection and admission', async (t) => {
  for (const [label, changedPath, makeEdit] of [
    ['curated impact-contracts.json', IMPACT_CONTRACTS,
      () => '{"contracts":[],"updated":true}\n'],
    ['selection module daily-change-selection.js', DAILY_SELECTION,
      (root) => appendOneByte(root, DAILY_SELECTION)],
  ]) {
    const template = placementClosureTemplate();
    const {root, baseSha, sha} = createClosureFixture(t, {
      candidateEdits: {[changedPath]: makeEdit(template.root)},
    });
    const predecessor = await loadFixturePredecessor(t, {
      root,
      baseSha,
      changedPaths: [changedPath],
      selectedTests: [PASSING_TEST],
    });
    const closure = predecessorExecutionClosureIdentical({
      directory: predecessor.directory,
      root,
      base: baseSha,
      sha,
    });
    assert.deepEqual(closure, {identical: true}, `${label}: closure must be identical`);

    const placedCalls = [];
    const admitted = runPredecessorProof({
      predecessor: {
        ...predecessor,
        runPlacedFiles: (files, options) => {
          placedCalls.push({files, root: options.root});
          return predecessor.runPlacedFiles(files, options);
        },
      },
      // Candidate selects nothing; predecessor's plan still mandates PASSING_TEST.
      candidateTests: [],
      root,
      sha,
    });
    assert.equal(admitted.status, 0, `${label}: ${admitted.output}`);
    assert.deepEqual(admitted.tests, [PASSING_TEST],
      `${label}: predecessor selection must drive the executed union`);
    assert.deepEqual(placedCalls, [{files: [PASSING_TEST], root}],
      `${label}: placed runner path must execute when closure is identical`);
    assert.match(admitted.output,
      new RegExp(`predecessor placement active: execution closure identical to ${baseSha}`, 'u'));
    assert.match(admitted.output,
      new RegExp(`predecessor admitted the execution of 1 test\\(s\\) at ${sha}`, 'u'));

    // Predecessor admission still rejects a failing test executed via the placed runner.
    const failingPredecessor = {
      ...predecessor,
      plan: () => ({
        kind: SELECTION_PRECISE,
        refusalCode: null,
        refusals: [],
        tests: [{path: FAILING_TEST}],
      }),
    };
    const rejected = runPredecessorProof({
      predecessor: failingPredecessor,
      candidateTests: [],
      root,
      sha,
    });
    assert.equal(rejected.status, 1, `${label}: failing test must be refused`);
    assert.match(rejected.output, /does not admit the execution: \S+ .*fails\.test\.js/u);
  }
});

test('negative control 1: 1-byte leaf runner mutation refuses placement and executes base predecessorLeaf', async (t) => {
  const template = placementClosureTemplate();
  const {root, baseSha, sha} = createClosureFixture(t, {
    candidateEdits: {[LEAF_RUNNER]: appendOneByte(template.root, LEAF_RUNNER)},
  });
  const predecessor = await loadFixturePredecessor(t, {
    root,
    baseSha,
    changedPaths: [LEAF_RUNNER],
    selectedTests: [PASSING_TEST],
  });
  const closure = predecessorExecutionClosureIdentical({
    directory: predecessor.directory,
    root,
    base: baseSha,
    sha,
  });
  assert.deepEqual(closure, {identical: false, reason: `closure-changed: ${LEAF_RUNNER}`});

  const proved = runPredecessorProof({
    predecessor: {
      ...predecessor,
      runPlacedFiles: () => assert.fail('leaf runner mutation must refuse placement'),
    },
    candidateTests: [],
    root,
    sha,
  });
  assert.equal(proved.status, 0, proved.output);
  assert.match(proved.output,
    /predecessor execution closure changed; staying local \(closure-changed: scripts\/run-test-files\.js\)/u);
  assert.match(proved.output, /predecessor admitted the execution of 1 test\(s\)/u);

  // Hostile candidate leaf runner must never execute when staying local on base leaf.
  const hostile = createClosureFixture(t, {
    candidateEdits: {[LEAF_RUNNER]: 'process.exit(99);\n'},
  });
  const hostilePredecessor = await loadFixturePredecessor(t, {
    root: hostile.root,
    baseSha: hostile.baseSha,
    changedPaths: [LEAF_RUNNER],
    selectedTests: [PASSING_TEST],
  });
  const hostileProved = runPredecessorProof({
    predecessor: {
      ...hostilePredecessor,
      runPlacedFiles: () => assert.fail('hostile leaf runner must refuse placement'),
    },
    candidateTests: [],
    root: hostile.root,
    sha: hostile.sha,
  });
  assert.equal(hostileProved.status, 0, hostileProved.output);
});

test('negative control 2: 1-byte lab placement mutation, added scripts/lab file, or .taprc edit refuses placement', async (t) => {
  const template = placementClosureTemplate();
  const addedLab = 'scripts/lab/added-placement-hook.js';
  for (const [label, changedPath, candidateEdits] of [
    ['1-byte probe.js mutation', LAB_PROBE,
      {[LAB_PROBE]: appendOneByte(template.root, LAB_PROBE)}],
    ['added file under scripts/lab/', addedLab,
      {[addedLab]: 'export const injected = true;\n'}],
    ['1-byte .taprc mutation', '.taprc',
      {'.taprc': appendOneByte(template.root, '.taprc')}],
  ]) {
    const {root, baseSha, sha} = createClosureFixture(t, {candidateEdits});
    const predecessor = await loadFixturePredecessor(t, {
      root,
      baseSha,
      changedPaths: [changedPath],
      selectedTests: [PASSING_TEST],
    });
    const closure = predecessorExecutionClosureIdentical({
      directory: predecessor.directory,
      root,
      base: baseSha,
      sha,
    });
    assert.deepEqual(closure, {identical: false, reason: `closure-changed: ${changedPath}`}, label);

    const proved = runPredecessorProof({
      predecessor: {
        ...predecessor,
        runPlacedFiles: () => assert.fail(`${label}: must refuse placement`),
      },
      candidateTests: [],
      root,
      sha,
    });
    assert.equal(proved.status, 0, `${label}: ${proved.output}`);
    assert.match(proved.output, /predecessor execution closure changed; staying local/u, label);
    assert.match(proved.output, /predecessor admitted the execution of 1 test\(s\)/u, label);
  }
});

async function assertClosureMutationRefusesPlacement(
  t, template, {label, targetPath, changedPaths = [IMPACT_CONTRACTS], assertAdmitted = true},
) {
  const {root, baseSha, sha} = createClosureFixture(t, {
    candidateEdits: {[targetPath]: appendOneByte(template.root, targetPath)},
  });
  const predecessor = await loadFixturePredecessor(t, {
    root,
    baseSha,
    changedPaths,
    selectedTests: [PASSING_TEST],
  });
  const closure = predecessorExecutionClosureIdentical({
    directory: predecessor.directory,
    root,
    base: baseSha,
    sha,
  });
  assert.deepEqual(closure, {identical: false, reason: `closure-changed: ${targetPath}`}, label);

  const proved = runPredecessorProof({
    predecessor: {
      ...predecessor,
      runPlacedFiles: () => assert.fail(`${label}: must refuse placement`),
    },
    candidateTests: [],
    root,
    sha,
  });
  assert.equal(proved.status, 0, `${label}: ${proved.output}`);
  assert.ok(
    proved.output.includes(
      `predecessor execution closure changed; staying local (closure-changed: ${targetPath})`,
    ),
    `${label}: ${proved.output}`,
  );
  if (assertAdmitted) {
    assert.match(proved.output, /predecessor admitted the execution of 1 test\(s\)/u, label);
  }
}

test('negative control 3: 1-byte transitive import mutation (direct, 2-hop, re-export and literal dynamic import) refuses placement', async (t) => {
  const template = placementClosureTemplate();
  for (const [label, targetPath] of [
    ['1-hop multi-line import (wait-for-thermal-headroom.js)', THERMAL_GATE],
    ['2-hop transitive import (test-execution-continuation.js)', CONTINUATION],
  ]) {
    await assertClosureMutationRefusesPlacement(t, template, {
      label, targetPath, changedPaths: [targetPath], assertAdmitted: false,
    });
  }

  // Re-export and literal dynamic import edges in base are followed into the closure.
  const reexportTarget = 'scripts/checks/reexported-closure-leaf.js';
  const dynTarget = 'scripts/checks/literal-dynamic-closure-leaf.js';
  const basePrep = `${fs.readFileSync(path.join(template.root, CHECKOUT_PREP), UTF8)}\n` +
    'export {\n  reexportedFlag,\n} from \'./reexported-closure-leaf.js\';\n' +
    'export async function loadLiteralLeaf() { return import(\'./literal-dynamic-closure-leaf.js\'); }\n';
  const baseEdits = {
    [CHECKOUT_PREP]: basePrep,
    [reexportTarget]: 'export const reexportedFlag = true;\n',
    [dynTarget]: 'export const dynamicFlag = true;\n',
  };
  for (const [label, mutatedPath, mutatedBody] of [
    ['re-export target 1-byte mutation', reexportTarget, 'export const reexportedFlag = true;\n\n'],
    ['literal dynamic import target 1-byte mutation', dynTarget, 'export const dynamicFlag = true;\n\n'],
  ]) {
    const {root, baseSha, sha} = createClosureFixture(t, {
      baseEdits,
      candidateEdits: {[mutatedPath]: mutatedBody},
    });
    const predecessor = await loadFixturePredecessor(t, {
      root,
      baseSha,
      changedPaths: [IMPACT_CONTRACTS],
      selectedTests: [PASSING_TEST],
    });
    const closure = predecessorExecutionClosureIdentical({
      directory: predecessor.directory,
      root,
      base: baseSha,
      sha,
    });
    assert.deepEqual(closure, {identical: false, reason: `closure-changed: ${mutatedPath}`}, label);
  }
});

test('negative control 4: dirty working tree refuses placement even when base and HEAD closure OIDs are identical', async (t) => {
  const template = placementClosureTemplate();
  const {root, baseSha, sha} = createClosureFixture(t, {
    candidateEdits: {[IMPACT_CONTRACTS]: '{"contracts":[],"dirtyCase":true}\n'},
    dirtyEdits: {[PASSING_TEST]: appendOneByte(template.root, PASSING_TEST)},
  });
  const predecessor = await loadFixturePredecessor(t, {
    root,
    baseSha,
    changedPaths: [IMPACT_CONTRACTS],
    selectedTests: [PASSING_TEST],
  });
  const closure = predecessorExecutionClosureIdentical({
    directory: predecessor.directory,
    root,
    base: baseSha,
    sha,
  });
  assert.deepEqual(closure, {identical: true},
    'committed tree closure matches even though the working tree is dirty');

  const proved = runPredecessorProof({
    predecessor: {
      ...predecessor,
      runPlacedFiles: () => assert.fail('dirty checkout must refuse placement'),
    },
    candidateTests: [],
    root,
    sha,
  });
  assert.equal(proved.status, 1, proved.output);
  assert.match(proved.output, /predecessor placement refused; staying local/u);
  assert.match(proved.output, /execution-report-candidate-not-clean/u);
});

test('negative control 5: non-literal dynamic import, require, and directory escape in base closure fail closed', async (t) => {
  const template = placementClosureTemplate();
  const basePrep = fs.readFileSync(path.join(template.root, CHECKOUT_PREP), UTF8);

  // Non-literal dynamic import(variable) fails closed and keeps provePredecessor local.
  const dynamicFixture = createClosureFixture(t, {
    baseEdits: {
      [CHECKOUT_PREP]: `${basePrep}\nexport async function dyn(target) { return import(target); }\n`,
    },
    candidateEdits: {[IMPACT_CONTRACTS]: '{"contracts":[],"dyn":true}\n'},
  });
  const predecessor = await loadFixturePredecessor(t, {
    root: dynamicFixture.root,
    baseSha: dynamicFixture.baseSha,
    changedPaths: [IMPACT_CONTRACTS],
    selectedTests: [PASSING_TEST],
  });
  const dynamicClosure = predecessorExecutionClosureIdentical({
    directory: predecessor.directory,
    root: dynamicFixture.root,
    base: dynamicFixture.baseSha,
    sha: dynamicFixture.sha,
  });
  assert.deepEqual(dynamicClosure, {
    identical: false,
    reason: `dynamic-import: ${CHECKOUT_PREP}`,
  });

  const proved = runPredecessorProof({
    predecessor: {
      ...predecessor,
      runPlacedFiles: () => assert.fail('non-literal dynamic import must refuse placement'),
    },
    candidateTests: [],
    root: dynamicFixture.root,
    sha: dynamicFixture.sha,
  });
  assert.equal(proved.status, 0, proved.output);
  assert.match(proved.output,
    /predecessor execution closure changed; staying local \(dynamic-import: scripts\/checks\/proof-checkout-preparation\.js\)/u);

  // Relative escape outside directory, MemberExpression loaders, and non-resolve-only
  // createRequire all fail closed (NB1).
  for (const [label, extraLine, expectedReason] of [
    ['relative path escaping directory',
      'export async function esc() { return import(\'../../../outside.js\'); }\n',
      `outside-directory: ${CHECKOUT_PREP}`],
    ['createRequire direct return',
      'export function req(createRequire) { return createRequire(import.meta.url); }\n',
      `dynamic-require: ${CHECKOUT_PREP}`],
    ['MemberExpression mod.createRequire',
      'export function req(mod) { return mod.createRequire(import.meta.url); }\n',
      `dynamic-require: ${CHECKOUT_PREP}`],
    ['computed MemberExpression mod[\'createRequire\']',
      'export function req(mod) { return mod[\'createRequire\'](import.meta.url); }\n',
      `dynamic-require: ${CHECKOUT_PREP}`],
    ['MemberExpression mod.require',
      'export function req(mod) { return mod.require(\'./x.js\'); }\n',
      `dynamic-require: ${CHECKOUT_PREP}`],
    ['const createRequire invoked as loader',
      'export function req(createRequire) { const r = createRequire(import.meta.url); return r(\'./x.js\'); }\n',
      `dynamic-require: ${CHECKOUT_PREP}`],
  ]) {
    const fixture = createClosureFixture(t, {
      baseEdits: {[CHECKOUT_PREP]: `${basePrep}\n${extraLine}`},
      candidateEdits: {[IMPACT_CONTRACTS]: `{"contracts":[],"case":${JSON.stringify(label)}}\n`},
    });
    const loaded = await loadFixturePredecessor(t, {
      root: fixture.root,
      baseSha: fixture.baseSha,
      changedPaths: [IMPACT_CONTRACTS],
      selectedTests: [PASSING_TEST],
    });
    const result = predecessorExecutionClosureIdentical({
      directory: loaded.directory,
      root: fixture.root,
      base: fixture.baseSha,
      sha: fixture.sha,
    });
    assert.deepEqual(result, {identical: false, reason: expectedReason}, label);
  }
});

test('negative control 6 (B1): 1-byte mutation in checkout-preparation generator, its transitive closure, eslint.config.js or dependency-policy.json refuses placement', async (t) => {
  const template = placementClosureTemplate();
  for (const [label, targetPath] of [
    ['generator entrypoint (generate-global-owner-debt-inventory.js)', DEBT_INVENTORY],
    ['generator transitive import (dependency-policy.js)', DEBT_DEP_POLICY],
    ['generator const-bound dynamic import (file-size-change-ratchet.js)', FILE_SIZE_RATCHET],
    ['generator fileURL dynamic import target (eslint.config.js)', ESLINT_CONFIG],
    ['generator input authority (dependency-policy.json)', DEPENDENCY_POLICY],
  ]) {
    await assertClosureMutationRefusesPlacement(t, template, {label, targetPath});
  }

  // Dynamic producer discovery: a new producer declared in base's proof-checkout-preparation.js
  // is automatically added to the closure, and a non-literal producer fails closed.
  const basePrep = fs.readFileSync(path.join(template.root, CHECKOUT_PREP), UTF8);
  const extraProducer = 'scripts/checks/extra-prep-producer.js';
  const dynamicAdded = createClosureFixture(t, {
    baseEdits: {
      [CHECKOUT_PREP]: `${basePrep}\nconst EXTRA_GEN = {producer: '${extraProducer}'};\nexport {EXTRA_GEN};\n`,
      [extraProducer]: 'export const ok = true;\n',
    },
    candidateEdits: {[extraProducer]: 'export const ok = true;\n\n'},
  });
  const addedPred = await loadFixturePredecessor(t, {
    root: dynamicAdded.root,
    baseSha: dynamicAdded.baseSha,
    changedPaths: [IMPACT_CONTRACTS],
    selectedTests: [PASSING_TEST],
  });
  assert.deepEqual(predecessorExecutionClosureIdentical({
    directory: addedPred.directory,
    root: dynamicAdded.root,
    base: dynamicAdded.baseSha,
    sha: dynamicAdded.sha,
  }), {identical: false, reason: `closure-changed: ${extraProducer}`});

  const nonLiteralProducer = createClosureFixture(t, {
    baseEdits: {
      [CHECKOUT_PREP]: `${basePrep}\nexport function gen(p) { return {producer: p}; }\n`,
    },
    candidateEdits: {[IMPACT_CONTRACTS]: '{"contracts":[],"nonLiteralProducer":true}\n'},
  });
  const nonLiteralPred = await loadFixturePredecessor(t, {
    root: nonLiteralProducer.root,
    baseSha: nonLiteralProducer.baseSha,
    changedPaths: [IMPACT_CONTRACTS],
    selectedTests: [PASSING_TEST],
  });
  assert.deepEqual(predecessorExecutionClosureIdentical({
    directory: nonLiteralPred.directory,
    root: nonLiteralProducer.root,
    base: nonLiteralProducer.baseSha,
    sha: nonLiteralProducer.sha,
  }), {identical: false, reason: `dynamic-import: ${CHECKOUT_PREP}`});
});

test('negative control 7 (B2): 1-byte mutation in download-movielens.js or movie-ranking.js refuses placement and stays local', async (t) => {
  const template = placementClosureTemplate();
  for (const [label, targetPath] of [
    ['dataset fetcher (download-movielens.js)', MOVIELENS_FETCH],
    ['dataset fetcher import (movie-ranking.js)', MOVIE_RANKING],
  ]) {
    await assertClosureMutationRefusesPlacement(t, template, {label, targetPath});
  }
});

test('negative control 8: isolated 1-byte placement-timing.js mutation when imported by probe.js refuses placement', async (t) => {
  const template = placementClosureTemplate();
  const probeImports = collectRelativeImports(
    fs.readFileSync(path.join(template.root, LAB_PROBE), UTF8),
    LAB_PROBE,
  );
  assert.ok(
    probeImports.includes(PLACEMENT_TIMING),
    `${LAB_PROBE} must import ${PLACEMENT_TIMING} in the shared placement closure fixture`,
  );
  await assertClosureMutationRefusesPlacement(t, template, {
    label: 'isolated 1-byte placement-timing.js mutation',
    targetPath: PLACEMENT_TIMING,
    changedPaths: [PLACEMENT_TIMING],
  });
});

test('real repository HEAD vs HEAD satisfies predecessorExecutionClosureIdentical with full B1+B2+NB1 closure', async (t) => {
  const head = spawnGit(['rev-parse', 'HEAD'], {encoding: UTF8}).stdout.trim();
  const loaded = await loadPredecessor({
    root: process.cwd(),
    base: head,
    changedPaths: [],
    vanishedPaths: {},
    allocateDirectory: () => fs.mkdtempSync(path.join(os.tmpdir(), 'proof-machinery-head-')),
  });
  t.after(() => loaded.predecessor?.remove());
  assert.equal(loaded.problem, undefined, loaded.problem);
  const result = predecessorExecutionClosureIdentical({
    directory: loaded.predecessor.directory,
    root: process.cwd(),
    base: head,
    sha: head,
  });
  assert.deepEqual(result, {identical: true});
});
