// Contract for change-scoped selection.
//
// The dangerous failure of a selector is silent under-selection: an empty or
// truncated run looks exactly like a correct one with nothing to do. Every
// assertion here attacks that, and the first two are the BOOTSTRAP contract -
// they are why it is safe for the safety spine to contain the selector's own
// tests.
//
//   Layer 0  runner        can we execute an explicit list of files?
//   Layer 1  safety spine  is the machinery that makes selection trustworthy intact?
//   Layer 2  selector      which additional tests does THIS change require?
//
// Each layer proves the next, which is a bootstrap rather than a circularity -
// but only while the spine is added by the ORCHESTRATOR and never chosen by the
// selector. These tests pin exactly that.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  selectChangedTests,
  subsystemForSourcePath,
} from '../../scripts/checks/change-selection.js';
import {
  formatCheckFastStaticHelp,
  formatCheckWorkflowHelp,
  formatPushGateChangeProofHelp,
  formatResourceLaneSummary,
  formatSelectChangeTestsHelp,
  parseCheckFastStaticArgs,
  parseCheckWorkflowArgs,
  parsePushGateChangeProofArgs,
  parseSelectChangeTestsArgs,
  validateNpmConfigEnv,
} from '../../scripts/checks/change-selection-cli.js';
import {
  SELECTION_PRECISE,
  SELECTION_REFUSED,
  SELECTION_WIDENED,
} from '../../scripts/checks/change-selection-constants.js';
import {
  SUBSYSTEM_MANIFEST_PATH,
} from '../../scripts/checks/test-subsystem-classification-constants.js';
import {
  CONVERGENCE_PROBES_SHARD_PATH,
} from '../../scripts/checks/test-primary-classification-constants.js';
import {
  buildExecutionPlan,
  clearProofScope,
  loadSafetySpine,
  releaseProofSatisfiesRefusal,
  writeProofScope,
} from '../../scripts/select-change-tests.js';

const root = process.cwd();
const UTF8 = 'utf8';
const spine = loadSafetySpine(root);
const plan = (changedPaths, overrides = {}) =>
  buildExecutionPlan({changedPaths, planRoot: root, ...overrides});

test('every safety-spine entry is a real, classified test', () => {
  // The spine is hand-curated, so a rename or deletion elsewhere can leave it
  // naming a file that no longer exists. That failure SHRINKS the unconditional
  // layer, which is the one thing the whole bootstrap rests on, and it does so
  // without any selector or classifier being wrong.
  const classes = JSON.parse(fs.readFileSync(
    path.join(root, SUBSYSTEM_MANIFEST_PATH), UTF8)).classes;
  assert.ok(spine.length > 0);
  for (const spineTest of spine) {
    assert.ok(fs.existsSync(path.join(root, spineTest)),
      `${spineTest} is in the safety spine but does not exist`);
    assert.ok(classes[spineTest],
      `${spineTest} is in the safety spine but is unclassified`);
  }
});

test('the safety spine rejects inherited or empty test authority', () => {
  const fixtureRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'lagrange-safety-spine-'));
  const shardDirectory = path.join(fixtureRoot, 'test', 'shards');
  fs.mkdirSync(shardDirectory, {recursive: true});
  const manifestPath = path.join(fixtureRoot, 'test', 'shards',
    'safety-spine.json');
  let getterReads = 0;
  try {
    fs.writeFileSync(manifestPath, '{}\n');
    Reflect.defineProperty(Object.prototype, 'tests', {
      configurable: true,
      get() {
        getterReads += 1;
        return [];
      },
    });
    assert.throws(() => loadSafetySpine(fixtureRoot), /safety spine/u);
    assert.equal(getterReads, 0,
      'an inherited accessor must never become spine authority');
    Reflect.deleteProperty(Object.prototype, 'tests');
    fs.writeFileSync(manifestPath, '{"tests": []}\n');
    assert.throws(() => loadSafetySpine(fixtureRoot), /safety spine/u);
  } finally {
    Reflect.deleteProperty(Object.prototype, 'tests');
    fs.rmSync(fixtureRoot, {recursive: true, force: true});
  }
});

test('the plan rejects an injected empty safety spine', () => {
  assert.throws(() => plan(['src/query/sql-query-engine.js'], {
    spine: () => [],
  }), /safety spine/u);
});

test('the plan rejects non-data and non-string spine arrays', () => {
  let getterReads = 0;
  const inheritedIndex = [];
  inheritedIndex.length = 1;
  Reflect.setPrototypeOf(inheritedIndex, {0: 'test/scripts/inherited.test.js'});
  const accessorIndex = [];
  Reflect.defineProperty(accessorIndex, 0, {
    configurable: true,
    enumerable: true,
    get() {
      getterReads += 1;
      return 'test/scripts/accessor.test.js';
    },
  });
  for (const invalid of [
    {},
    [Object('test/scripts/boxed.test.js')],
    [''],
    ['test/scripts/duplicate.test.js', 'test/scripts/duplicate.test.js'],
    inheritedIndex,
    accessorIndex,
  ]) {
    assert.throws(() => plan(['src/query/sql-query-engine.js'], {
      spine: () => invalid,
    }), /safety spine/u);
  }
  assert.equal(getterReads, 0,
    'a spine entry accessor must never execute during validation');
});

test('inherited plan collaborators cannot replace release refusal or spine', () => {
  const inheritedSelector = () => ({
    kind: SELECTION_PRECISE,
    subsystems: [],
    tests: [],
  });
  const inheritedSpine = () => ['test/address/address-manager.test.js'];
  try {
    Reflect.defineProperty(Object.prototype, 'selector', {
      configurable: true,
      value: inheritedSelector,
    });
    Reflect.defineProperty(Object.prototype, 'spine', {
      configurable: true,
      value: inheritedSpine,
    });
    Reflect.defineProperty(Object.prototype, 'planRoot', {
      configurable: true,
      value: '/not-the-repository',
    });
    const result = buildExecutionPlan({
      changedPaths: ['package.json'],
      packageFields: ['dependencies'],
      lockfileGraphChanged: true,
    });
    assert.equal(result.kind, SELECTION_REFUSED);
    assert.equal(result.refusalCode, 'RELEASE_PROOF_REQUIRED');
    assert.equal(result.spineCount, spine.length);
  } finally {
    Reflect.deleteProperty(Object.prototype, 'selector');
    Reflect.deleteProperty(Object.prototype, 'spine');
    Reflect.deleteProperty(Object.prototype, 'planRoot');
  }
});

test('plan option and selector-result accessors never become authority', () => {
  let optionReads = 0;
  const options = {
    changedPaths: ['src/query/sql-query-engine.js'],
  };
  Reflect.defineProperty(options, 'selector', {
    configurable: true,
    enumerable: true,
    get() {
      optionReads += 1;
      return () => ({kind: SELECTION_PRECISE, tests: []});
    },
  });
  assert.throws(() => buildExecutionPlan(options), /own-data option/u);
  assert.equal(optionReads, 0);

  let resultReads = 0;
  assert.throws(() => plan(['src/query/sql-query-engine.js'], {
    selector: () => {
      const result = {kind: SELECTION_PRECISE};
      Reflect.defineProperty(result, 'tests', {
        configurable: true,
        enumerable: true,
        get() {
          resultReads += 1;
          return [];
        },
      });
      return result;
    },
  }), /selector returned/u);
  assert.equal(resultReads, 0);
});

test('a selector returning NOTHING still runs the entire safety spine', () => {
  // The bootstrap assertion. If selection breaks so badly that it selects
  // nothing, the spine - which contains the classifier and selector contracts -
  // must still execute and expose the problem.
  const result = plan(['src/query/sql-query-engine.js'], {
    selector: () => ({kind: SELECTION_PRECISE, tests: []}),
  });
  const selected = new Set(result.tests.map((entry) => entry.path));
  for (const spineTest of spine) {
    assert.ok(selected.has(spineTest),
      `${spineTest} must run even when the selector returns nothing`);
  }
  assert.equal(result.tests.length, spine.length);
});

test('the selector never selects the safety spine itself', () => {
  // The spine is the ORCHESTRATOR's responsibility. If the selector also chose
  // it, a selector defect could quietly drop the tests that would have caught
  // that defect.
  const selection = selectChangedTests({
    root,
    changedPaths: ['src/query/sql-query-engine.js'],
  });
  const selectedPaths = new Set(selection.tests.map((entry) => entry.path));
  const spineOnlyTests = spine.filter((spineTest) =>
    !selectedPaths.has(spineTest));
  assert.ok(spineOnlyTests.length > 0,
    'at least some spine tests must come ONLY from the unconditional spine, ' +
    'or the bootstrap separation is not observable');
});

test('a REFUSED selection refuses the whole run, spine notwithstanding', () => {
  // "The spine passed, therefore success" would be the worst possible reading
  // of a refusal: it is precisely when scope is unknown that a green result is
  // most misleading.
  const result = plan(['src/brand-new-unmapped-area/thing.js']);
  assert.equal(result.kind, SELECTION_REFUSED);
  assert.ok(result.refusals.length > 0);
  assert.match(result.refusals[0], /SAFE TEST SCOPE UNKNOWN/);
});

test('only an exact-SHA release receipt may satisfy release-proof refusal', () => {
  const releaseRefusal = plan(['package-lock.json'], {
    lockfileGraphChanged: true,
  });
  assert.equal(releaseRefusal.kind, SELECTION_REFUSED);
  assert.equal(releaseRefusal.refusalCode, 'RELEASE_PROOF_REQUIRED');

  const sha = 'a'.repeat(40);
  const checked = [];
  assert.equal(releaseProofSatisfiesRefusal(releaseRefusal, {
    sha,
    check: (subject) => {
      checked.push(subject);
      return true;
    },
  }), true);
  assert.deepEqual(checked, [sha],
    'the durable authority is asked about exactly the refused commit');

  assert.equal(releaseProofSatisfiesRefusal(releaseRefusal, {
    sha,
    check: () => false,
  }), false, 'an unproven release stays refused');
  assert.equal(releaseProofSatisfiesRefusal(releaseRefusal, {
    sha: 'abc',
    check: () => true,
  }), false, 'a partial sha cannot be authorized');

  const unknownScope = plan(['src/brand-new-unmapped-area/thing.js']);
  let unrelatedChecks = 0;
  assert.equal(releaseProofSatisfiesRefusal(unknownScope, {
    sha,
    check: () => {
      unrelatedChecks += 1;
      return true;
    },
  }), false);
  assert.equal(unrelatedChecks, 0,
    'a release receipt never waives an unrelated unknown test scope');
});

test('an unknown source area refuses rather than selecting nothing', () => {
  const selection = selectChangedTests({
    root,
    changedPaths: ['src/nowhere/at/all.js'],
  });
  assert.equal(selection.kind, SELECTION_REFUSED);
  assert.equal(selection.tests.length, 0,
    'a refusal must not smuggle a partial selection through');
});

test('a changed test without classification refuses', () => {
  // Otherwise the one test guaranteed to be skipped by its own change is the
  // test that changed.
  const selection = selectChangedTests({
    root,
    changedPaths: ['test/brand-new-area/unclassified.test.js'],
  });
  assert.equal(selection.kind, SELECTION_REFUSED);
});

// package.json is not one semantic subsystem, so its owner depends on WHICH
// fields moved. Before this was field-sensitive, a scripts-only edit widened
// into release-packaging and dragged the npm distribution proof into ordinary
// CI - which is how a test the old gate never ran on a push turned up red.
const packageSelection = (fields) => selectChangedTests({
  root,
  changedPaths: ['package.json'],
  changedPackageFields: fields,
});

for (const fields of [['scripts'], ['devDependencies'],
  ['devDependencies', 'scripts']]) {
  test(`package.json ${fields.join('+')} is development tooling`, () => {
    const selection = packageSelection(fields);
    assert.notEqual(selection.kind, SELECTION_REFUSED);
    assert.ok(selection.subsystems.includes('test-infrastructure'),
      'a dev-tooling edit proves the development loop');
    assert.ok(!selection.subsystems.includes('release-packaging'),
      'it changes nothing a consumer installs or executes');
  });
}

test('package.json metadata still proves the packaging subsystem', () => {
  // Unchanged behaviour for version and publication metadata: the fix narrows
  // dev tooling, it does not broaden the exemption.
  const selection = packageSelection(['version']);
  assert.ok(selection.subsystems.includes('release-packaging'));
  assert.ok(!selection.subsystems.includes('test-infrastructure'));
});

test('lockfile root release metadata still proves packaging modularly', () => {
  const selection = selectChangedTests({
    root,
    changedPaths: ['package-lock.json'],
    lockfileGraphChanged: false,
  });
  assert.notEqual(selection.kind, SELECTION_REFUSED,
    'root release metadata does not change the installed dependency graph');
  assert.ok(selection.subsystems.includes('release-packaging'),
    'the lockfile release metadata remains proved rather than inert');
});

for (const lockfileGraphChanged of [true, null, undefined]) {
  test(`lockfile graph state ${String(lockfileGraphChanged)} fails closed`, () => {
    const selection = selectChangedTests({
      root,
      changedPaths: ['package-lock.json'],
      lockfileGraphChanged,
    });
    assert.equal(selection.kind, SELECTION_REFUSED);
    assert.equal(selection.refusalCode, 'RELEASE_PROOF_REQUIRED');
  });
}

for (const field of ['exports', 'dependencies']) {
  test(`package.json ${field} still demands a release proof`, () => {
    const selection = packageSelection([field]);
    assert.equal(selection.kind, SELECTION_REFUSED);
    assert.equal(selection.refusalCode, 'RELEASE_PROOF_REQUIRED');
  });
}

test('a dev-tooling field mixed with a surface field still refuses', () => {
  // The exemption is all-or-nothing: one release-surface field in the set is
  // enough, or an edit could hide a dependency change behind a scripts change.
  const selection = packageSelection(['scripts', 'dependencies']);
  assert.equal(selection.kind, SELECTION_REFUSED);
});

test('DELETING a test does not refuse the whole proof', () => {
  // A deleted test is absent from the classification manifest for the correct
  // reason: it no longer exists. Reading that as "unclassified" would make
  // removing any test demand a full release proof. It cannot be run and cannot
  // be silently skipped, so there is nothing to refuse about - and the deletion
  // still widens through test/shards, which audit:shards forces to be
  // regenerated.
  const deleted = 'test/scripts/retired-by-this-change.test.js';
  const selection = selectChangedTests({
    root,
    changedPaths: [deleted],
    vanishedPaths: new Set([deleted]),
  });
  assert.notEqual(selection.kind, SELECTION_REFUSED,
    'removing a test must not require the whole system to be proved');
  assert.ok(!selection.tests.some((entry) => entry.path === deleted),
    'a deleted test must never be scheduled to run');
});

test('a still-present unclassified test refuses, deletion notwithstanding', () => {
  // The exemption is for VANISHED paths only. A test that exists and is
  // unclassified is the original hazard and must still refuse.
  const selection = selectChangedTests({
    root,
    changedPaths: ['test/brand-new-area/unclassified.test.js'],
    vanishedPaths: new Set(),
  });
  assert.equal(selection.kind, SELECTION_REFUSED);
});

test('unknown precise cover widens to the subsystem, never to everything', () => {
  const selection = selectChangedTests({
    root,
    changedPaths: ['test/shards/subsystem-classes.json'],
  });
  assert.equal(selection.kind, SELECTION_WIDENED);
  assert.ok(selection.subsystems.includes('test-infrastructure'));
  assert.ok(selection.tests.length > 0);
  assert.ok(selection.tests.length < 500,
    'widening selects a subsystem, not the whole corpus');
});

test('inert paths select only their observers beyond the spine', () => {
  // Documentation cannot change behaviour, so it widens no subsystem; a test
  // that reads the document is its observer and is the only extra proof.
  const result = plan(['docs/steering/rules.md', 'solve/log/x.ndjson']);
  assert.equal(result.kind, SELECTION_PRECISE);
  const extra = result.tests.filter((entry) => !spine.includes(entry.path));
  for (const entry of extra) {
    assert.ok(entry.reasons.every((reason) => reason.startsWith('observer:')),
      `${entry.path} is here for a non-observer reason: ${entry.reasons}`);
  }
  assert.ok(extra.length < spine.length,
    'observers of a document are a handful, never a corpus');
});

test('a test selected twice executes once, carrying both reasons', () => {
  const result = plan(['src/query/sql-query-engine.js']);
  const paths = result.tests.map((entry) => entry.path);
  assert.equal(new Set(paths).size, paths.length, 'duplicate route in the plan');
  const multi = result.tests.filter((entry) => entry.reasons.length > 1);
  assert.ok(multi.length > 0,
    'a test reachable by several routes should record all of them');
});

test('source ownership is all-rules, so order cannot decide scope', () => {
  for (const sourcePath of [
    'src/query/executor.js', 'src/rebalancer/move-planner.js',
    'scripts/solve/commands.js', 'scripts/check-subsystem.js',
    'package.json', 'test/shards/subsystem-classes.json',
  ]) {
    const owner = subsystemForSourcePath(sourcePath);
    assert.ok(owner.subsystem, `${sourcePath} has no owner`);
    assert.ok(!owner.ambiguous,
      `${sourcePath} matched several source rules: ${owner.ambiguous}`);
  }
});

test('the plan reports spine and selected counts separately', () => {
  // So a reader can tell fixed cost from change-proportional cost.
  const result = plan(['src/query/sql-query-engine.js']);
  assert.equal(result.spineCount, spine.length);
  assert.ok(result.selectedCount > 0);
});

test('the convergence-probe class is observed elsewhere, never part of a change proof', () => {
  // Bounded-time convergence is statistical and hardware-relative (decision
  // 6fcb63299): the class lives in the curated shard, the canary observes it
  // in a non-gating step, and a change proof leaves it out BY NAME - the plan
  // records what it left out, so the omission is never silent under-selection.
  const probes = fs.readFileSync(path.join(root, CONVERGENCE_PROBES_SHARD_PATH), UTF8)
    .split('\n').map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#')).sort();
  assert.ok(probes.length > 0, 'the curated shard names at least one probe');
  for (const spineTest of spine) {
    assert.ok(!probes.includes(spineTest),
      `${spineTest}: a spine test can never be a convergence probe`);
  }
  const result = plan(['src/query/sql-query-engine.js'], {
    selector: () => ({kind: SELECTION_PRECISE,
      tests: probes.map((probe) => ({path: probe, reasons: ['observer: directories']}))}),
  });
  const planned = new Set(result.tests.map((entry) => entry.path));
  for (const probe of probes) {
    assert.ok(!planned.has(probe), `${probe} is not part of the proof`);
  }
  assert.equal(result.tests.length, spine.length, 'the spine still runs whole');
  assert.deepEqual(result.observedElsewhere.map((entry) => entry.path), probes,
    'every probe the selector wanted is named as observed elsewhere');
  assert.deepEqual(result.observedElsewhere[0].reasons, ['observer: directories'],
    'with the reason it would have run for');
});

test('clearProofScope removes stale scope artifacts before execution while writeProofScope writes on pass', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-proof-scope-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const written = writeProofScope({
    head: 'a'.repeat(40),
    fullCorpus: false,
    plan: {kind: SELECTION_PRECISE, tests: [{path: 'test/a.test.js'}]},
    scopeRoot: dir,
  });
  assert.equal(fs.existsSync(written), true);
  clearProofScope({scopeRoot: dir});
  assert.equal(fs.existsSync(written), false, 'stale proof-scope.json must be removed');
  clearProofScope({scopeRoot: dir});
  assert.equal(fs.existsSync(written), false, 'clearing an absent scope is idempotent');
});

test('change-selection CLI parsers strictly validate preview, range, duplicate, and conflicting flags', () => {
  assert.deepEqual(parseSelectChangeTestsArgs([]), {
    ok: true, help: false, base: null, head: null, explain: false, list: false,
  });
  assert.deepEqual(parseSelectChangeTestsArgs(['--list', '--head', 'abc123']), {
    ok: true, help: false, base: null, head: 'abc123', explain: false, list: true,
  });
  assert.deepEqual(parseSelectChangeTestsArgs(['--base=origin/main', '--head=HEAD', '--explain']), {
    ok: true, help: false, base: 'origin/main', head: 'HEAD', explain: true, list: false,
  });
  assert.equal(parseSelectChangeTestsArgs(['--help']).help, true);
  assert.equal(parseSelectChangeTestsArgs(['-h']).help, true);

  for (const bad of [
    ['--dry-run'], ['--dryrun'], ['--plan'], ['--plan-summary'], ['--preview'],
    ['--explain-only'], ['--json'], ['--grep'], ['--base'], ['--base', '--explain'],
    ['--base', '--list'], ['--base='], ['--base', '   '], ['--base=-x'], ['--head'],
    ['--explain=1'], ['--explain', '--explain'], ['--base', 'a', '--base', 'b'],
    ['--explain', '--list'], ['test/a.test.js'], ['--', 'test/a.test.js'], ['--'],
  ]) {
    const res = parseSelectChangeTestsArgs(bad);
    assert.equal(res.ok, false, `select-change-tests must reject ${JSON.stringify(bad)}`);
  }
  assert.match(parseSelectChangeTestsArgs(['--dry-run']).error, /npm run test:plan/u);
  assert.match(parseSelectChangeTestsArgs(['test/a.test.js']).error, /npm run test:file/u);

  assert.deepEqual(parsePushGateChangeProofArgs(['--base', 'origin/main', '--plan-summary']), {
    ok: true, help: false, base: 'origin/main', planSummary: true, planJson: false, explain: false,
  });
  assert.deepEqual(parsePushGateChangeProofArgs(['--base=HEAD', '--plan-json']), {
    ok: true, help: false, base: 'HEAD', planSummary: false, planJson: true, explain: false,
  });
  for (const bad of [
    ['--dry-run'], ['--plan-summry'], ['--plan'], ['--base'], ['--base', '--plan-summary'],
    ['--base='], ['--plan-summary=true'], ['--plan-summary', '--plan-summary'],
    ['--plan-summary', '--plan-json'], ['--plan-summary', '--explain'],
    ['--plan-json', '--explain'], ['test/a.test.js'],
  ]) {
    assert.equal(parsePushGateChangeProofArgs(bad).ok, false,
      `push-gate must reject ${JSON.stringify(bad)}`);
  }

  assert.deepEqual(parseCheckFastStaticArgs(['--base', 'HEAD', '--explain']), {
    ok: true, help: false, base: 'HEAD', explain: true,
  });
  for (const bad of [['--dry-run'], ['--base'], ['--base', '--explain'], ['--base='], ['a.js']]) {
    assert.equal(parseCheckFastStaticArgs(bad).ok, false,
      `check-fast-static must reject ${JSON.stringify(bad)}`);
  }

  assert.match(formatSelectChangeTestsHelp(), /npm test/u);
  assert.match(formatSelectChangeTestsHelp(), /npm run test:plan/u);
  assert.match(formatPushGateChangeProofHelp(), /--plan-summary/u);
  assert.match(formatCheckFastStaticHelp(), /--base <sha>/u);
  assert.equal(formatResourceLaneSummary(['a.test.js', 'b.test.js'], {
    'a.test.js': 'exclusive', 'b.test.js': 'external-toolchain',
  }), 'exclusive=1, external-toolchain=1, cpu-heavy=0, ordinary=0');
  assert.equal(formatResourceLaneSummary(['a.test.js'], null), 'unavailable');

  // Two-phase workflow wrapper parser (`npm run check` / `npm run check:daily`).
  assert.deepEqual(parseCheckWorkflowArgs('developer', []), {
    ok: true, mode: 'developer', help: false, base: null,
  });
  assert.deepEqual(parseCheckWorkflowArgs('daily', ['--base', 'origin/main']), {
    ok: true, mode: 'daily', help: false, base: 'origin/main',
  });
  assert.deepEqual(parseCheckWorkflowArgs('developer', ['--help']), {
    ok: true, mode: 'developer', help: true, base: null,
  });
  assert.equal(parseCheckWorkflowArgs('unknown', []).ok, false);
  for (const mode of ['developer', 'daily']) {
    for (const bad of [
      ['--dry-run'], ['--plan'], ['--preview'], ['--explain'], ['--list'],
      ['--plan-summary'], ['--plan-json'], ['--head', 'HEAD'], ['--base', 'HEAD', '--explain'],
      ['--base'], ['--base', '--help'], ['--base='], ['--base', 'a', '--base', 'b'],
      ['--help=1'], ['test/a.test.js'], ['--'],
    ]) {
      assert.equal(parseCheckWorkflowArgs(mode, bad).ok, false,
        `check workflow (${mode}) must reject ${JSON.stringify(bad)}`);
    }
  }
  assert.match(formatCheckWorkflowHelp('developer'), /npm run check/u);
  assert.match(formatCheckWorkflowHelp('daily'), /npm run check:daily/u);
  for (const helpText of [
    formatSelectChangeTestsHelp(),
    formatPushGateChangeProofHelp(),
    formatCheckWorkflowHelp('developer'),
    formatCheckWorkflowHelp('daily'),
  ]) {
    assert.match(helpText, /npm consumes options before `--`/u);
    assert.match(helpText, /silently drops/u);
  }
});

test('validateNpmConfigEnv refuses all stripped preview and range signals while permitting baseline npm env and default heading', () => {
  const baselineNpmEnv = {
    npm_config_cache: '/tmp/npm-cache',
    npm_config_global_prefix: '/usr',
    npm_config_globalconfig: '/etc/npmrc',
    npm_config_init_module: '/home/u/.npm-init.js',
    npm_config_local_prefix: '/repo',
    npm_config_loglevel: 'notice',
    npm_config_node_gyp: '/usr/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js',
    npm_config_noproxy: '',
    npm_config_npm_version: '10.9.8',
    npm_config_prefix: '/usr',
    npm_config_user_agent: 'npm/10.9.8 node/v22.20.0 linux x64',
    npm_config_userconfig: '/home/u/.npmrc',
  };

  const entrypoints = ['developer', 'daily', 'select-change-tests', 'push-gate-change-proof'];
  for (const entrypoint of entrypoints) {
    assert.deepEqual(validateNpmConfigEnv(entrypoint, {}), {ok: true});
    assert.deepEqual(validateNpmConfigEnv(entrypoint, baselineNpmEnv), {ok: true});
    assert.deepEqual(validateNpmConfigEnv(entrypoint, {...baselineNpmEnv, npm_config_heading: 'npm'}), {ok: true});
    assert.deepEqual(validateNpmConfigEnv(entrypoint, {...baselineNpmEnv, npm_config_heading: '  npm  '}), {ok: true});
    assert.deepEqual(validateNpmConfigEnv(entrypoint, {...baselineNpmEnv, npm_config_dry_run: 'false'}), {ok: true});
    assert.deepEqual(validateNpmConfigEnv(entrypoint, {...baselineNpmEnv, npm_config_parseable: 'true', npm_config_long: 'true'}), {ok: true});

    for (const [env, expectedPattern] of [
      [{npm_config_dry_run: 'true'}, /npm_config_dry_run \(--dry-run\) is refused/u],
      [{npm_config_preview: 'true'}, /npm_config_preview \(--preview\) is refused/u],
      [{npm_config_explain: 'true'}, /npm_config_explain \(--explain\) is refused/u],
      [{npm_config_list: 'true'}, /npm_config_list \(--list\) is refused/u],
      [{npm_config_plan: 'summary'}, /npm_config_plan \(--plan\) is refused/u],
      [{npm_config_parseable: 'true', npm_config_long: 'true', npm_config_all: 'true'}, /--plan/u],
      [{npm_config_plan_summary: 'true'}, /npm_config_plan_summary \(--plan-summary\) is refused/u],
      [{npm_config_plan_json: 'true'}, /npm_config_plan_json \(--plan-json\) is refused/u],
      [{npm_config_base: 'abc1234'}, /npm_config_base \(--base\) is refused/u],
      [{npm_config_base: 'true'}, /npm_config_base \(--base\) is refused/u],
      [{npm_config_head: 'HEAD~1'}, /npm_config_head \(--head\) is refused/u],
      [{npm_config_heading: 'HEAD~1'}, /npm_config_heading \(--head\) is refused/u],
      [{npm_config_help: 'true'}, /npm_config_help \(--help\) is refused/u],
    ]) {
      const res = validateNpmConfigEnv(entrypoint, {...baselineNpmEnv, ...env});
      assert.equal(res.ok, false, `${entrypoint} must reject ${JSON.stringify(env)}`);
      assert.match(res.error, expectedPattern);
      assert.match(res.error, /--/u);
    }
  }

  assert.equal(validateNpmConfigEnv('unknown-entrypoint', {}).ok, false);
  Reflect.defineProperty(Object.prototype, 'npm_config_dry_run', {
    configurable: true,
    value: 'true',
  });
  try {
    assert.deepEqual(validateNpmConfigEnv('daily', {}), {ok: true});
  } finally {
    Reflect.deleteProperty(Object.prototype, 'npm_config_dry_run');
  }
});
