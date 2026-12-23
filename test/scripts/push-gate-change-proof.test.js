// The push gate's test stage decides between the change proof and the whole
// corpus as a pure function of the plan, and the gate is wired to that
// decision: the post-push manifest ends in it, the hook feeds it the remote
// base, and the corpus ratchets no longer materialise a second worktree.

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  PROOF_MACHINERY_RULES,
  PROOF_MODE,
  PUSH_FULL_CORPUS_ENV,
  RANGE_SOURCE,
  REFUSAL_RELEASE_PROOF_REQUIRED,
  REFUSAL_UNKNOWN_SCOPE,
  SELECTION_PRECISE,
  SELECTION_REFUSED,
  SELECTION_WIDENED,
} from '../../scripts/checks/change-selection-constants.js';
import {
  decidePushProof,
  recordCorpusProof,
  renderDecision,
  runClassifiedCone,
  runDecision,
  runFullCorpus,
} from '../../scripts/checks/push-gate-change-proof.js';
import {
  loadPredecessor, predecessorIn, proofMachineryChanges, retainedObligations,
} from '../../scripts/checks/proof-machinery.js';
import {
  OBSERVATION_KIND_FILE,
  SUBSYSTEM_MANIFEST_PATH,
} from '../../scripts/checks/test-subsystem-classification-constants.js';
import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {loadSealedImporters} from '../../scripts/checks/helper-import-closure.js';
import {CORPUS_FULL_PROOF} from '../../scripts/proof-authority.js';
import {
  buildExecutionReport, executionReportProblems,
} from '../../scripts/test-execution-report.js';
import {
  FAILING_TEST, FIXTURE_FILES, PASSING_TEST, candidateCheckout, commitAll,
  corpusCandidateCheckout, emitPassingSections, testOf, writeFiles,
} from './push-gate-change-proof-fixture.js';

const UTF8 = 'utf8';
const CORPUS_SIZE = 2000;
const PROVED_SHA = 'c'.repeat(40);
const SPINE_COUNT = 32;
const CHANGE_PROOF_SCRIPT = 'scripts/checks/push-gate-change-proof.js';
const POSTPUSH_MANIFEST =
  'test/manifests/project-hardening-proof-postpush-manifest.json';
const PRE_PUSH_HOOK = '.githooks/pre-push';
const ORDINARY_SOURCE = 'src/cli/admin-cli-render-methods.js';
const ENV_UNSET = Object.freeze({});
// One real file per proof-machinery rule, so a rule can never match nothing.
const MACHINERY_FILES = Object.freeze([
  'test/shards/safety-spine.json', 'test/shards/impact-contracts.json',
  'test/manifests/project-hardening-proof-postpush-manifest.json',
  'test/manifests/project-hardening-proof-release-tail-manifest.json',
  'scripts/run-test-files.js', 'scripts/run-classified-test-files.js',
  'scripts/lab/harnessd.js', 'scripts/lab/probe.js',
  'scripts/lab/process.js', 'scripts/lab/state.js',
  'scripts/lab/placement-scheduler.js', 'scripts/lab/placement-timing.js',
  'scripts/plan-test-lane.js', 'scripts/select-change-tests.js',
  'scripts/check-subsystem.js', 'scripts/checks/change-selection.js',
  'scripts/checks/change-selection-cli.js', 'scripts/checks/change-selection-constants.js',
  'scripts/checks/change-selection-runtime-coverage.js', 'scripts/checks/daily-change-selection.js',
  'scripts/checks/changed-paths.js', 'scripts/checks/change-proof-string-collections.js',
  'scripts/checks/helper-import-closure.js', 'scripts/checks/impact-contract-registry.js',
  'src/boot/node-runtime-support.js',
  'src/utils/canonical-json-data.js', 'scripts/checks/push-gate-change-proof.js',
  'scripts/checks/push-gate-plan-summary.js', 'scripts/checks/push-gate-selection-summary.js',
  'scripts/checks/proof-machinery.js', 'scripts/checks/test-primary-classification.js',
  'scripts/checks/impact-proof-cone-constants.js', 'scripts/checks/test-timeout-declarations.js',
  'scripts/generate-test-subsystem-classes.js', 'scripts/generate-integration-metadata.js',
  'scripts/run-project-hardening-acceptance.js',
  'scripts/checks/acceptance-proof-manifest-runner.js',
  '.githooks/pre-push', 'scripts/proof-authority.js',
  'scripts/publish-head.js', 'scripts/run-release-proof.js',
  'scripts/release-proof-identity.js', 'scripts/incremental-release-proof.js',
  'scripts/committed-change-selection.js', 'scripts/action-authority.js',
  'scripts/checks/push-gate-corpus-worktree.js', 'scripts/metric-report-constants.js',
  '.github/workflows/ci.yml', 'vendor/raft-rs-wasm/artifact-digest.json',
  '.taprc',
]);
// Generated state travels with ordinary changes: the seal with every JS edit,
// the census manifests with every changed test. Neither is proof machinery.
const ORDINARY_FILES = Object.freeze([
  ORDINARY_SOURCE,
  'test/shards/impact-graph-seal.json',
  'test/shards/subsystem-classes.json',
  'test/shards/primary-classes.json',
  'test/shards/resource-classes.json',
  'test/shards/impact-coverage.json',
  // The selector owns package semantics; the gate carries no second authority.
  'package.json',
  'package-lock.json',
  'src/raft/raft-rs-binding-owner.js',
  'test/raft/log.test.js',
  'test/distributed/run-runtime-helpers.js',
  'scripts/nightly-lab-admission.js',
  'scripts/check-duplication.js',
  'scripts/solve/evidence-store.js',
  'scripts/checks/release-preflight.js',
  'scripts/solve.js',
  'docs/development/solver-runbook.md',
  'test/bootstrap/api-fixtures.js',
]);

function planOf(overrides = {}) {
  const selectedCount = 271;
  const tests = [];
  for (let index = 0; index < SPINE_COUNT + selectedCount; index += 1) {
    tests.push({path: `test/x/${index}.test.js`, reasons: ['r']});
  }
  return {
    kind: SELECTION_WIDENED,
    refusalCode: null,
    refusals: [],
    changedPaths: [ORDINARY_SOURCE],
    spineCount: SPINE_COUNT,
    selectedCount,
    tests,
    ...overrides,
  };
}

function decide(overrides = {}, env = ENV_UNSET,
  rangeSource = RANGE_SOURCE.ENVIRONMENT) {
  return decidePushProof({
    plan: planOf(overrides), rangeSource, env,
  });
}

test('an ordinary source change runs the change proof', () => {
  assert.deepEqual(decide(), {mode: PROOF_MODE.CHANGE_PROOF, reasons: []});
  assert.equal(decide({kind: SELECTION_PRECISE, changedPaths: ['docs/x.md']})
    .mode, PROOF_MODE.CHANGE_PROOF);
});

test('the operator can ask for the whole corpus', () => {
  const decision = decide({}, {[PUSH_FULL_CORPUS_ENV]: '1'});
  assert.equal(decision.mode, PROOF_MODE.FULL_CORPUS);
  assert.match(decision.reasons[0], new RegExp(PUSH_FULL_CORPUS_ENV));
});

test('unknown impact refuses integration even when an operator requests the corpus', () => {
  const change = {kind: SELECTION_REFUSED, refusalCode: REFUSAL_UNKNOWN_SCOPE,
    refusals: ['SAFE TEST SCOPE UNKNOWN'], selectedCount: 0};
  for (const env of [{}, {[PUSH_FULL_CORPUS_ENV]: '1'}]) {
    const decision = decide(change, env);
    assert.equal(decision.mode, PROOF_MODE.REFUSED);
    assert.ok(decision.reasons.includes(`selection refused: ${REFUSAL_UNKNOWN_SCOPE}`));
    const forbidden = () => assert.fail('refused scope cannot execute or publish');
    const status = runDecision(planOf(change), decision, {head: () => PROVED_SHA,
      runFull: forbidden, runDuplication: forbidden, runCone: forbidden, writeScope: forbidden});
    assert.equal(status, 1);
  }
});

test('proofMachineryChanges classifies the selection machinery, runner, curated state and hook while Tier 1 daily push stays bounded unless opted in', () => {
  for (const file of MACHINERY_FILES) {
    assert.ok(fs.existsSync(file), `${file} is a real file`);
    assert.equal(proofMachineryChanges([file]).length, 1,
      `${file} is named by exactly one rule`);
    assert.equal(decide({changedPaths: [ORDINARY_SOURCE, file]}).mode,
      PROOF_MODE.CHANGE_PROOF,
      `Tier 1 daily push stays bounded for ${file} without explicit opt-in`);
    assert.equal(
      decide({changedPaths: [ORDINARY_SOURCE, file]}, {[PUSH_FULL_CORPUS_ENV]: '1'}).mode,
      PROOF_MODE.FULL_CORPUS);
  }
  for (const file of ORDINARY_FILES) {
    assert.deepEqual(proofMachineryChanges([file]), [], `${file} is ordinary`);
  }
  const hitRules = new Set(proofMachineryChanges([...MACHINERY_FILES])
    .map((reason) => reason.split(':')[0]));
  for (const rule of PROOF_MACHINERY_RULES) {
    assert.ok(hitRules.has(`changed ${rule.id}`),
      `rule ${rule.id} matches a real file`);
  }
});

test('gate-closure placement relay stays proof machinery while non-closure nightly, harness and raft JS files do not', () => {
  assert.equal(
    proofMachineryChanges(['scripts/lab/placement-execution-report-relay.js']).length,
    1);
  for (const [rule, file] of [
    ['test-placement', 'scripts/lab/placement-scheduler.js'],
    ['test-placement', 'scripts/lab/placement-timing.js'],
    ['selection-machinery', 'scripts/checks/push-gate-plan-summary.js'],
    ['selection-machinery', 'scripts/checks/push-gate-selection-summary.js'],
  ]) {
    assert.deepEqual(proofMachineryChanges([file]), [`changed ${rule}: ${file}`]);
  }
  assert.equal(
    proofMachineryChanges(['vendor/raft-rs-wasm/artifact-digest.json']).length,
    1);
  for (const owner of [
    'scripts/nightly-lab-admission.js',
    'scripts/nightly-lab-observation.js',
    'scripts/lab/nightly-worker-config.js',
    'scripts/lab/nightly-execution.js',
    'scripts/lab/nightly-guest.js',
    'scripts/lab/nightly-source.js',
    'scripts/lab/nightly-thermal.js',
    'scripts/lab/nightly-worker.js',
    'scripts/checks/nightly-static-models.js',
    'scripts/checks/nightly-verifier-modules.js',
    'scripts/checks/nightly-physical.js',
    'scripts/checks/local-corpus-observation.js',
    'scripts/check-duplication.js',
    'src/utils/certification-evidence-record.js',
    'src/raft/raft-rs-binding-owner.js',
    'test/distributed/scenarios/public-path-baseline-helpers.js',
    'test/distributed/harness/scenario-certification.js',
    'test/distributed/run-runtime-helpers.js',
    'scripts/solve/nightly-admission-status.js',
    'scripts/solve/nightly-evidence.js',
    'scripts/solve/nightly-corpus-proof.js',
    'scripts/solve/evidence-store.js',
    'scripts/lab/systemd/lagrange-nightly-observe@.service',
    'scripts/lab/systemd/lagrange-nightly-dispatch.service',
    'scripts/lab/systemd/lagrange-nightly-admission.timer',
    'scripts/lab/systemd/lagrange-nightly-evidence@.service',
    'scripts/lab/systemd/lagrange-nightly-proof@.service',
    'scripts/lab/systemd/lagrange-nightly-report@.service',
  ]) {
    assert.deepEqual(proofMachineryChanges([owner]), [],
      `${owner} is outside gate closure`);
    assert.equal(decide({changedPaths: [owner]}).mode, PROOF_MODE.CHANGE_PROOF,
      `${owner} is outside gate closure and should prove via its change cone`);
  }
});

const QUIET_LOAD = () => ({outcome: 'ok'});

test('a complete known plan runs in full even when it covers most of the corpus', (t) => {
  const tests = Array.from({length: CORPUS_SIZE - 1}, (_, index) =>
    ({path: `test/x/${index}.test.js`, reasons: ['subsystem']}));
  const plan = planOf({tests, selectedCount: tests.length - SPINE_COUNT});
  const decision = decidePushProof({plan, rangeSource: RANGE_SOURCE.PUBLICATION, env: {}});
  assert.deepEqual(decision, {mode: PROOF_MODE.CHANGE_PROOF, reasons: []});
  const fx = candidateCheckout(t);
  const status = runDecision(plan, decision, {
    head: () => fx.sha,
    checkoutRoot: fx.root,
    reportRoot: fx.root,
    waitForLoad: QUIET_LOAD,
    runDuplication: () => assert.fail('known source changes defer duplication'),
    runFull: () => assert.fail('known breadth alone must never start the full corpus'),
    runCone: (files, opts) => {
      assert.deepEqual(files, tests.map((entry) => entry.path));
      return emitPassingSections(files, opts, fx.root);
    },
    record: () => assert.fail('integration does not record corpus qualification'),
    writeScope: (scope) => assert.equal(scope.fullCorpus, false),
  });
  assert.equal(status, 0);
});

test('changes to the duplication contract retain a blocking whole-tree scan', () => {
  const readyPredecessor = {
    base: PROVED_SHA, plan: () => ({refusals: [], tests: [], runLiveE2e: false}),
    planTestPaths: () => [], retained: {required: [], outstanding: []},
  };
  for (const {change, predecessor} of [
    {change: {changedPaths: ['scripts/check-duplication.js']}},
    {change: {changedPaths: ['scripts/metric-report-provenance.js']}, predecessor: readyPredecessor},
    {change: {changedPaths: ['package.json']}}, {change: {changedPaths: ['package-lock.json']}},
  ]) {
    const plan = planOf(change);
    const decision = decidePushProof({plan, rangeSource: RANGE_SOURCE.PUBLICATION, env: {}});
    let scans = 0;
    const status = runDecision(plan, decision, {
      ...(predecessor ? {predecessor, prepare: () => ({refusals: []})} : {}),
      runDuplication: () => (scans += 1, 7),
      runCone: () => assert.fail('a failed duplication scan stops the gate'),
      runFull: () => assert.fail('a failed duplication scan stops the gate'),
      writeScope: () => assert.fail('a failed scan proves no qualification'),
    });
    assert.equal(scans, 1);
    assert.equal(status, 7);
  }
});

test('a working-tree proof range stays bounded in Tier 1 daily mode unless operator requests full corpus', () => {
  assert.equal(decide({}, ENV_UNSET, RANGE_SOURCE.WORKTREE).mode,
    PROOF_MODE.CHANGE_PROOF);
  assert.equal(decide({}, {[PUSH_FULL_CORPUS_ENV]: '1'}, RANGE_SOURCE.WORKTREE).mode,
    PROOF_MODE.FULL_CORPUS);
  assert.equal(decide({}, ENV_UNSET, RANGE_SOURCE.PUBLICATION).mode,
    PROOF_MODE.CHANGE_PROOF);
});

test('the gate is wired to the decision', () => {
  const manifest = JSON.parse(fs.readFileSync(POSTPUSH_MANIFEST, UTF8));
  const last = manifest.commands[manifest.commands.length - 1];
  assert.equal(last.executable, 'node');
  assert.deepEqual(last.argv, [CHANGE_PROOF_SCRIPT],
    'the post-push manifest ends in the change proof');
  for (const command of manifest.commands) {
    for (const argument of command.argv) {
      assert.doesNotMatch(argument, /^test:(fast|all)$/u,
        `${command.id} must not run a corpus script unconditionally`);
    }
  }
  const hook = fs.readFileSync(PRE_PUSH_HOOK, UTF8);
  assert.match(hook, /export LAGRANGE_CHECK_BASE="\$\{MAIN_REMOTE_SHA\}"/u,
    'the hook feeds the remote sha of main as the proof base');
  assert.match(hook, /push-gate-corpus-worktree\.js --integration-prerequisites/u,
    'inside the exact-HEAD worktree the ratchets run in place');
  assert.match(hook, /test:gate:postpush/u);
});

test('the stage explains its decision without running a test and rejects invalid CLI flags fail-closed', () => {
  const result = spawnSync(process.execPath, [CHANGE_PROOF_SCRIPT, '--explain'],
    {encoding: UTF8, env: {...process.env, LAGRANGE_CHECK_BASE: 'HEAD'}});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /proof range: HEAD \(environment\)/u);
  assert.match(result.stdout, /test stage: (change-proof|full-corpus)/u);
  const byFlag = spawnSync(process.execPath, [CHANGE_PROOF_SCRIPT, '--base', 'HEAD', '--explain'],
    {encoding: UTF8, env: {...process.env, LAGRANGE_CHECK_BASE: ''}});
  assert.equal(byFlag.status, 0, byFlag.stderr);
  assert.match(byFlag.stdout, /proof range: HEAD \(flag\)/u);
  const help = spawnSync(process.execPath, [CHANGE_PROOF_SCRIPT, '--help'], {encoding: UTF8});
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--plan-summary/u);
  for (const invalid of [
    ['--dry-run'], ['--plan-summry'], ['--base'], ['--base', '--plan-summary'],
    ['--base='], ['--plan-summary=true'], ['--plan-summary', '--plan-json'],
    ['--plan-summary', '--explain'], ['test/foo.test.js'],
  ]) {
    const refused = spawnSync(process.execPath, [CHANGE_PROOF_SCRIPT, ...invalid],
      {encoding: UTF8});
    assert.equal(refused.status, 1, `expected exit 1 for ${invalid.join(' ')}`);
  }
});

test('the stage prints the witness count and each plan explanation line, and nothing extra when there are none', () => {
  const range = {base: 'main', source: RANGE_SOURCE.ENVIRONMENT};
  const decision = {mode: PROOF_MODE.CHANGE_PROOF, reasons: []};
  const plan = {
    kind: SELECTION_PRECISE, tests: [{path: 'a'}, {path: 'b'}, {path: 'c'}, {path: 'd'}, {path: 'e'}],
    refusals: [], runLiveE2e: true, spineCount: 32, selectedCount: 3, witnessCount: 2,
    explanation: [],
  };
  const header = '[push-gate-change-proof] proof range: main (environment)\n' +
    '[push-gate-change-proof] selection: PRECISE, 5 test(s) (32 spine, 3 selected, 2 witness)\n';
  const trailer = '[push-gate-change-proof] test stage: change-proof\n' +
    '[push-gate-change-proof] live-e2e: movielens-3node\n';
  const fired = {...plan, explanation: [
    'interaction witnesses: 2 tests (1 impact contracts, 1 coupled pairs fired)',
    'coupled pair p fired by src/x.js: its named witness tests are in the plan; ' +
      'its subsystem-wide proof is owed to nightly or release: query-sql',
  ]};
  assert.equal(renderDecision(range, fired, decision), header +
    '[push-gate-change-proof]  interaction witnesses: 2 tests (1 impact contracts, 1 coupled pairs fired)\n' +
    '[push-gate-change-proof]  coupled pair p fired by src/x.js: its named witness tests are in the plan; ' +
    'its subsystem-wide proof is owed to nightly or release: query-sql\n' + trailer);
  const none = {...plan, explanation: [
    'interaction witnesses: 2 tests (1 impact contracts, 0 coupled pairs fired)']};
  assert.equal(renderDecision(range, none, decision), header +
    '[push-gate-change-proof]  interaction witnesses: 2 tests (1 impact contracts, 0 coupled pairs fired)\n' +
    trailer, 'a range that fires no pair prints the count line and no pair line');
  assert.equal(renderDecision(range, plan, decision), header + trailer, 'an empty explanation prints nothing');
  const wholeCorpus = {
    kind: SELECTION_PRECISE, tests: [], refusals: [], spineCount: 32, selectedCount: 0,
  };
  assert.match(renderDecision(range, wholeCorpus, decision), /\(32 spine, 0 selected\)\n/u,
    'a plan without a witness count keeps the old selection line');
});

// The gate must not be proved by the thing a change altered: every repository
// module the gate's entry points import, transitively, must be classified as
// proof machinery, so its range is proved under the predecessor. Derived from
// the sealed import graph - the selector's own authority on who imports whom,
// dynamic imports included - so the rules cannot drift away from the gate's
// real closure.
const GATE_ENTRY_POINTS = Object.freeze([
  'scripts/checks/push-gate-change-proof.js',
  'scripts/select-change-tests.js',
  'scripts/run-classified-test-files.js',
  'scripts/run-test-files.js',
  'scripts/plan-test-lane.js',
  'scripts/check-subsystem.js',
  'scripts/generate-test-primary-classes.js',
  'scripts/generate-test-resource-classes.js',
  'scripts/generate-test-subsystem-classes.js',
  // The scheduler that launches the proof and hands it its environment.
  'scripts/run-project-hardening-acceptance.js',
  'scripts/checks/acceptance-proof-manifest-runner.js',
]);
let sealedImports = null;

// importer -> the modules it imports, inverted from the sealed importer map.
function sealedImportsOf(module) {
  if (sealedImports === null) {
    const sealed = loadSealedImporters(process.cwd());
    assert.ok(sealed.ok, `the sealed import graph: ${sealed.problem}`);
    sealedImports = new Map();
    for (const [imported, importers] of Object.entries(sealed.importers)) {
      for (const importer of importers) {
        sealedImports.set(importer,
          [...(sealedImports.get(importer) ?? []), imported]);
      }
    }
  }
  return sealedImports.get(module) ?? [];
}

// Repository modules only: builtins and node_modules are not the gate's code.
function gateImportClosure(entryPoints = GATE_ENTRY_POINTS) {
  const tracked = new Set(trackedFiles());
  const closure = new Set();
  const frontier = [...entryPoints];
  while (frontier.length > 0) {
    const current = frontier.pop();
    if (closure.has(current) || !tracked.has(current)) continue;
    closure.add(current);
    frontier.push(...sealedImportsOf(current));
  }
  return [...closure].sort();
}

test('every module in the gate\'s own import closure is classified as proof machinery', () => {
  const closure = gateImportClosure();
  assert.ok(closure.length > GATE_ENTRY_POINTS.length,
    'the closure reaches beyond the entry points');
  const unclassified = closure.filter((file) =>
    proofMachineryChanges([file]).length === 0);
  assert.deepEqual(unclassified, [],
    'a change here would select, schedule or execute its own proof');
});

// A machinery directory also holds files the gate never reads. The directory
// rules stay fail-closed - any file under them, a new one included, is proof
// machinery - except a file its rule exempts BY NAME. An exemption holds
// only while nothing the gate runs names or opens the file and a test observes
// it by name, so the file's own cone carries its proof. The incident: a commit
// to pre-push-stages.json ran the corpus (~40 minutes) although its 179-test
// cone already held both tests that observe it.
const INCIDENT_FILE = 'test/manifests/pre-push-stages.json';
// The module that declares the exemptions, and the export that carries them.
const EXEMPTION_DECLARATION = 'scripts/checks/change-selection-constants.js';
const EXEMPTION_MAP_EXPORT = 'PROOF_MACHINERY_RULES';
const GATE_DEFINERS = Object.freeze([
  POSTPUSH_MANIFEST,
  'test/manifests/proof-obligations.json',
  'test/shards/safety-spine.json',
  'test/shards/impact-contracts.json',
  PRE_PUSH_HOOK,
]);
const UNLISTED_FILES = Object.freeze([
  'test/manifests/unlisted-gate-manifest.json',
  '.githooks/post-merge',
]);
const SCRIPT_MENTION_PATTERN = /scripts\/[\w./-]+?\.[cm]?js\b/gu;
const NPM_RUN_PATTERN = /npm run(?: -s)? ([\w:.-]+)/gu;
const PACKAGE_SCRIPT_REASON_PATTERN = /the ([\w:.-]+) package script/gu;
const NAMED_IMPORT_PATTERN = /\bimport\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/gu;
const JS_FILE_PATTERN = /\.[cm]?js$/u;
const JSON_FILE_PATTERN = /\.json$/u;
const TEST_FILE_PATTERN = /\.test\.js$/u;
const JS_COMMENT_LINE = /^\s*(?:\/\/|\/?\*)/u;
const SHELL_COMMENT_LINE = /^\s*#/u;
const NPM_EXECUTABLE = 'npm';
const PACKAGE_JSON = 'package.json';
// Where code that could consume a repository file lives; tests observe, they
// do not consume.
const CONSUMER_ROOTS = Object.freeze(['scripts', 'src', '.github', '.githooks',
  PACKAGE_JSON]);
const GIT_GREP_NO_MATCH = 1;
const WITNESS_FILE = path.relative(process.cwd(), fileURLToPath(import.meta.url))
  .split(path.sep).join(path.posix.sep);
const EXEMPTIONS = Object.freeze(PROOF_MACHINERY_RULES.flatMap((rule) =>
  Object.entries(rule.exempt ?? {}).map(([file, reason]) =>
    ({rule, file, reason}))));
const EXEMPT_FILES = Object.freeze(EXEMPTIONS.map(({file}) => file));

const repoCache = {
  tracked: null, scripts: null, manifest: null, asserters: null, code: new Map(), grep: null,
};

function trackedFiles() {
  if (repoCache.tracked !== null) return repoCache.tracked;
  const result = spawnGit(['ls-files', '-z'], {encoding: UTF8});
  assert.equal(result.status, 0, result.stderr);
  repoCache.tracked = result.stdout.split('\0').filter(Boolean);
  return repoCache.tracked;
}

// The declaration carries each exempted path and its reason as DATA: both
// literals are taken out before the census reads the module as code, so a
// reason may name any reader without being followed as one. Each literal must
// occur exactly as often as the map holds it - a reformatted map turns the
// census red rather than hiding a reader behind the subtraction.
function withoutExemptionMap(text) {
  const expected = new Map();
  for (const {file, reason} of EXEMPTIONS) {
    for (const literal of [file, reason]) {
      expected.set(literal, (expected.get(literal) ?? 0) + 1);
    }
  }
  let rest = text;
  for (const [literal, count] of expected) {
    const quoted = `'${literal}'`;
    assert.equal(rest.split(quoted).length - 1, count,
      `${EXEMPTION_DECLARATION} declares '${literal}' ${count} time(s)`);
    rest = rest.replaceAll(quoted, '');
  }
  return rest;
}

// Code only: a comment that names a file reads nothing.
function codeOf(file, text) {
  if (JSON_FILE_PATTERN.test(file)) return text;
  const comment = JS_FILE_PATTERN.test(file) ? JS_COMMENT_LINE :
    SHELL_COMMENT_LINE;
  const code = text.split('\n').filter((line) => !comment.test(line))
    .join('\n');
  return file === EXEMPTION_DECLARATION ? withoutExemptionMap(code) : code;
}

function codeText(file) {
  if (!repoCache.code.has(file)) {
    repoCache.code.set(file, codeOf(file, fs.readFileSync(file, UTF8)));
  }
  return repoCache.code.get(file);
}

// The package scripts an acceptance manifest runs through npm.
function manifestNpmRuns(file, text, packageScripts) {
  if (!JSON_FILE_PATTERN.test(file)) return [];
  const commands = JSON.parse(text).commands;
  if (!Array.isArray(commands)) return [];
  return commands.filter((command) => command.executable === NPM_EXECUTABLE)
    .flatMap((command) => command.argv.filter((argument) =>
      Object.hasOwn(packageScripts, argument)));
}

function packageScripts() {
  if (repoCache.scripts === null) {
    repoCache.scripts = JSON.parse(fs.readFileSync(PACKAGE_JSON, UTF8)).scripts;
  }
  return repoCache.scripts;
}

// Everything the push gate reads as code, keyed by reader: every tracked file
// that is proof machinery (the rules' own account of what selects, schedules or
// executes the proof), the package scripts the hook and the manifests run
// (through `npm run`, transitively), and every module the scripts they name
// import. JavaScript runs npm through an argv array, so an `npm run` inside it
// is an operator hint (`run: npm run check:release`), not an execution.
function gateReadCode() {
  const scripts = packageScripts();
  const code = new Map();
  const entries = [];
  const runs = [];
  const follow = (text, runsNpm = true) => {
    for (const match of text.matchAll(SCRIPT_MENTION_PATTERN)) {
      entries.push(match[0]);
    }
    if (!runsNpm) return;
    for (const match of text.matchAll(NPM_RUN_PATTERN)) runs.push(match[1]);
  };
  for (const file of trackedFiles()) {
    if (proofMachineryChanges([file]).length === 0) continue;
    const text = codeText(file);
    code.set(file, text);
    follow(text, !JS_FILE_PATTERN.test(file));
    runs.push(...manifestNpmRuns(file, text, scripts));
    if (JS_FILE_PATTERN.test(file)) entries.push(file);
  }
  const ran = new Set();
  while (runs.length > 0) {
    const name = runs.pop();
    if (ran.has(name) || !Object.hasOwn(scripts, name)) continue;
    ran.add(name);
    code.set(`package.json scripts["${name}"]`, scripts[name]);
    follow(scripts[name]);
  }
  for (const file of gateImportClosure(entries)) {
    code.set(file, codeText(file));
  }
  return code;
}

// Every code file outside the tests that names this file (by basename, in code
// rather than a comment): what the exemption's reason must name, no more and
// no less.
function codeNaming(file) {
  const name = path.posix.basename(file);
  if (repoCache.grep === null) {
    const patterns = EXEMPT_FILES.flatMap((exemptFile) => ['-e', path.posix.basename(exemptFile)]);
    const result = spawnGit(
      ['grep', '-l', '-z', '-F', ...patterns, '--', ...CONSUMER_ROOTS], {encoding: UTF8});
    assert.ok(result.status === 0 || result.status === GIT_GREP_NO_MATCH,
      result.stderr);
    repoCache.grep = result.stdout.split('\0').filter(Boolean);
  }
  return repoCache.grep.filter((reader) => reader !== file &&
    codeText(reader).includes(name)).sort();
}

// The readers a reason names: script paths, and a package script by name
// (package.json, which must carry the file in that script's body).
function readersNamedBy(file, reason) {
  const scripts = packageScripts();
  const named = [...reason.matchAll(SCRIPT_MENTION_PATTERN)].map(([m]) => m);
  for (const [, script] of reason.matchAll(PACKAGE_SCRIPT_REASON_PATTERN)) {
    assert.ok(Object.hasOwn(scripts, script) &&
      scripts[script].includes(path.posix.basename(file)),
    `${file}: the ${script} package script names it`);
    named.push(PACKAGE_JSON);
  }
  return [...new Set(named)].sort();
}

function subsystemManifest() {
  if (repoCache.manifest === null) {
    repoCache.manifest = JSON.parse(fs.readFileSync(SUBSYSTEM_MANIFEST_PATH, UTF8));
  }
  return repoCache.manifest;
}

// The tests that assert ABOUT the exemptions rather than observe the files:
// those importing the exemption map's export from its declaration (found
// through the sealed graph's importers, then by their import statement). Naming
// an exempted file there is a claim about the map, so it never counts as an
// observation - this witness is one of them.
function exemptionAsserters() {
  if (repoCache.asserters !== null) return repoCache.asserters;
  repoCache.asserters = (loadSealedImporters(process.cwd()).importers[EXEMPTION_DECLARATION] ??
    []).filter((importer) => TEST_FILE_PATTERN.test(importer) &&
    [...fs.readFileSync(importer, UTF8).matchAll(NAMED_IMPORT_PATTERN)].some(
      ([, names, specifier]) => path.posix.normalize(path.posix.join(
        path.posix.dirname(importer), specifier)) === EXEMPTION_DECLARATION &&
        names.split(',').map((name) => name.trim())
          .includes(EXEMPTION_MAP_EXPORT)))
    .sort();
  return repoCache.asserters;
}

// The tests that observe a file by name; a directory observation is not one,
// and neither is a test that names it only to assert about its exemption.
function namedObservers(file) {
  const {observations} = subsystemManifest();
  const asserters = new Set(exemptionAsserters());
  return Object.keys(observations).filter((testFile) =>
    !asserters.has(testFile) &&
    (observations[testFile][OBSERVATION_KIND_FILE] ?? []).includes(file))
    .sort();
}

// The proof path's file reads, traced at run time: a fresh process wraps fs
// BEFORE the selector and the change proof load, so a read at module load
// counts as much as one during the decision, and a path computed at run time
// is seen as the path it resolves to. A directory listing (a name walk) is
// kept apart from a content read: only a content read makes the decision
// depend on a file's bytes. One process runs every exempted file's real
// selection, so the cone and the trace come from the same run.
const TRACE_CONTENT_CALLS = Object.freeze(
  ['readFileSync', 'openSync', 'createReadStream', 'readFile', 'open']);
const TRACE_LISTING_CALLS = Object.freeze(
  ['readdirSync', 'opendirSync', 'readdir', 'opendir']);
const TRACE_LOAD_PHASE = 'module load';
const TRACE_SCRIPT = `
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
const input = JSON.parse(process.argv[1]);
const trace = {[input.loadPhase]: {content: [], listing: []}};
let phase = input.loadPhase;
const relative = (target) => typeof target === 'number' ? null :
  path.relative(process.cwd(), target instanceof URL ? fileURLToPath(target) :
    path.resolve(String(target))).split(path.sep).join('/');
const wrap = (owner, name, kind) => {
  const original = owner[name];
  if (typeof original !== 'function') return;
  owner[name] = function traced(target, ...rest) {
    const file = relative(target);
    if (file !== null) trace[phase][kind].push(file);
    return Reflect.apply(original, this, [target, ...rest]);
  };
};
for (const owner of [fs, fs.promises]) {
  for (const name of input.contentCalls) wrap(owner, name, 'content');
  for (const name of input.listingCalls) wrap(owner, name, 'listing');
}
syncBuiltinESMExports();
const {buildExecutionPlan} = await import(pathToFileURL(input.selector).href);
const {decidePushProof} = await import(pathToFileURL(input.proof).href);
const results = [];
for (const file of input.files) {
  phase = file;
  trace[file] = {content: [], listing: []};
  const plan = buildExecutionPlan(
    {changedPaths: [file], packageFields: [], lockfileGraphChanged: false});
  const decision = decidePushProof({plan,
    rangeSource: input.rangeSource, env: {}});
  results.push({file, decision, cone: plan.tests.map((entry) => entry.path)});
}
process.stdout.write(JSON.stringify({results, trace}));
`;
let tracedSelections = null;

function exemptSelections() {
  if (tracedSelections !== null) return tracedSelections;
  const result = spawnSync(process.execPath,
    ['--input-type=module', '-e', TRACE_SCRIPT, JSON.stringify({
      files: EXEMPT_FILES, selector: 'scripts/select-change-tests.js',
      proof: CHANGE_PROOF_SCRIPT,
      rangeSource: RANGE_SOURCE.ENVIRONMENT, loadPhase: TRACE_LOAD_PHASE,
      contentCalls: TRACE_CONTENT_CALLS, listingCalls: TRACE_LISTING_CALLS,
    })], {encoding: UTF8, maxBuffer: 64 * 1024 * 1024});
  assert.equal(result.status, 0, result.stderr);
  tracedSelections = JSON.parse(result.stdout);
  return tracedSelections;
}

test('a change to a file the gate never reads runs the change proof, its observers in the cone', () => {
  assert.ok(EXEMPT_FILES.includes(INCIDENT_FILE), 'the incident file is exempted');
  const {results} = exemptSelections();
  assert.deepEqual(results.map(({file}) => file), EXEMPT_FILES,
    'every exempted file is selected');
  for (const {file, decision, cone} of results) {
    assert.deepEqual(decision, {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
      `${file} is proved by its cone`);
    const selected = new Set(cone);
    for (const observer of namedObservers(file)) {
      assert.ok(selected.has(observer), `${file}: ${observer} is in its cone`);
    }
  }
});

test('every gate definer and unexempted file under a machinery directory is named by proofMachineryChanges', () => {
  const exemptingRules = PROOF_MACHINERY_RULES.filter((rule) =>
    rule.exempt !== undefined);
  const underExemptingRules = trackedFiles().filter((file) =>
    exemptingRules.some((rule) => rule.pattern.test(file)) &&
    !EXEMPT_FILES.includes(file));
  const files = [...new Set([...GATE_DEFINERS, ...UNLISTED_FILES,
    ...underExemptingRules])];
  const machinery = proofMachineryChanges(files);
  for (const file of files) {
    assert.ok(!EXEMPT_FILES.includes(file), `${file} is never exempted`);
    assert.ok(machinery.includes(`changed ${PROOF_MACHINERY_RULES
      .find((rule) => rule.pattern.test(file)).id}: ${file}`),
    `${file} is named as proof machinery`);
  }
});

test('an exemption holds only while nothing the gate runs names the file', () => {
  assert.ok(EXEMPT_FILES.includes(INCIDENT_FILE), 'the incident file is exempted');
  const code = gateReadCode();
  assert.ok(code.has(PRE_PUSH_HOOK) && code.has(CHANGE_PROOF_SCRIPT) &&
    code.has('scripts/checks/run-static-audits.js'),
  'the census reaches the hook, the change proof and what the gate runs');
  const {trace} = exemptSelections();
  const contentReads = Object.values(trace).flatMap(({content}) => content);
  assert.ok(contentReads.includes(SUBSYSTEM_MANIFEST_PATH),
    'the trace sees the selection read its census');
  for (const {rule, file, reason} of EXEMPTIONS) {
    assert.ok(fs.existsSync(file), `${file} is a real file`);
    assert.ok(rule.pattern.test(file), `${file} is under its own rule`);
    const readers = readersNamedBy(file, reason);
    assert.ok(readers.length > 0, `${file}: its reason names who reads it`);
    assert.deepEqual(readers, codeNaming(file),
      `${file}: its reason names exactly the code that names it`);
    const name = path.posix.basename(file);
    const gateReaders = [...code].filter(([reader, text]) => reader !== file &&
      text.includes(name)).map(([reader]) => reader);
    assert.deepEqual(gateReaders, [], `${file} is named by the gate`);
    const openedBy = Object.entries(trace).filter(([, {content}]) =>
      content.includes(file)).map(([phase]) => phase);
    assert.deepEqual(openedBy, [],
      `${file} is opened by the proof path (a listing is not a read)`);
  }
  assert.deepEqual(partialPathsUnderExemptingDirectories(code), [],
    'the gate names a path under an exempting directory the census cannot follow');
});

// A path the gate spells under an exempting directory must be a whole tracked
// file or a directory (a listing). Anything else - `test/manifests/x-$(...)`,
// a prefix completed at run time - is a name no census can follow, so it is
// refused rather than trusted.
function partialPathsUnderExemptingDirectories(code) {
  const tracked = trackedFiles();
  const known = new Set(tracked);
  for (const file of tracked) {
    const segments = file.split(path.posix.sep);
    for (let depth = 1; depth < segments.length; depth += 1) {
      known.add(segments.slice(0, depth).join(path.posix.sep));
    }
  }
  const directories = [...new Set(EXEMPT_FILES.map((file) =>
    path.posix.dirname(file)))].map((directory) =>
    directory.replaceAll(/[.*+?^${}()|[\]\\/]/gu, '\\$&'));
  const mention = new RegExp(`(?:${directories.join('|')})(?:/[\\w./-]*)?`, 'gu');
  const partial = [];
  for (const [reader, text] of code) {
    for (const [spelled] of text.matchAll(mention)) {
      if (!known.has(spelled.replace(/\/$/u, ''))) {
        partial.push(`${reader}: ${spelled}`);
      }
    }
  }
  return [...new Set(partial)].sort();
}

test('an exemption holds only while a test observes the file by name', () => {
  assert.ok(EXEMPT_FILES.includes(INCIDENT_FILE), 'the incident file is exempted');
  assert.ok(exemptionAsserters().includes(WITNESS_FILE),
    'this witness is known as an asserter, not an observer');
  for (const file of EXEMPT_FILES) {
    assert.ok(namedObservers(file).length > 0,
      `${file} has a test that observes it by name`);
  }
});

// A green whole-corpus run is a durable fact about that commit: the gate
// records it so the post-push canary can skip a corpus already proved for the
// same sha (before this, a gate that refused early cost a 74-minute re-proof).
// The same authority checks the report before the push and records it after the push.
const STATUS_ARGUMENTS = Object.freeze(['status', '--porcelain', '--untracked-files=normal']);
const ANCESTOR_ARGUMENTS = Object.freeze(['merge-base', '--is-ancestor']);
// A tree that IS the commit: HEAD equals the sha, nothing modified. The spy
// records what it was asked: the explicit flag makes untracked files count
// even when the checkout's Git status configuration suppresses them.
const provingTree = (sha, asked = []) => (args) => {
  asked.push(args);
  return args[0] === 'rev-parse' ? {status: 0, stdout: `${sha}\n`} :
    {status: 0, stdout: ''};
};

test('a green whole-corpus run records a receipt through the authority CLI', () => {
  const calls = [];
  const lines = [];
  const asked = [];
  const recorded = recordCorpusProof(PROVED_SHA, {
    git: provingTree(PROVED_SHA, asked),
    spawn: (command, args, options) => {
      calls.push({args, command, cwd: options.cwd});
      return {status: 0};
    },
    write: (value) => lines.push(value),
  });
  assert.equal(recorded, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, process.execPath);
  assert.deepEqual(calls[0].args, ['scripts/proof-authority.js', 'record',
    CORPUS_FULL_PROOF, PROVED_SHA, '--report',
    path.join(process.cwd(), 'test-output/reports/execution-report.json')],
  'the gate records the contract the authority owns, for this sha, from its report');
  assert.match(lines.join(''), /whole-corpus receipt for c{40}/u);
  // Untracked files are counted: a committed test whose fixture exists only in
  // the tree must not be able to mint a receipt for HEAD. And the commit must
  // already be on origin/main, or the receipt's own push would re-enter the
  // gate (proof-ref-push-fast-path).
  assert.deepEqual(asked, [
    ['rev-parse', 'HEAD'],
    [...STATUS_ARGUMENTS],
    [...ANCESTOR_ARGUMENTS, PROVED_SHA, 'origin/main'],
  ], 'HEAD, a porcelain status counting untracked files, then published-ness');
});

// Inside the gate the pushed sha is not on origin/main yet, so recording
// there would push a receipt ref that the fast path cannot exempt: it would
// re-enter the gate and hang until the 60 s bound killed it, which is why no
// receipt was ever written before this quest. The gate defers; the publisher
// records after the push it verified.
test('an unpublished commit defers its receipt to the publisher', () => {
  const lines = [];
  const asked = [];
  assert.equal(recordCorpusProof(PROVED_SHA, {
    git: (args) => {
      asked.push(args);
      if (args[0] === 'rev-parse') return {status: 0, stdout: `${PROVED_SHA}\n`};
      if (args[0] === 'merge-base') return {status: 1, stdout: ''};
      return {status: 0, stdout: ''};
    },
    spawn: () => {
      throw new Error('the authority must not be called for an unpublished commit');
    },
    write: (value) => lines.push(value),
  }), null);
  assert.match(lines.join(''), /not on origin\/main yet/u);
  assert.deepEqual(asked.at(-1), [...ANCESTOR_ARGUMENTS, PROVED_SHA, 'origin/main']);
});

// A manual invocation gates HEAD plus whatever is in the tree. A receipt
// minted there would let the canary skip a corpus that never ran on that
// commit, so the tree must BE the commit (verifier round 1).
test('only a tree that is the commit may mint its receipt', () => {
  for (const [label, git] of [
    ['a modified tree', (args) => args[0] === 'rev-parse' ?
      {status: 0, stdout: `${PROVED_SHA}\n`} :
      {status: 0, stdout: ' M src/raft/log.js\n'}],
    ['another commit checked out', () => ({status: 0, stdout: `${'e'.repeat(40)}\n`})],
    ['git unavailable', () => ({status: 128, stdout: ''})],
  ]) {
    const lines = [];
    assert.equal(recordCorpusProof(PROVED_SHA, {
      git,
      spawn: () => {
        throw new Error(`${label}: the authority must not be called`);
      },
      write: (value) => lines.push(value),
    }), null, label);
    assert.match(lines.join(''), /this tree is not that commit/u, label);
  }
});

// The seam the whole reuse rests on: a cone proof proves no corpus, so it must
// never mint a corpus receipt, and neither may a red full-corpus run.
test('an empty full-corpus run cannot publish a scope or ask for a receipt', (t) => {
  const plan = {changedPaths: [ORDINARY_SOURCE], tests: [{path: 'test/a.test.js'}]};
  const recordedFor = [];
  const scopes = [];
  const realScopeFile = path.join(process.cwd(), 'test-output/proof-scope.json');
  const scopeBefore = fs.existsSync(realScopeFile) ?
    fs.readFileSync(realScopeFile, UTF8) : null;
  const fx = corpusCandidateCheckout(t);
  const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-report-'));
  t.after(() => fs.rmSync(reportRoot, {recursive: true, force: true}));
  const runners = (mode, status) => ({
    head: () => fx.sha,
    checkoutRoot: fx.root,
    waitForLoad: QUIET_LOAD,
    record: (sha) => recordedFor.push([mode, sha]),
    runCone: (files, opts) => (status === 0 ? emitPassingSections(files, opts, fx.root) : status),
    runFull: () => status,
    runDuplication: () => 0,
    writeScope: (scope) => scopes.push(scope),
    reportRoot,
  });

  assert.equal(runDecision(plan, {mode: PROOF_MODE.CHANGE_PROOF},
    runners('cone', 0)), 0);
  assert.deepEqual(recordedFor, [],
    'a cone proof proves no corpus and records nothing');

  assert.equal(runDecision(plan, {mode: PROOF_MODE.FULL_CORPUS},
    runners('full-red', 3)), 3);
  assert.deepEqual(recordedFor, [], 'a red corpus records nothing');

  assert.equal(runDecision(plan, {mode: PROOF_MODE.FULL_CORPUS},
    runners('no-sections', 0)), 1);
  assert.deepEqual(recordedFor, [], 'a zero exit without execution proves no corpus');

  assert.deepEqual(scopes.map((scope) => scope.fullCorpus), [false]);
  assert.deepEqual(scopes.map((scope) => scope.head), [fx.sha]);
  const scopeAfter = fs.existsSync(realScopeFile) ?
    fs.readFileSync(realScopeFile, UTF8) : null;
  assert.equal(scopeAfter, scopeBefore,
    'the witness must never write the proof scope ci uploads');
  const report = JSON.parse(fs.readFileSync(
    path.join(reportRoot, 'test-output/reports/execution-report.json'), UTF8));
  assert.deepEqual(report.commands.map((command) => [command.label, command.exitStatus]),
    [['full-corpus', 0]]);
  assert.ok(report.planned.length > 1000, 'the whole corpus is the planned manifest');
  const codes = executionReportProblems(report, {sha: report.candidate.sha,
    tree: report.candidate.tree}).problems.map((entry) => entry.code);
  assert.ok(codes.includes('execution-report-planned-file-not-executed'), String(codes));
});

test('recording is best effort: the gate never fails on bookkeeping', () => {
  const lines = [];
  assert.equal(recordCorpusProof('d'.repeat(40), {
    git: provingTree('d'.repeat(40)),
    spawn: () => ({status: 1, stderr: 'proof store unavailable\n'}),
    write: (value) => lines.push(value),
  }), false);
  assert.match(lines.join(''),
    /whole-corpus receipt not recorded: proof store unavailable/u);

  const unspawned = [];
  assert.equal(recordCorpusProof(null,
    {git: provingTree(PROVED_SHA), spawn: () => {
      throw new Error('no sha means nothing to record');
    }, write: (value) => unspawned.push(value)}), null);
  assert.deepEqual(unspawned, [], 'no sha, no receipt, no noise');
});

const landGit = (sha, commonDir = '.git') => (args) => {
  if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
    return {status: 0, stdout: `${commonDir}\n`};
  }
  if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
    return {status: 0, stdout: `${sha}\n`};
  }
  return {status: 0, stdout: ''};
};

test('push-gate never skips owed tests from common-dir land-proof and writes proof-scope only on passing execution', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-t1-binding-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  // Plant a forged lagrange-land-proof.json in the common git dir matching head and base.
  fs.writeFileSync(path.join(scratch, 'lagrange-land-proof.json'), JSON.stringify({
    commit: head,
    base,
    questId: 'forged',
    tests: ['test/a.test.js', 'test/b.test.js'],
  }));
  const coneSpawned = [];
  const coneStatus = runClassifiedCone(['test/a.test.js', 'test/b.test.js'], {
    head: () => head,
    git: landGit(head, scratch),
    env: {LAGRANGE_CHECK_BASE: base},
    spawn: (cmd, args, opts) => {
      coneSpawned.push({cmd, args, opts});
      return {status: 0};
    },
    write: () => {},
  });
  assert.equal(coneStatus, 0);
  assert.equal(coneSpawned.length, 1, 'forged common-dir land proof must never skip cone tests');
  assert.equal(coneSpawned[0].opts.input, 'test/a.test.js\ntest/b.test.js\n');

  const corpusSpawned = [];
  const corpusStatus = runFullCorpus({
    head: () => head,
    git: landGit(head, scratch),
    env: {LAGRANGE_CHECK_BASE: base},
    spawn: (cmd, args, opts) => {
      corpusSpawned.push({cmd, args, opts});
      return {status: 0};
    },
    write: () => {},
  });
  assert.equal(corpusStatus, 0);
  assert.equal(corpusSpawned.length, 1, 'forged common-dir land proof must never skip full corpus');
  assert.deepEqual(corpusSpawned[0].args, ['run', '-s', 'test:all']);

  // Failing runDecision must clear stale proof-scope and never write proof-scope.json
  // through the default clearProofScope / writeProofScope wiring bound to reportRoot.
  const scopeFile = path.join(scratch, 'test-output/proof-scope.json');
  const realScopeFile = path.join(process.cwd(), 'test-output/proof-scope.json');
  const realScopeBefore = fs.existsSync(realScopeFile) ?
    fs.readFileSync(realScopeFile, UTF8) : null;
  fs.mkdirSync(path.dirname(scopeFile), {recursive: true});
  fs.writeFileSync(scopeFile, JSON.stringify({sha: base, fullCorpus: true}));
  const plan = {kind: 'SELECTED', changedPaths: [ORDINARY_SOURCE], tests: [{path: 'test/a.test.js'}]};
  const fx = corpusCandidateCheckout(t);
  const failedStatus = runDecision(plan, {mode: PROOF_MODE.FULL_CORPUS}, {
    head: () => fx.sha,
    checkoutRoot: fx.root,
    waitForLoad: QUIET_LOAD,
    runFull: () => 3,
    runDuplication: () => 0,
    record: () => {
      throw new Error('failed run must never record');
    },
    reportRoot: scratch,
  });
  assert.equal(failedStatus, 3);
  assert.equal(fs.existsSync(scopeFile), false,
    'failing push-gate decision must clear stale scope and write no proof-scope.json');

  // Unexecuted planned tests (zero sections) fail closed; executed passing cone writes scope.
  const unexecutedStatus = runDecision(plan, {mode: PROOF_MODE.CHANGE_PROOF}, {
    head: () => fx.sha, checkoutRoot: fx.root, waitForLoad: QUIET_LOAD,
    runCone: () => 0, record: () => {}, reportRoot: scratch,
  });
  assert.equal(unexecutedStatus, 1);
  assert.equal(fs.existsSync(scopeFile), false);
  const report = JSON.parse(fs.readFileSync(
    path.join(scratch, 'test-output/reports/execution-report.json'), UTF8));
  const emptyProblems = executionReportProblems(report, {
    sha: report.candidate.sha, tree: report.candidate.tree,
  }).problems.map((entry) => entry.code);
  assert.ok(emptyProblems.includes('execution-report-planned-file-not-executed'),
    String(emptyProblems));
  const passedStatus = runDecision(plan, {mode: PROOF_MODE.CHANGE_PROOF}, {
    head: () => fx.sha,
    checkoutRoot: fx.root,
    waitForLoad: QUIET_LOAD,
    runCone: (files, opts) => emitPassingSections(files, opts, fx.root),
    record: () => {},
    reportRoot: scratch,
  });
  assert.equal(passedStatus, 0);
  const scope = JSON.parse(fs.readFileSync(scopeFile, UTF8));
  assert.equal(scope.sha, fx.sha);
  assert.equal(scope.fullCorpus, false);
  const realScopeAfter = fs.existsSync(realScopeFile) ?
    fs.readFileSync(realScopeFile, UTF8) : null;
  assert.equal(realScopeAfter, realScopeBefore,
    'reportRoot-scoped default clear/write must never touch repo-root proof-scope.json');
  const validReport = buildExecutionReport({
    candidate: {sha: PROVED_SHA, tree: '1'.repeat(40), clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'witness'},
    commands: [{label: 'cone', argv: ['node'], exitStatus: 0}],
    planned: ['test/a.test.js'],
    runs: [{
      runId: 'ok-1',
      complete: true,
      checkout: {head: PROVED_SHA, tree: '1'.repeat(40), clean: true},
      planned: ['test/a.test.js'],
      results: [{file: 'test/a.test.js', ok: true, assertions: 2,
        attempts: [{attempt: 1, ok: true, assertions: 2, reasons: []}]}],
      exitStatus: 0,
    }],
  });
  assert.deepEqual(executionReportProblems(validReport, {
    sha: PROVED_SHA,
    tree: '1'.repeat(40),
  }).problems, []);
});

test('Tier 1 runDecision executes live 3-node E2E after cone passes, fails closed on E2E failure, and skips inert diffs', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-tier1-e2e-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const events = [];
  const scopes = [];
  const nonInertPlan = {
    kind: SELECTION_PRECISE,
    inert: false,
    changedPaths: [ORDINARY_SOURCE],
    tests: [{path: 'test/a.test.js', reasons: ['direct-importer']}],
    runLiveE2e: true,
  };
  const fx = candidateCheckout(t);
  const passStatus = runDecision(nonInertPlan, {mode: PROOF_MODE.CHANGE_PROOF}, {
    head: () => fx.sha,
    checkoutRoot: fx.root,
    waitForLoad: QUIET_LOAD,
    reportRoot: scratch,
    runCone: (files, opts) => {
      events.push('cone');
      return emitPassingSections(files, opts, fx.root);
    },
    runLiveE2e: () => {
      events.push('live-e2e');
      return 0;
    },
    prepare: () => ({refusals: []}), writeScope: (scope) => scopes.push(scope),
  });
  assert.equal(passStatus, 0);
  assert.deepEqual(events, ['cone', 'live-e2e'],
    'live 3-node MovieLens E2E runs immediately after the direct+smoke cone passes');
  assert.equal(scopes.length, 1);
  assert.equal(scopes[0].fullCorpus, false);

  // Fail closed when live 3-node E2E fails: never write proof scope.
  const failScopes = [];
  const failStatus = runDecision(nonInertPlan, {mode: PROOF_MODE.CHANGE_PROOF}, {
    head: () => fx.sha,
    checkoutRoot: fx.root,
    waitForLoad: QUIET_LOAD,
    reportRoot: scratch,
    runCone: (files, opts) => emitPassingSections(files, opts, fx.root),
    runLiveE2e: () => 42,
    prepare: () => ({refusals: []}), writeScope: (scope) => failScopes.push(scope),
  });
  assert.equal(failStatus, 42);
  assert.deepEqual(failScopes, [], 'failed live 3-node E2E must never publish proof scope');

  // Inert diff skips both classified cone and live 3-node E2E.
  const inertScopes = [];
  const inertPlan = {
    kind: SELECTION_PRECISE,
    inert: true,
    changedPaths: ['docs/readme.md'],
    tests: [],
    runLiveE2e: false,
  };
  const inertStatus = runDecision(inertPlan, {mode: PROOF_MODE.CHANGE_PROOF}, {
    head: () => PROVED_SHA,
    reportRoot: scratch,
    runCone: () => assert.fail('inert diff must not spawn classified runner'),
    runLiveE2e: () => assert.fail('inert diff must not spawn live 3-node E2E'),
    writeScope: (scope) => inertScopes.push(scope),
  });
  assert.equal(inertStatus, 0);
  assert.equal(inertScopes.length, 1);
});

// A range that changes the proof machinery is proved under its predecessor:
// the machinery at the base selects, executes and admits over the candidate's
// checkout, so a changed selector, runner or authority cannot pass itself.
// Each witness below is the candidate's machinery mutated, run through the
// gate's decision; the predecessor is this checkout's own machinery, bound to
// a real candidate checkout with one passing and one failing test file.
const MACHINERY_CHANGE = 'scripts/checks/daily-change-selection.js';

async function predecessorSelecting(root, tests) {
  const {predecessor, problem} = await predecessorIn({directory: process.cwd(), root,
    base: 'base', changedPaths: [MACHINERY_CHANGE]});
  assert.equal(problem, undefined);
  return {...predecessor, retained: {required: [], outstanding: []},
    plan: () => ({kind: SELECTION_PRECISE, refusalCode: null,
      refusals: [], tests: tests.map((file) => ({path: file}))})};
}

function machineryGate({root, sha, predecessor, candidateTests, runCone, decision,
  fullStatus = 0, runLiveE2e = false, liveStatus = 0, runFull = () => fullStatus}) {
  const lines = [];
  const scopes = [];
  const fulls = [];
  const lives = [];
  const plan = {kind: SELECTION_PRECISE, refusalCode: null, refusals: [], runLiveE2e,
    changedPaths: [MACHINERY_CHANGE], tests: candidateTests.map((file) => ({path: file}))};
  const status = runDecision(plan, decision ?? {mode: PROOF_MODE.CHANGE_PROOF, reasons: []}, {
    head: () => sha, checkoutRoot: root, reportRoot: root, predecessor,
    runCone, runDuplication: () => 0, prepare: () => ({refusals: []}),
    runLiveE2e: () => {
      lives.push(sha);
      return liveStatus;
    },
    runFull: (options) => {
      fulls.push(sha);
      return runFull(options);
    },
    record: () => assert.fail('a machinery range records no corpus receipt'),
    writeScope: (scope) => scopes.push(scope), write: (line) => lines.push(line),
  });
  return {status, scopes, fulls, lives, output: lines.join('')};
}

// The candidate's runner, mutated: it reports success without running a file.
const lyingRunner = () => 0;

test('a machinery range whose selector selects nothing is refused by the predecessor selection', async (t) => {
  const {root, sha} = candidateCheckout(t);
  const predecessor = await predecessorSelecting(root, [FAILING_TEST]);
  const gate = machineryGate({root, sha, predecessor, candidateTests: [], runCone: lyingRunner});
  assert.equal(gate.status, 1, gate.output);
  assert.match(gate.output, /predecessor base: 1 test\(s\) for the predecessor to execute and admit; it selected 1, 0 retained/u);
  assert.match(gate.output, /does not admit the execution: \S+ .*fails\.test\.js/u);
  assert.deepEqual(gate.scopes, [], 'a refused range publishes no scope');
});

test('a machinery range whose runner reports a failed file as passed is refused by the predecessor runner', async (t) => {
  const {root, sha} = candidateCheckout(t);
  const predecessor = await predecessorSelecting(root, [PASSING_TEST]);
  const gate = machineryGate({root, sha, predecessor,
    candidateTests: [FAILING_TEST, PASSING_TEST], runCone: lyingRunner});
  assert.equal(gate.status, 1, gate.output);
  assert.match(gate.output, /2 test\(s\) for the predecessor to execute and admit; it selected 1/u);
  assert.deepEqual(gate.scopes, []);
});

test('a machinery range whose authority admits an incomplete report is refused by the predecessor authority', async (t) => {
  const {root, sha} = candidateCheckout(t);
  const predecessor = await predecessorSelecting(root, [PASSING_TEST]);
  // An execution that runs the first planned file and exits 0: the report it
  // leaves is incomplete, which a mutated candidate authority would admit.
  const partial = (files, options) => predecessor.runFiles(files.slice(0, 1), options);
  const gate = machineryGate({root, sha, predecessor: {...predecessor, runFiles: partial},
    candidateTests: [PASSING_TEST, 'test/fx/zz-never-run.test.js'],
    runCone: (files) => partial(files, {env: process.env})});
  assert.equal(gate.status, 1, gate.output);
  assert.match(gate.output, /does not admit the execution: \S*planned-file-not-executed\S* .*zz-never-run/u);
  assert.deepEqual(gate.scopes, []);
});

test('a machinery range whose runner exits non-zero is refused even when every file passed', async (t) => {
  const {root, sha} = candidateCheckout(t);
  const predecessor = await predecessorSelecting(root, [PASSING_TEST]);
  // Every planned file runs and passes, then the runner itself fails.
  const crashing = (files, options) => predecessor.runFiles(files, options) || 1;
  const gate = machineryGate({root, sha, predecessor: {...predecessor, runFiles: crashing},
    candidateTests: [PASSING_TEST], runCone: lyingRunner});
  assert.equal(gate.status, 1, gate.output);
  assert.match(gate.output, /does not admit the execution: \S*command-failed\S* predecessor exited 1/u);
  assert.deepEqual(gate.scopes, []);
});

test('a machinery range owes the live run when either plan requires it', async (t) => {
  const {root, sha} = candidateCheckout(t);
  const selecting = await predecessorSelecting(root, [PASSING_TEST]);
  const predecessor = {...selecting, plan: () => ({...selecting.plan(), runLiveE2e: true})};
  const gate = machineryGate({root, sha, predecessor, candidateTests: [PASSING_TEST],
    runCone: lyingRunner, runLiveE2e: false});
  assert.equal(gate.status, 0, gate.output);
  assert.deepEqual(gate.lives, [sha], 'the base requires the live run: it executes once');
  assert.equal(gate.scopes[0].plan.runLiveE2e, true, 'the scope states the obligation it met');
  const red = machineryGate({root, sha, predecessor, candidateTests: [PASSING_TEST],
    runCone: lyingRunner, runLiveE2e: false, liveStatus: 1});
  assert.equal(red.status, 1, 'not green without the live run');
  assert.deepEqual(red.scopes, []);
});

test('a machinery range is refused by any base refusal, a release-proof requirement included', async (t) => {
  const {root, sha} = candidateCheckout(t);
  const gate = machineryGate({root, sha, candidateTests: [PASSING_TEST], runCone: lyingRunner,
    predecessor: {...await predecessorSelecting(root, []), plan: () => ({kind: SELECTION_REFUSED,
      refusalCode: REFUSAL_RELEASE_PROOF_REQUIRED, refusals: ['dependency changed'], tests: []})}});
  assert.equal(gate.status, 1, gate.output);
  assert.match(gate.output, new RegExp(`refuses the selection: ${REFUSAL_RELEASE_PROOF_REQUIRED}`, 'u'));
  assert.deepEqual(gate.scopes, []);
});

test('a machinery range whose report is for another commit is refused', async (t) => {
  const {root} = candidateCheckout(t);
  const predecessor = await predecessorSelecting(root, [PASSING_TEST]);
  const gate = machineryGate({root, sha: 'c'.repeat(40), predecessor,
    candidateTests: [PASSING_TEST], runCone: lyingRunner});
  assert.equal(gate.status, 1, gate.output);
  assert.match(gate.output, /does not admit the execution: \S+/u);
  assert.deepEqual(gate.scopes, []);
});

test('a curated file the candidate deletes still binds the tests it named', (t) => {
  const spine = 'test/shards/safety-spine.json';
  const named = 'test/fx/named.test.js';
  const base = {[spine]: `${JSON.stringify({tests: [named]}, null, 2)}\n`,
    [named]: testOf('assert.ok(true)')};
  const kept = candidateCheckout(t, {[spine]: null}, base);
  assert.deepEqual(retainedObligations({root: kept.root, base: kept.baseSha}),
    {required: [named], outstanding: []});
  const both = candidateCheckout(t, {[spine]: null, [named]: null}, base);
  assert.deepEqual(retainedObligations({root: both.root, base: both.baseSha}),
    {required: [], outstanding: [`${named} (${spine})`]});
});

test('a changed path beginning with R does not hide a curated rename', (t) => {
  const spine = 'test/shards/safety-spine.json';
  const spineOf = (tests) => `${JSON.stringify({tests}, null, 2)}\n`;
  const body = (name) => `${testOf('assert.ok(true)')}// ${name}: one body, so Git sees a rename\n`;
  // Two renames in a row: each record is read from its own status field.
  const base = {'README.md': 'one\n', [spine]: spineOf(['test/fx/a.test.js', 'test/fx/c.test.js']),
    'test/fx/a.test.js': body('a'), 'test/fx/c.test.js': body('c')};
  const moved = candidateCheckout(t, {'README.md': 'two\n', 'test/fx/a.test.js': null,
    'test/fx/c.test.js': null, 'test/fx/b.test.js': body('a'), 'test/fx/d.test.js': body('c'),
    [spine]: spineOf(['test/fx/b.test.js', 'test/fx/d.test.js'])}, base);
  assert.deepEqual(retainedObligations({root: moved.root, base: moved.baseSha}),
    {required: [], outstanding: []});
});

test('a retention Git error refuses the predecessor instead of being swallowed', async (t) => {
  const {root} = candidateCheckout(t);
  // The base carries the machinery as links to this checkout's, so it extracts and loads.
  for (const name of ['scripts', 'src']) {
    fs.symlinkSync(fs.realpathSync(name), path.join(root, name));
  }
  const machinery = commitAll(root, 'machinery');
  fs.symlinkSync(fs.realpathSync('node_modules'), path.join(root, 'node_modules'));
  // An unborn HEAD: the base extracts and loads, then the candidate range cannot be read.
  assert.equal(spawnGit(['symbolic-ref', 'HEAD', 'refs/heads/unborn'],
    {cwd: root, encoding: UTF8}).status, 0);
  const loaded = await loadPredecessor({root, base: machinery, changedPaths: [MACHINERY_CHANGE]});
  loaded.predecessor?.remove();
  assert.match(loaded.problem ?? '', /could not be taken from the base \w+: .*'HEAD'/su);
});

test('a machinery range is proved once, by the union, and the operator corpus only adds to it', async (t) => {
  const {root, sha} = candidateCheckout(t);
  const predecessor = await predecessorSelecting(root, [PASSING_TEST]);
  const forbidden = () => assert.fail('the candidate runner does not prove its own range');
  const gate = machineryGate({root, sha, predecessor, candidateTests: [PASSING_TEST],
    runCone: forbidden});
  assert.equal(gate.status, 0, gate.output);
  assert.match(gate.output, /1 test\(s\) for the predecessor to execute and admit; it selected 1/u,
    'coinciding plans execute each file once');
  assert.deepEqual(gate.scopes.map((scope) => [scope.fullCorpus,
    scope.plan.tests.map((entry) => entry.path)]), [[false, [PASSING_TEST]]]);
  assert.deepEqual(gate.fulls, [], 'no automatic whole corpus');
  const operator = {mode: PROOF_MODE.FULL_CORPUS, reasons: []};
  const added = machineryGate({root, sha, predecessor, candidateTests: [PASSING_TEST],
    runCone: forbidden, decision: operator, fullStatus: 3});
  assert.match(added.output, /admitted the execution of 1 test\(s\)/u);
  assert.deepEqual(added.fulls, [sha], 'the requested corpus runs as an addition');
  assert.equal(added.status, 3, 'and a red addition still fails the gate');
  const refused = machineryGate({root, sha, predecessor: await predecessorSelecting(root,
    [FAILING_TEST]), candidateTests: [], runCone: forbidden, decision: operator});
  assert.equal(refused.status, 1, 'the operator corpus never substitutes for the predecessor');
  assert.deepEqual(refused.fulls, []);
});

test('a green operator corpus on a machinery range records no receipt and claims no full scope', async (t) => {
  const manifest = {type: 'module', scripts: {
    'test:all': 'node scripts/run-classified-test-files.js --primary unit'}};
  const {root, sha} = candidateCheckout(t, {'package.json': `${JSON.stringify(manifest)}\n`,
    [FAILING_TEST]: null}, {});
  const predecessor = await predecessorSelecting(root, [PASSING_TEST]);
  const green = machineryGate({root, sha, predecessor, candidateTests: [PASSING_TEST],
    runCone: lyingRunner, decision: {mode: PROOF_MODE.FULL_CORPUS, reasons: []},
    runFull: ({env}) => predecessor.runFiles([PASSING_TEST], {env})});
  assert.equal(green.status, 0, green.output);
  assert.deepEqual(green.fulls, [sha], 'the whole corpus ran, validated, and passed');
  assert.deepEqual(green.scopes.map((scope) => scope.fullCorpus), [false],
    'the scope claims the union it proved, never the corpus');
});

test('unknown impact refuses a machinery range: no base, no predecessor, or a predecessor refusal', async (t) => {
  const {root, sha} = candidateCheckout(t);
  assert.match((await loadPredecessor({root, base: null, changedPaths: []})).problem,
    /has no base to take it from/u);
  const missing = await loadPredecessor({root, base: 'f'.repeat(40), changedPaths: []});
  assert.match(missing.problem, /could not be taken from the base/u);
  assert.equal(fs.readdirSync(path.join(root, 'test-output', 'predecessor-proof')).length, 0,
    'a failed extraction leaves nothing behind');
  const none = machineryGate({root, sha, predecessor: undefined, candidateTests: [PASSING_TEST],
    runCone: lyingRunner});
  assert.equal(none.status, 1);
  assert.match(none.output, /no predecessor was established/u);
  const predecessor = await predecessorSelecting(root, []);
  const unknown = machineryGate({root, sha, candidateTests: [PASSING_TEST], runCone: lyingRunner,
    predecessor: {...predecessor, plan: () => ({kind: SELECTION_REFUSED,
      refusalCode: REFUSAL_UNKNOWN_SCOPE, refusals: ['SAFE TEST SCOPE UNKNOWN'], tests: []})}});
  assert.equal(unknown.status, 1);
  assert.match(unknown.output, new RegExp(`refuses the selection: ${REFUSAL_UNKNOWN_SCOPE}`, 'u'));
  assert.deepEqual(unknown.scopes, []);
});

test('the predecessor is taken from the base commit and loads its own machinery', async () => {
  const head = spawnGit(['rev-parse', 'HEAD'], {encoding: UTF8}).stdout.trim();
  const {predecessor, problem} = await loadPredecessor({root: process.cwd(), base: head,
    changedPaths: [MACHINERY_CHANGE]});
  assert.equal(problem, undefined);
  try {
    assert.equal(predecessor.base, head);
    for (const name of ['plan', 'planTestPaths', 'runFiles']) {
      assert.equal(typeof predecessor[name], 'function', name);
    }
    assert.equal(typeof predecessor.report.executionReportProblems, 'function');
    assert.notEqual(predecessor.report.executionReportProblems, executionReportProblems,
      'the base\'s authority, not the candidate\'s');
  } finally {
    predecessor.remove();
  }
});

test('the predecessor executes the candidate\'s tests against the candidate\'s source, never its own', async (t) => {
  const product = 'src/fx/value.js';
  const witness = 'test/fx/value.test.js';
  const good = {[product]: 'export const value = 1;\n',
    [witness]: testOf('assert.equal(value, 1)',
      'import {value} from \'../../src/fx/value.js\';\n')};
  const {root, sha} = candidateCheckout(t, {[product]: 'export const value = 2;\n'}, good);
  // The predecessor's own tree holds the unbroken product and the same test:
  // were its leaf to run there, the broken candidate would stay green.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-predecessor-tree-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  writeFiles(directory, {...FIXTURE_FILES, ...good});
  for (const link of ['scripts', 'node_modules']) {
    fs.symlinkSync(fs.realpathSync(link), path.join(directory, link));
  }
  const {predecessor} = await predecessorIn({directory, root, base: 'base',
    changedPaths: [MACHINERY_CHANGE]});
  const gate = machineryGate({root, sha, candidateTests: [], runCone: lyingRunner,
    predecessor: {...predecessor, retained: {required: [], outstanding: []},
      plan: () => ({kind: SELECTION_PRECISE, refusalCode: null, refusals: [],
        tests: [{path: witness}]})}});
  assert.equal(gate.status, 1, gate.output);
  assert.match(gate.output, /does not admit the execution: \S+ .*value\.test\.js/u);
});

test('a candidate cannot narrow the obligations its base\'s curated selection state names', async (t) => {
  const spine = 'test/shards/safety-spine.json';
  const spineOf = (tests) => `${JSON.stringify({tests}, null, 2)}\n`;
  const required = 'test/fx/required.test.js';
  const base = {[spine]: spineOf([PASSING_TEST, required]), [required]: testOf('assert.ok(true)')};
  // Dropped from the spine and broken: the base still requires it, so it runs.
  const dropped = candidateCheckout(t, {[spine]: spineOf([PASSING_TEST]),
    [required]: testOf('assert.ok(false)')}, base);
  const retained = retainedObligations({root: dropped.root, base: dropped.baseSha});
  assert.deepEqual(retained, {required: [required], outstanding: []});
  const predecessor = await predecessorSelecting(dropped.root, [PASSING_TEST]);
  const gate = machineryGate({root: dropped.root, sha: dropped.sha, runCone: lyingRunner,
    candidateTests: [PASSING_TEST], predecessor: {...predecessor, retained}});
  assert.equal(gate.status, 1, gate.output);
  assert.match(gate.output, /2 test\(s\) for the predecessor .* it selected 1, 1 retained/u);
  assert.match(gate.output, /does not admit the execution: \S+ .*required\.test\.js/u);
  // Renamed: the obligation follows the test to its new name.
  const renamed = 'test/fx/required-renamed.test.js';
  const moved = candidateCheckout(t, {[spine]: spineOf([PASSING_TEST, renamed]),
    [required]: null, [renamed]: testOf('assert.ok(true)')}, base);
  assert.deepEqual(retainedObligations({root: moved.root, base: moved.baseSha}),
    {required: [], outstanding: []}, 'a test still named under its new path is kept');
  const unnamed = candidateCheckout(t, {[spine]: spineOf([PASSING_TEST]),
    [required]: null, [renamed]: testOf('assert.ok(true)')}, base);
  assert.deepEqual(retainedObligations({root: unnamed.root, base: unnamed.baseSha}),
    {required: [renamed], outstanding: []}, 'a renamed test dropped from the spine still runs');
  // Deleted: an outstanding obligation, refused with its resolution route.
  const deleted = candidateCheckout(t, {[spine]: spineOf([PASSING_TEST]), [required]: null},
    base);
  const gone = retainedObligations({root: deleted.root, base: deleted.baseSha});
  assert.deepEqual(gone, {required: [], outstanding: [`${required} (${spine})`]});
  const refused = machineryGate({root: deleted.root, sha: deleted.sha, runCone: lyingRunner,
    candidateTests: [PASSING_TEST], predecessor: {...predecessor, retained: gone}});
  assert.equal(refused.status, 1);
  assert.match(refused.output, /deleted by the candidate \(restore it, or carry it under its new name; retiring a required test is an owner decision\): test\/fx\/required\.test\.js/u);
  assert.deepEqual(refused.scopes, []);
});
