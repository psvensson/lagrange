import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

import * as pushGate from '../../scripts/checks/push-gate-change-proof.js';
import {runDecision} from '../../scripts/checks/push-gate-change-proof.js';
import {proofMachineryChanges} from '../../scripts/checks/proof-machinery.js';
import {PROOF_MODE} from '../../scripts/checks/change-selection-constants.js';
import {
  PREREQUISITE_REFUSAL_EXIT,
  REQUIRED_DATASETS,
  REQUIRED_EXECUTABLES,
  REQUIRES_DATASET_MOVIELENS,
  REQUIRES_DOCKER,
  REQUIRES_EXEC_PREFIX,
  REQUIRES_USERNS,
  UNPARSEABLE_REQUIREMENT_PREFIX,
  UNREADABLE_REQUIREMENT_PREFIX,
  UNRESOLVABLE_REQUIREMENT_PREFIX,
} from '../../scripts/checks/test-resource-classification-constants.js';
import {
  PlacementRefusal,
  deriveTestRequirements,
  unmetRequirements,
} from '../../scripts/checks/test-resource-classification-requirements.js';
import {
  shellCommandWords,
  shellTextRequirements,
} from '../../scripts/checks/test-resource-classification-shell.js';
import {
  prepareSelectedObligations,
} from '../../scripts/checks/test-resource-classification-prerequisites.js';
import {candidateCheckout} from './push-gate-change-proof-fixture.js';
import {
  CAPABILITY_SCRIPT,
  parseCapability,
  placeTestFiles,
  runPlacedTestFiles,
} from '../../scripts/lab/probe.js';
import {runPlacedClassifiedTestFiles} from '../../scripts/run-classified-test-files.js';
import {
  EXECUTION_SECTIONS_ENV, SECTION_KIND, appendExecutionSection, describeCheckout, fileResultRecord,
} from '../../scripts/test-execution-report.js';

// The prerequisite step of the classified runner entry (sealed fix quest
// selected-obligation-prerequisites): before any test of a selection starts,
// what its files need - derived from their source now, never from a generated
// copy - is provisioned or refused by name. The entry tests run against a
// temporary checkout with injected probes, spawn and provisioning; the probe
// tests run the REAL probes against constructed environments (a PATH, a file,
// a user namespace that forbids nested ones). Nothing here touches this
// checkout's data/, a lab host, docker's daemon state or the network.

const DATASET = REQUIRES_DATASET_MOVIELENS;
const PINNED = REQUIRED_DATASETS[DATASET];
const WRONG_SHA256 = 'f'.repeat(64);
const NEEDS_DATASET = 'test/scripts/needs-dataset.test.js';
const NEEDS_USERNS = 'test/scripts/needs-userns.test.js';
const NEEDS_DOCKER = 'test/scripts/needs-docker.test.js';
const NEEDS_TOOL = 'test/scripts/needs-wasm-tools.test.js';
const ORDINARY = 'test/scripts/ordinary.test.js';
const TOOL = `${REQUIRES_EXEC_PREFIX}wasm-tools`;
const E2E_SCRIPT = 'examples/service-data-affinity/run-movielens-3node-e2e.js';
const UTF8 = 'utf8';
const root = process.cwd();
const UNSHARE = '/usr/bin/unshare';

// What each fixture file's source does: its need is derived from this text.
const SOURCES = Object.freeze({
  [NEEDS_DATASET]: 'import fs from \'node:fs\';\n' +
    'fs.readFileSync(\'data/examples/movielens-100k/u.data\');\n',
  [NEEDS_USERNS]: 'import {spawnSync} from \'node:child_process\';\n' +
    'spawnSync(\'/usr/bin/unshare\', [\'-Ur\', \'/usr/bin/true\']);\n',
  [NEEDS_DOCKER]: 'import {execFileSync} from \'node:child_process\';\n' +
    'execFileSync(\'docker\', [\'info\']);\n',
  [NEEDS_TOOL]: 'import {spawnSync} from \'node:child_process\';\n' +
    'const WASM_TOOLS = \'wasm-tools\';\nspawnSync(WASM_TOOLS, [\'--version\']);\n',
  [ORDINARY]: 'import \'node:test\';\n',
});

function put(directory, relative, text) {
  const absolute = path.join(directory, relative);
  fs.mkdirSync(path.dirname(absolute), {recursive: true});
  fs.writeFileSync(absolute, text, UTF8);
}

function temporary(t, prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  return directory;
}

// A checkout holding the package's requirement and test files whose source
// says what they need. It holds no generated classification of needs at all.
function checkout(t, files = [NEEDS_DATASET, NEEDS_USERNS, ORDINARY], {lockfile = true} = {}) {
  const directory = temporary(t, 'lagrange-prerequisites-');
  put(directory, 'package.json', JSON.stringify({engines: {node: '>=22.20.0 <23.0.0'}}));
  if (lockfile) {
    put(directory, 'package-lock.json',
      JSON.stringify({lockfileVersion: 3, packages: {'': {name: 'fixture', version: '1.0.0'}}}));
  }
  for (const file of files) put(directory, file, SOURCES[file] ?? SOURCES[ORDINARY]);
  return directory;
}

const COOL = Object.freeze({thermalSources: Object.freeze({
  sensors: () => ({'coretemp-isa-0000': {'Package id 0': {temp1_input: 40}}}),
})});

function pinLocalPlacement(t, placement) {
  const previous = process.env.LAGRANGE_PLACEMENT;
  if (placement === undefined) process.env.LAGRANGE_PLACEMENT = 'local';
  t.after(() => {
    if (previous === undefined) delete process.env.LAGRANGE_PLACEMENT;
    else process.env.LAGRANGE_PLACEMENT = previous;
  });
}

// Runs the entry on one selection. `order` records every step in the order it
// happened, so a test can say what came before the first batch.
async function runEntry(t, {files, probes = {}, provisioned = true,
  delivered = PINNED.sha256, failFast = false, nodeVersion = undefined,
  checkoutFiles = undefined, placement = undefined, lockfile = true, directory = undefined}) {
  const workDir = directory ?? checkout(t, checkoutFiles ?? files, {lockfile});
  const order = [];
  const lines = [];
  const state = {provisioned: false};
  const counts = {};
  pinLocalPlacement(t, placement);
  const counted = (name, answer) => (...args) => {
    counts[name] = (counts[name] ?? 0) + 1;
    return answer(...args);
  };
  const status = await runPlacedClassifiedTestFiles(files, {
    ...COOL,
    root: workDir,
    failFast,
    env: {...process.env, LAGRANGE_PLACEMENT: 'local'},
    write: (text) => lines.push(text),
    spawn(command, args) {
      order.push(`batch ${args.slice(2).join(' ')}`);
      return {status: 0};
    },
    placement,
    prerequisites: {
      nodeVersion,
      probes: {
        datasetSha256: counted('datasetSha256', () =>
          (state.provisioned ? delivered : null)),
        usernsAvailable: counted('usernsAvailable', () => true),
        dockerReachable: counted('dockerReachable', () => true),
        onPath: counted('onPath', () => true),
        ...probes,
      },
      provisionDataset: () => {
        order.push('provision dataset');
        state.provisioned = provisioned;
        return provisioned ? 0 : 1;
      },
    },
  });
  return {status, order, text: lines.join(''), counts, directory: workDir};
}

const batches = (run) => run.order.filter((step) => step.startsWith('batch'));

// Receipt dataset-prepared-before-execution-on-every-surface -------------------

test('witness (a): a selection that needs the dataset, in a checkout without it, prepares it before the first batch', async (t) => {
  const run = await runEntry(t, {files: [NEEDS_DATASET, ORDINARY]});
  assert.deepEqual(run.order,
    ['provision dataset', `batch ${NEEDS_DATASET} ${ORDINARY}`],
    'the dataset is provisioned, then and only then does a batch start');
  assert.equal(run.status, 0);
});

test('a selection that needs nothing provisions nothing and probes nothing', async (t) => {
  const run = await runEntry(t, {files: [ORDINARY]});
  assert.deepEqual(run.order, [`batch ${ORDINARY}`]);
  assert.deepEqual(run.counts, {}, 'no probe was asked a question nobody needs answered');
  assert.equal(run.status, 0);
});

test('a dataset already present with the pinned digest is not fetched again', async (t) => {
  const run = await runEntry(t, {
    files: [NEEDS_DATASET], probes: {datasetSha256: () => PINNED.sha256},
  });
  assert.deepEqual(run.order, [`batch ${NEEDS_DATASET}`]);
});

test('the fail-fast path prepares and refuses too: no path through the entry skips the step', async (t) => {
  const prepared = await runEntry(t, {files: [NEEDS_DATASET], failFast: true});
  assert.deepEqual(prepared.order, ['provision dataset', `batch ${NEEDS_DATASET}`]);
  const refused = await runEntry(t, {
    files: [NEEDS_USERNS], failFast: true, probes: {usernsAvailable: () => false},
  });
  assert.deepEqual(batches(refused), []);
  assert.equal(refused.status, PREREQUISITE_REFUSAL_EXIT);
});

test('a test file no manifest has ever seen runs: its need is derived from its source now', async (t) => {
  const fresh = await runEntry(t, {files: [ORDINARY]});
  assert.equal(fs.existsSync(path.join(fresh.directory, 'test/shards')), false);
  assert.equal(fresh.status, 0);
  assert.deepEqual(batches(fresh), [`batch ${ORDINARY}`]);
  const needing = await runEntry(t, {
    files: [NEEDS_DOCKER], probes: {dockerReachable: () => false},
  });
  assert.equal(needing.status, PREREQUISITE_REFUSAL_EXIT);
  assert.match(needing.text, /prerequisite-missing: docker: 1 file\(s\) need it/u);
});

test('every surface that runs tests enters through the one classified runner entry', () => {
  const read = (file) => fs.readFileSync(path.join(root, file), UTF8);
  const scripts = JSON.parse(read('package.json')).scripts;
  const runner = /scripts\/run-classified-test-files\.js/u;
  for (const name of ['test:all', 'test:fast', 'test:unit', 'test:file', 'test:cli',
    'test:safety-pregate', 'test:convergence-probes', 'test:pgwire']) {
    assert.match(scripts[name], runner, `${name} runs through the classified runner`);
  }
  assert.match(scripts.test, /scripts\/select-change-tests\.js/u);
  const select = read('scripts/select-change-tests.js');
  assert.match(select, /import \{runPlacedClassifiedTestFiles\} from '\.\/run-classified-test-files\.js'/u);
  assert.match(select, /await runPlacedClassifiedTestFiles\(\s*planTestPaths\(plan\), \{root\}\)/u,
    'land\'s selected proof runs through the entry');
  assert.match(read('scripts/checks/push-gate-change-proof.js'),
    /CLASSIFIED_RUNNER = 'scripts\/run-classified-test-files\.js'/u);
  assert.match(read('scripts/publish-head.js'),
    /import \{executeLocalCorpus\} from '\.\/checks\/local-corpus-execution\.js'/u);
  assert.match(read('scripts/checks/local-corpus-execution.js'),
    /LOCAL_CORPUS_RUNNER = 'scripts\/run-classified-test-files\.js'/u);
  assert.match(read('scripts/run-release-proof.js'),
    /CLASSIFIED_RUNNER_SCRIPT = 'scripts\/run-classified-test-files\.js'/u);
  assert.match(read('scripts/lab/probe.js'),
    /PLACEMENT_RUNNER = 'scripts\/run-classified-test-files\.js'/u);
  for (const [file, pattern] of [
    ['scripts/check-subsystem.js', /RUNNER = 'scripts\/run-classified-test-files\.js'/u],
    ['scripts/run-quest-proof.js', /TEST_RUNNER = 'scripts\/run-classified-test-files\.js'/u],
    ['scripts/dt-prove.js', /TEST_RUNNER = path\.join\('scripts', 'run-classified-test-files\.js'\)/u],
  ]) {
    assert.match(read(file), pattern, `${file} runs through the classified runner`);
    assert.doesNotMatch(read(file), /run-test-files\.js/u, `${file} no longer bypasses the entry`);
  }
  // C1: run-quest-proof propagates the classified runner's exact exit code (such as 78).
  assert.match(read('scripts/run-quest-proof.js'), /process\.exitCode = status;/u,
    'run-quest-proof preserves prerequisite refusal exit status 78');
});

test('all prerequisite classification modules are registered as proof machinery', () => {
  for (const file of [
    'scripts/checks/test-resource-classification-constants.js',
    'scripts/checks/test-resource-classification-prerequisites.js',
    'scripts/checks/test-resource-classification-requirements.js',
    'scripts/checks/test-resource-classification-shell.js',
    'scripts/checks/test-resource-classification-source.js',
  ]) {
    assert.equal(proofMachineryChanges([file]).length, 1,
      `${file} is classified by exactly one proof-machinery rule`);
  }
});

test('the dataset is provisioned by one owner: the gate holds no provisioning of its own', () => {
  assert.equal(pushGate.provisionDatasetFixtures, undefined,
    'the gate exports no provisioning');
  const gate = fs.readFileSync(path.join(root, 'scripts/checks/push-gate-change-proof.js'), UTF8);
  assert.doesNotMatch(gate, /download-movielens|sha256sum|MOVIELENS_DIGEST/u,
    'and names neither the fetcher nor the digest');
  const owners = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(path.join(root, directory), {withFileTypes: true})) {
      const relative = `${directory}/${entry.name}`;
      if (entry.isDirectory()) walk(relative);
      else if (entry.name.endsWith('.js') &&
        fs.readFileSync(path.join(root, relative), UTF8).includes('download-movielens.js')) {
        owners.push(relative);
      }
    }
  };
  walk('scripts');
  assert.deepEqual(owners, ['scripts/checks/test-resource-classification-constants.js'],
    'the fetcher is named by the dataset table alone');
});

// The gate's decision with its cone and the live three-node check.
function gateRun(t, {prepare, runLiveE2e = true, tests = [NEEDS_DOCKER],
  changedPaths = ['src/x.js'], predecessor = undefined}) {
  const scratch = temporary(t, 'gate-prerequisites-');
  const fx = candidateCheckout(t);
  const checkout = describeCheckout(fx.root);
  const events = [];
  const lines = [];
  const plan = {kind: 'SELECTED', inert: false, changedPaths,
    tests: tests.map((file) => ({path: file, reasons: ['direct-importer']})), runLiveE2e};
  const status = runDecision(plan, {mode: PROOF_MODE.CHANGE_PROOF}, {
    head: () => fx.sha,
    checkoutRoot: fx.root,
    reportRoot: scratch,
    predecessor,
    runDuplication: () => {
      events.push('duplication');
      return 0;
    },
    runCone: (planned, {env} = {}) => {
      events.push('cone');
      const sections = env?.[EXECUTION_SECTIONS_ENV];
      if (sections) {
        const runId = 'gate-prereq-cone';
        appendExecutionSection(sections, {kind: SECTION_KIND.START, runId,
          planned, argv: planned, checkout});
        appendExecutionSection(sections, {kind: SECTION_KIND.END, runId, exitStatus: 0,
          results: planned.map((file) => fileResultRecord({file, ok: true, assertions: 2}))});
      }
      return 0;
    },
    runLiveE2e: () => {
      events.push('live-e2e');
      return 0;
    },
    prepare: (files) => {
      events.push(`prepare ${files.join(' ')}`);
      return prepare(files);
    },
    write: (line) => lines.push(line),
    writeScope: () => {},
    record: () => {},
  });
  return {status, events, output: lines.join('')};
}

test('the gate prepares the union of its cone and its live check once, before the first test of either', (t) => {
  const ready = gateRun(t, {prepare: () => ({refusals: []})});
  assert.equal(ready.status, 0);
  assert.deepEqual(ready.events,
    [`prepare ${NEEDS_DOCKER} ${E2E_SCRIPT}`, 'cone', 'live-e2e']);

  // C2: when both cone files and the live script share a refused capability,
  // the gate's refusal names all union files that need it, not only the live script.
  const shared = gateRun(t, {
    tests: [NEEDS_DATASET, NEEDS_DOCKER],
    prepare: (files) => ({refusals: [
      {capability: DATASET, files: [E2E_SCRIPT, NEEDS_DATASET]},
      {capability: REQUIRES_DOCKER, files: [NEEDS_DOCKER]},
    ], files}),
  });
  assert.equal(shared.status, PREREQUISITE_REFUSAL_EXIT);
  assert.deepEqual(shared.events, [`prepare ${NEEDS_DATASET} ${NEEDS_DOCKER} ${E2E_SCRIPT}`],
    'the live check\'s missing dataset refuses before duplication or cone starts');
  assert.match(shared.output,
    new RegExp(`^# prerequisite-missing: ${DATASET}: 2 file\\(s\\) need it, nothing started: ` +
      `${E2E_SCRIPT} ${NEEDS_DATASET}$`, 'mu'),
    'C2: cone files sharing the refused capability appear in the refusal line');
  assert.doesNotMatch(shared.output, /docker/u,
    'cone-only capabilities stay excluded from the gate refusal');

  const machineWide = gateRun(t, {prepare: () => ({refusals: [
    {capability: 'node>=99.0.0', files: [NEEDS_DOCKER, E2E_SCRIPT]},
  ]})});
  assert.equal(machineWide.status, PREREQUISITE_REFUSAL_EXIT);
  assert.deepEqual(machineWide.events.slice(1), []);

  const coneOwn = gateRun(t, {prepare: () => ({refusals: [
    {capability: REQUIRES_DOCKER, files: [NEEDS_DOCKER]},
  ]})});
  assert.deepEqual(coneOwn.events.slice(1), ['cone', 'live-e2e'],
    'a cone file\'s own capability is the classified runner\'s to place or refuse');

  const withoutLive = gateRun(t, {runLiveE2e: false, prepare: () => assert.fail('no union')});
  assert.deepEqual(withoutLive.events, ['cone'],
    'without the live check the runner\'s own step is the one preparation');
});

test('a proof-machinery gate decision prepares the predecessor union and live check before proving', (t) => {
  const predTest = 'test/scripts/predecessor-selected.test.js';
  const retainedTest = 'test/scripts/retained-curated.test.js';
  const predecessor = {
    base: 'b'.repeat(40),
    retained: {required: [retainedTest], outstanding: []},
    plan: () => ({kind: 'PRECISE', refusalCode: null, refusals: [], runLiveE2e: true,
      tests: [{path: predTest}]}),
    planTestPaths: (plan) => plan.tests.map((entry) => entry.path),
    runFiles: () => assert.fail('predecessor must not run after prerequisite refusal'),
    report: {},
  };
  const refused = gateRun(t, {
    changedPaths: ['scripts/checks/daily-change-selection.js'],
    tests: [NEEDS_DATASET],
    runLiveE2e: false,
    predecessor,
    prepare: (files) => ({refusals: [{capability: DATASET, files: [E2E_SCRIPT, NEEDS_DATASET]}],
      files}),
  });
  assert.equal(refused.status, PREREQUISITE_REFUSAL_EXIT);
  assert.deepEqual(refused.events, [
    `prepare ${NEEDS_DATASET} ${predTest} ${retainedTest} ${E2E_SCRIPT}`,
  ], 'union includes candidate, predecessor, retained and live E2E before predecessor runs');
  assert.match(refused.output, /2 file\(s\) need it/u);

  // B3: a machinery range where neither candidate nor predecessor owes live E2E
  // prepares the predecessor union without injecting MOVIELENS_3NODE_E2E_SCRIPT.
  const noLivePredecessor = {
    ...predecessor,
    plan: () => ({kind: 'PRECISE', refusalCode: null, refusals: [], runLiveE2e: false,
      tests: [{path: predTest}]}),
  };
  const noLiveRefused = gateRun(t, {
    changedPaths: ['scripts/checks/daily-change-selection.js'],
    tests: [NEEDS_DOCKER],
    runLiveE2e: false,
    predecessor: noLivePredecessor,
    prepare: (files) => ({refusals: [{capability: REQUIRES_DOCKER, files: [NEEDS_DOCKER]}], files}),
  });
  assert.equal(noLiveRefused.status, PREREQUISITE_REFUSAL_EXIT);
  assert.deepEqual(noLiveRefused.events, [
    `prepare ${NEEDS_DOCKER} ${predTest} ${retainedTest}`,
  ], 'machinery range with runLiveE2e:false on both plans must not inject MOVIELENS_3NODE_E2E_SCRIPT');
});

test('the live check\'s own need is derived from its source: it reads the pinned dataset', () => {
  const derived = deriveTestRequirements(root, [E2E_SCRIPT]);
  assert.match(derived[E2E_SCRIPT]?.[DATASET] ?? '', /\.js:\d+$/u);
});

// Receipt missing-prerequisite-refuses-by-name-in-seconds -------------------

test('witness (a2): a dataset that cannot be provisioned refuses by name and starts no test', async (t) => {
  const run = await runEntry(t, {files: [NEEDS_DATASET, ORDINARY], provisioned: false});
  assert.deepEqual(batches(run), [], 'no test started on a selection whose prerequisite is missing');
  assert.equal(run.status, PREREQUISITE_REFUSAL_EXIT, 'a refused selection is never green');
  assert.match(run.text,
    new RegExp(`^# prerequisite-missing: ${DATASET}: 1 file\\(s\\) need it, nothing started: ` +
      `${NEEDS_DATASET}$`, 'mu'), 'the refusal names the prerequisite and the file that needs it');
  assert.ok(!run.text.includes(ORDINARY), 'and not a file that does not');
});

test('a dataset with the wrong digest is refused by name, never accepted as present', async (t) => {
  const run = await runEntry(t, {
    files: [NEEDS_DATASET], probes: {datasetSha256: () => WRONG_SHA256},
  });
  assert.deepEqual(batches(run), []);
  assert.equal(run.status, PREREQUISITE_REFUSAL_EXIT);
  assert.ok(run.text.includes(DATASET));
  assert.ok(!run.order.includes('provision dataset'),
    'a present file with other bytes is refused, never overwritten');
});

test('a fetch that delivers other bytes is refused by name, and the pinned bytes run', async (t) => {
  const wrong = await runEntry(t, {files: [NEEDS_DATASET], delivered: WRONG_SHA256});
  assert.deepEqual(wrong.order, ['provision dataset'], 'it was fetched and then judged');
  assert.equal(wrong.status, PREREQUISITE_REFUSAL_EXIT);
  assert.ok(wrong.text.includes(DATASET));
  const pinned = await runEntry(t, {files: [NEEDS_DATASET]});
  assert.equal(pinned.status, 0, 'the control: the pinned bytes run');
});

test('witness (b): a selection that enters a user namespace on a host whose probe says it cannot refuses by name', async (t) => {
  const run = await runEntry(t, {
    files: [NEEDS_USERNS, ORDINARY], probes: {usernsAvailable: () => false},
  });
  assert.deepEqual(batches(run), [], 'no test started on a host without the capability');
  assert.equal(run.status, PREREQUISITE_REFUSAL_EXIT);
  assert.match(run.text,
    new RegExp('^# prerequisite-missing: userns: 1 file\\(s\\) need it, nothing started: ' +
      `${NEEDS_USERNS}$`, 'mu'));
});

test('docker, a missing executable, an old node and an unreadable lock file each refuse by name', async (t) => {
  const docker = await runEntry(t, {
    files: [NEEDS_DOCKER, ORDINARY], probes: {dockerReachable: () => false},
  });
  assert.deepEqual(batches(docker), []);
  assert.ok(docker.text.includes(`prerequisite-missing: ${REQUIRES_DOCKER}: 1 file(s)`));
  assert.ok(docker.text.includes(NEEDS_DOCKER));

  const tool = await runEntry(t, {files: [NEEDS_TOOL, ORDINARY], probes: {onPath: () => false}});
  assert.deepEqual(batches(tool), []);
  assert.ok(tool.text.includes(`prerequisite-missing: ${TOOL}: 1 file(s)`));
  assert.ok(tool.text.includes(NEEDS_TOOL));

  const old = await runEntry(t, {files: [ORDINARY], nodeVersion: 'v20.11.0'});
  assert.deepEqual(batches(old), []);
  assert.equal(old.status, PREREQUISITE_REFUSAL_EXIT);
  assert.ok(old.text.includes('prerequisite-missing: node>=22.20.0 <23.0.0'));
  assert.ok(old.text.includes(ORDINARY), 'the whole selection is named: the machine as a whole lacks it');

  const tooNew = await runEntry(t, {files: [ORDINARY], nodeVersion: 'v23.0.0'});
  assert.deepEqual(batches(tooNew), []);
  assert.equal(tooNew.status, PREREQUISITE_REFUSAL_EXIT);
  assert.ok(tooNew.text.includes('prerequisite-missing: node>=22.20.0 <23.0.0'));

  const unlocked = await runEntry(t, {files: [ORDINARY], lockfile: false});
  assert.deepEqual(batches(unlocked), []);
  assert.equal(unlocked.status, PREREQUISITE_REFUSAL_EXIT);
  assert.match(unlocked.text,
    /^# prerequisite-missing: readable:package-lock\.json: 1 file\(s\) need it, nothing started: /mu);
});

test('R2 fail-closed: unreadable, missing, unresolvable and lexically broken files refuse with status 78, never {}', async (t) => {
  const directory = checkout(t, []);
  // f1b: unterminated template literal before spawn; also unterminated string and block comment.
  const f1b = 'test/faildir/f1b-unterminated-template.test.js';
  const f1s = 'test/faildir/f1s-unterminated-string.test.js';
  const f1c = 'test/faildir/f1c-unterminated-comment.test.js';
  put(directory, f1b, 'const broken = `unterminated\nimport {spawnSync} from \'node:child_process\';\nspawnSync(\'psql\', [\'-V\']);\n');
  put(directory, f1s, 'const broken = \'unterminated\nimport \'node:test\';\n');
  put(directory, f1c, '/* unterminated block comment\nimport \'node:test\';\n');
  // f2: unreadable helper imported by a valid test.
  const f2Helper = 'test/faildir/unreadable-helper.js';
  const f2 = 'test/faildir/f2-unreadable-helper.test.js';
  put(directory, f2Helper, 'export function run() {}\n');
  put(directory, f2, 'import {run} from \'./unreadable-helper.js\';\nrun();\n');
  // f3: unreadable selected test file.
  const f3 = 'test/faildir/f3-unreadable-selected.test.js';
  put(directory, f3, 'import \'node:test\';\n');
  // f4: relative import of a missing module.
  const f4 = 'test/faildir/f4-missing-import.test.js';
  put(directory, f4, 'import \'./does-not-exist.js\';\n');
  // f5: directory import.
  const f5 = 'test/faildir/f5-directory-import.test.js';
  fs.mkdirSync(path.join(directory, 'test/faildir/subdir'), {recursive: true});
  put(directory, f5, 'import \'./subdir\';\n');
  // f6: nonexistent selected file.
  const f6 = 'test/faildir/f6-nonexistent.test.js';

  fs.chmodSync(path.join(directory, f2Helper), 0o000);
  fs.chmodSync(path.join(directory, f3), 0o000);

  const cases = [
    [f1b, `${UNPARSEABLE_REQUIREMENT_PREFIX}${f1b}`],
    [f1s, `${UNPARSEABLE_REQUIREMENT_PREFIX}${f1s}`],
    [f1c, `${UNPARSEABLE_REQUIREMENT_PREFIX}${f1c}`],
    [f2, `${UNREADABLE_REQUIREMENT_PREFIX}${f2Helper}`],
    [f3, `${UNREADABLE_REQUIREMENT_PREFIX}${f3}`],
    [f4, `${UNRESOLVABLE_REQUIREMENT_PREFIX}./does-not-exist.js`],
    [f5, `${UNRESOLVABLE_REQUIREMENT_PREFIX}./subdir`],
    [f6, `${UNREADABLE_REQUIREMENT_PREFIX}${f6}`],
  ];
  try {
    for (const [file, expectedCapability] of cases) {
      const derived = deriveTestRequirements(directory, [file]);
      assert.ok(Object.hasOwn(derived[file] ?? {}, expectedCapability),
        `${file} derives typed failure ${expectedCapability}, got ${JSON.stringify(derived)}`);
      const prepared = prepareSelectedObligations([file], {root: directory});
      assert.equal(prepared.ready, false, `${file} is refused`);
      assert.deepEqual(prepared.refusals, [{capability: expectedCapability, files: [file]}]);
      let discovered = false;
      const entry = await runEntry(t, {
        files: [file],
        directory,
        placement: {
          env: {},
          commitAt: () => 'a'.repeat(40),
          checkBase: () => null,
          discover: async () => {
            discovered = true;
            return {machines: [], record: async () => {}};
          },
        },
      });
      assert.equal(entry.status, PREREQUISITE_REFUSAL_EXIT, `${file} exits 78 through runner`);
      assert.equal(discovered, false, `${file} refuses before lab discovery`);
      assert.deepEqual(batches(entry), [], `${file} starts no batch`);
      assert.ok(entry.text.includes(`prerequisite-missing: ${expectedCapability}: 1 file(s)`),
        `${file} names ${expectedCapability}: ${entry.text}`);
    }
  } finally {
    fs.chmodSync(path.join(directory, f2Helper), 0o644);
    fs.chmodSync(path.join(directory, f3), 0o644);
  }
});

test('the step asks each probe once per capability, however many files need it, in well under a second', async (t) => {
  const many = Array.from({length: 600}, (_, index) => `test/scripts/many-${index}.test.js`);
  const directory = checkout(t, []);
  const everything = `${SOURCES[NEEDS_DATASET]}${SOURCES[NEEDS_USERNS]}` +
    `${SOURCES[NEEDS_DOCKER]}${SOURCES[NEEDS_TOOL]}`;
  for (const file of many) put(directory, file, everything);
  const counts = {};
  const counted = (name, answer) => () => {
    counts[name] = (counts[name] ?? 0) + 1;
    return answer;
  };
  const started = process.hrtime.bigint();
  const prepared = prepareSelectedObligations(many, {
    root: directory,
    probes: {datasetSha256: counted('datasetSha256', PINNED.sha256),
      usernsAvailable: counted('usernsAvailable', true),
      dockerReachable: counted('dockerReachable', true), onPath: counted('onPath', true)},
  });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(prepared.ready, true);
  assert.deepEqual(prepared.requires[many[0]], [DATASET, REQUIRES_DOCKER, TOOL, REQUIRES_USERNS]);
  assert.deepEqual(counts, {usernsAvailable: 1, dockerReachable: 1, datasetSha256: 1, onPath: 1},
    'one answer per capability');
  assert.ok(elapsedMs < 1000, `preparing 600 needing files took ${elapsedMs} ms`);
});

// The real probes, on this machine, in constructed environments ----------------

function executableIn(t, name) {
  const directory = temporary(t, 'lagrange-path-');
  fs.writeFileSync(path.join(directory, name), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  return directory;
}

test('the real executable probe finds a tool on the PATH it is given, and not on one without it', (t) => {
  const directory = checkout(t, [NEEDS_TOOL]);
  const found = prepareSelectedObligations([NEEDS_TOOL],
    {root: directory, env: {PATH: executableIn(t, 'wasm-tools')}});
  assert.equal(found.ready, true);
  const empty = temporary(t, 'lagrange-empty-path-');
  const missing = prepareSelectedObligations([NEEDS_TOOL], {root: directory, env: {PATH: empty}});
  assert.deepEqual(missing.refusals, [{capability: TOOL, files: [NEEDS_TOOL]}]);
  const notExecutable = temporary(t, 'lagrange-mode-path-');
  fs.writeFileSync(path.join(notExecutable, 'wasm-tools'), '#!/bin/sh\n', {mode: 0o644});
  assert.equal(prepareSelectedObligations([NEEDS_TOOL],
    {root: directory, env: {PATH: notExecutable}}).ready, false, 'a file that cannot execute is not a tool');
});

test('R1 real CLI: without jq on PATH, summarize-distributed-failure-report refuses with exit 78 naming exec:jq', (t) => {
  const binDir = temporary(t, 'lagrange-no-jq-');
  fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
  fs.writeFileSync(path.join(binDir, 'rg'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  const target = 'test/scripts/summarize-distributed-failure-report.test.js';
  const result = spawnSync(
    process.execPath,
    ['scripts/run-classified-test-files.js', target],
    {cwd: root, encoding: UTF8, env: {PATH: binDir, LAGRANGE_PLACEMENT: 'local'}},
  );
  assert.equal(result.status, PREREQUISITE_REFUSAL_EXIT,
    `expected exit 78, got ${result.status}: ${result.stdout}${result.stderr}`);
  assert.match(result.stdout,
    new RegExp(`^# prerequisite-missing: exec:jq: 1 file\\(s\\) need it, nothing started: ${target}$`, 'mu'));
});

const ISOLATED_RUNNER_LINKS = Object.freeze([
  'node_modules', 'package.json', 'package-lock.json', 'scripts/checks', 'scripts/lab',
  'scripts/entrypoint-identity.js', 'scripts/test-retry-policy.js',
  'scripts/predecessor-progress-constants.js', 'scripts/predecessor-progress-binding.js',
  'scripts/predecessor-progress-retention.js', 'scripts/release-proof-obligations.js',
  'scripts/plan-test-lane.js', 'scripts/run-test-files.js', 'scripts/test-dispatch-gate.js',
  'scripts/test-machine-factor.js', 'scripts/test-execution-report.js',
  'scripts/test-execution-invocation-dispatch.js', 'scripts/proof-authority.js',
]);

function createIsolatedRunnerCheckout(t, prefix, target, extraCopies = []) {
  const isolatedRoot = temporary(t, prefix);
  fs.mkdirSync(path.join(isolatedRoot, 'scripts'), {recursive: true});
  fs.mkdirSync(path.join(isolatedRoot, 'test/scripts'), {recursive: true});
  for (const file of [
    ...extraCopies,
    'scripts/run-classified-test-files.js',
    'scripts/summarize-distributed-failure-report.sh',
    target,
  ]) {
    fs.copyFileSync(path.join(root, file), path.join(isolatedRoot, file));
  }
  for (const link of ISOLATED_RUNNER_LINKS) {
    fs.symlinkSync(path.join(root, link), path.join(isolatedRoot, link));
  }
  return isolatedRoot;
}

test('B1: classified runner reads >128 KB --stdin without EAGAIN and run-quest-proof propagates exit 78', (t) => {
  const target = 'test/scripts/summarize-distributed-failure-report.test.js';
  const binDir = temporary(t, 'lagrange-large-stdin-no-jq-');
  fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
  for (const tool of ['helm', 'wasm-tools', 'psql', 'java', 'rg', 'docker', 'git']) {
    fs.writeFileSync(path.join(binDir, tool), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  }

  // Build an isolated checkout with 2,500 tiny synthetic .test.js files plus the
  // real jq-requiring target so --stdin exceeds 140 KiB and exercises real
  // prepareSelectedObligations + exec:jq exit 78 refusal without parsing the
  // entire 3,127-file repo src/ closure.
  const stdinRoot = createIsolatedRunnerCheckout(t, 'lagrange-large-stdin-', target);
  const syntheticDir = path.join(stdinRoot, 'test/scripts/stdin-synthetic');
  fs.mkdirSync(syntheticDir, {recursive: true});
  const syntheticFiles = [];
  for (let index = 0; index < 2500; index += 1) {
    const file = `test/scripts/stdin-synthetic/large-stdin-obligation-${String(index).padStart(4, '0')}.test.js`;
    syntheticFiles.push(file);
    fs.writeFileSync(path.join(stdinRoot, file), SOURCES[ORDINARY], UTF8);
  }
  const corpusFiles = [...syntheticFiles, target];
  put(stdinRoot, 'test/shards/resource-classes.json', JSON.stringify({
    classes: Object.fromEntries(corpusFiles.map((file) => [file, 'ordinary'])),
  }));
  const largeInput = `${corpusFiles.join('\n')}\n`;
  assert.ok(Buffer.byteLength(largeInput, UTF8) > 140 * 1024,
    `stdin payload must exceed 140 KB (got ${Buffer.byteLength(largeInput, UTF8)} bytes)`);
  const runnerResult = spawnSync(
    process.execPath,
    ['scripts/run-classified-test-files.js', '--stdin'],
    {cwd: stdinRoot, input: largeInput, encoding: UTF8, env: {PATH: binDir, LAGRANGE_PLACEMENT: 'local'}},
  );
  assert.equal(runnerResult.status, PREREQUISITE_REFUSAL_EXIT,
    `large --stdin must refuse cleanly with 78, not EAGAIN: ${runnerResult.stdout}${runnerResult.stderr}`);
  assert.doesNotMatch(runnerResult.stderr, /EAGAIN/u);
  assert.match(runnerResult.stdout, /^# prerequisite-missing: exec:jq:/mu);

  // Live run-quest-proof.js invocation in an isolated checkout without jq on
  // PATH propagates exact exit 78 (not 1) without touching repo data/ or network.
  const questRoot = createIsolatedRunnerCheckout(
    t, 'lagrange-quest-proof-', target, ['scripts/run-quest-proof.js'],
  );
  const questProofResult = spawnSync(
    process.execPath,
    ['scripts/run-quest-proof.js', '--changed', target],
    {cwd: questRoot, encoding: UTF8, env: {PATH: binDir, LAGRANGE_PLACEMENT: 'local'}},
  );
  assert.equal(questProofResult.status, PREREQUISITE_REFUSAL_EXIT,
    `run-quest-proof must propagate exit 78: ${questProofResult.stdout}${questProofResult.stderr}`);
  assert.doesNotMatch(questProofResult.stderr, /EAGAIN/u);
  assert.match(questProofResult.stdout,
    new RegExp(`^# prerequisite-missing: exec:jq: 1 file\\(s\\) need it, nothing started: ${target}$`, 'mu'));
});

test('B2: shell scanner handles quoted subshells, backticks, heredoc quoting, timeout flags and command --', () => {
  // 1. Piped and chained commands inside quoted $(...) and backticks.
  assert.deepEqual(shellTextRequirements('val="$(cat foo | jq -r .a)"'), ['exec:jq']);
  assert.deepEqual(shellTextRequirements('val="$(true && jq -r .a)"'), ['exec:jq']);
  assert.deepEqual(shellTextRequirements('val="`cat foo | jq -r .a`"'), ['exec:jq']);
  assert.deepEqual(shellTextRequirements('echo \'$(cat foo | jq -r .a)\''), [],
    'single quotes prevent subshell expansion');

  // 2. Quoted "<<EOF" never opens a heredoc; backslash-escaped <<\EOF does open one.
  assert.deepEqual(shellTextRequirements('echo "<<EOF"\ndocker ps\n'), [REQUIRES_DOCKER]);
  assert.deepEqual(shellTextRequirements('cat <<\\EOF\ndocker ps\nEOF\n'), []);
  assert.deepEqual(shellTextRequirements('cat <<-\\EOF\n\tdocker ps\n\tEOF\n'), []);
  assert.deepEqual(shellTextRequirements('cat <<\\EOF\ndocker ps\nEOF\npsql -V\n'), ['exec:psql']);

  // 3. timeout with arg-taking flags (-s, -k, --signal, --kill-after).
  assert.deepEqual(shellTextRequirements('timeout -s KILL 30 docker info'), [REQUIRES_DOCKER]);
  assert.deepEqual(shellTextRequirements('timeout -k 5s --signal TERM 30 psql -V'), ['exec:psql']);
  assert.deepEqual(shellTextRequirements('timeout --kill-after 10 -- 30 jq .'), ['exec:jq']);

  // 4. command -- and command -p -- skip options to the real utility; command -v stays ignored.
  assert.deepEqual(shellTextRequirements('command -- docker info'), [REQUIRES_DOCKER]);
  assert.deepEqual(shellTextRequirements('command -p -- psql -V'), ['exec:psql']);
  assert.deepEqual(shellTextRequirements('command -v docker'), []);
  assert.deepEqual(shellTextRequirements('command -p -v docker'), []);
  assert.ok(shellCommandWords('val="$(cat foo | jq -r .a)"').some((entry) => entry.word === 'jq'));
});

test('the real docker probe asks docker: on a PATH without docker the answer is no', (t) => {
  const directory = checkout(t, [NEEDS_DOCKER]);
  const empty = temporary(t, 'lagrange-no-docker-');
  const prepared = prepareSelectedObligations([NEEDS_DOCKER],
    {root: directory, env: {PATH: empty}});
  assert.equal(prepared.capability.dockerReachable, false);
  assert.deepEqual(prepared.refusals, [{capability: REQUIRES_DOCKER, files: [NEEDS_DOCKER]}]);
});

test('the real dataset probe reads the digest of the bytes there, and a file with other bytes is refused', (t) => {
  const directory = checkout(t, [NEEDS_DATASET]);
  const bytes = 'not the ratings\n';
  put(directory, PINNED.file, bytes);
  const prepared = prepareSelectedObligations([NEEDS_DATASET], {
    root: directory, provisionDataset: () => assert.fail('a present file is never fetched over'),
  });
  assert.equal(prepared.capability[PINNED.probeKey],
    createHash('sha256').update(bytes).digest('hex'), 'the digest of what is there');
  assert.deepEqual(prepared.refusals, [{capability: DATASET, files: [NEEDS_DATASET]}]);
  assert.equal(unmetRequirements({[PINNED.probeKey]: PINNED.sha256}, [DATASET]).length, 0,
    'the pinned digest is the dataset');
});

function inNamespaceWithoutNested(command, args) {
  return spawnSync('/usr/bin/unshare', ['-Ur', '/bin/sh', '-c',
    'echo 0 > /proc/sys/user/max_user_namespaces && exec "$0" "$@"', command, ...args],
  {encoding: UTF8});
}

test('the real user-namespace probe enters one: yes here, no where nested namespaces are forbidden', (t) => {
  const directory = checkout(t, [NEEDS_USERNS]);
  assert.equal(prepareSelectedObligations([NEEDS_USERNS], {root: directory}).ready, true,
    'this machine enters a user namespace (the selection itself needs one)');
  const step = pathToFileURL(path.join(root,
    'scripts/checks/test-resource-classification-prerequisites.js')).href;
  const script = `const {prepareSelectedObligations} = await import(${JSON.stringify(step)});\n` +
    `const prepared = prepareSelectedObligations([${JSON.stringify(NEEDS_USERNS)}], ` +
    `{root: ${JSON.stringify(directory)}});\n` +
    'process.stdout.write(JSON.stringify(prepared.refusals));\n';
  const forbidden = inNamespaceWithoutNested(process.execPath, ['--input-type=module', '-e', script]);
  assert.equal(forbidden.status, 0, forbidden.stderr);
  assert.deepEqual(JSON.parse(forbidden.stdout),
    [{capability: REQUIRES_USERNS, files: [NEEDS_USERNS]}]);
});

test('the lab probe line enters a namespace too, and its answer parses to what it observed', () => {
  const lines = CAPABILITY_SCRIPT.split('\n');
  const probeScript = [lines.find((line) => line.startsWith('say()')),
    lines.find((line) => line.includes('say userns'))].join('\n');
  const here = spawnSync('/bin/sh', ['-c', probeScript], {encoding: UTF8});
  assert.equal(parseCapability(here.stdout).usernsAvailable, true);
  const forbidden = inNamespaceWithoutNested('/bin/sh', ['-c', probeScript]);
  assert.equal(forbidden.status, 0, forbidden.stderr);
  assert.equal(parseCapability(forbidden.stdout).usernsAvailable, false);
  assert.equal(parseCapability('').usernsAvailable, null, 'no line is no answer');
});

// Placement: a file goes only to a host whose probe answer satisfies it ------

const MINUTE = 60 * 1000;
const lab = (name, capability, speed = 1) =>
  ({name, controller: false, speed, avoid: [], capability});
const controllerMachine = (capability) =>
  ({name: '(controller)', controller: true, speed: 1, capability});

test('a file is sent only to a machine whose probe answer satisfies what it requires', () => {
  const costs = [
    {file: 'a.test.js', ms: 4 * MINUTE, jobs: 1, requires: [TOOL]},
    {file: 'b.test.js', ms: 4 * MINUTE, jobs: 1, requires: []},
  ];
  const withTool = lab('with-tool', {tools: {'wasm-tools': true}});
  const without = lab('without', {tools: {'wasm-tools': false}});
  const shards = placeTestFiles(costs, [controllerMachine({tools: {}}), without, withTool]);
  const where = Object.fromEntries(shards.flatMap((shard) =>
    shard.files.map((file) => [file, shard.machine.name])));
  assert.equal(where['a.test.js'], 'with-tool', 'the requiring file goes where the tool is');
  assert.notEqual(where['b.test.js'], undefined);
});

test('every file no admitted machine satisfies is named in one refusal, with only what is missing', () => {
  const costs = [
    {file: 'needs-ns.test.js', ms: 4 * MINUTE, jobs: 1, requires: [REQUIRES_USERNS]},
    {file: 'needs-ns-too.test.js', ms: MINUTE, jobs: 1, requires: [REQUIRES_USERNS]},
    {file: 'needs-docker-and-ns.test.js', ms: MINUTE, jobs: 1,
      requires: [REQUIRES_DOCKER, REQUIRES_USERNS]},
    {file: 'needs-tool.test.js', ms: MINUTE, jobs: 1, requires: [TOOL]},
    {file: 'plain.test.js', ms: MINUTE, jobs: 1, requires: []},
  ];
  assert.throws(
    () => placeTestFiles(costs, [controllerMachine({usernsAvailable: false}),
      lab('lab', {usernsAvailable: false, dockerReachable: true, tools: {}})]),
    (error) => {
      assert.ok(error instanceof PlacementRefusal);
      assert.deepEqual(error.refusals, [
        {capability: TOOL, files: ['needs-tool.test.js']},
        {capability: REQUIRES_USERNS,
          files: ['needs-docker-and-ns.test.js', 'needs-ns-too.test.js', 'needs-ns.test.js']},
      ]);
      return true;
    });
  assert.throws(
    () => placeTestFiles([costs[2]], [controllerMachine({}),
      lab('docker', {dockerReachable: true}), lab('ns', {usernsAvailable: true})]),
    (error) => error.refusals[0].capability === `${REQUIRES_DOCKER}+${REQUIRES_USERNS}`);
});

test('the only machine that satisfies a file is never dropped for being idle', () => {
  const costs = [
    {file: 'big.test.js', ms: 4 * MINUTE, jobs: 1, requires: []},
    {file: 'small.test.js', ms: 1000, jobs: 1, requires: [REQUIRES_USERNS]},
  ];
  const shards = placeTestFiles(costs, [controllerMachine({usernsAvailable: false}),
    lab('lab', {usernsAvailable: true})]);
  const small = shards.find((shard) => shard.files.includes('small.test.js'));
  assert.equal(small.machine.name, 'lab');
});

test('a placed run runs the files the controller cannot run on a lab machine, and the rest here', async () => {
  const costs = (files) => files.map((file) => ({file, ms: 4 * MINUTE, jobs: 1, lane: 'ordinary',
    requires: file === 'needs-docker.test.js' ? [REQUIRES_DOCKER] : []}));
  const files = ['needs-docker.test.js', 'plain-a.test.js', 'plain-b.test.js'];
  const sentRemote = [];
  const ranLocal = [];
  const status = await runPlacedTestFiles(files, {
    env: {},
    write: () => {},
    planCosts: costs,
    runLocal: (planned) => {
      ranLocal.push(...planned);
      return 0;
    },
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => 'a'.repeat(40),
    controllerCapability: {dockerReachable: false},
    discover: async () => ({machines: [lab('lab', {dockerReachable: true}, 1)],
      record: async () => {}}),
    runRemote: (shard) => {
      sentRemote.push(...shard.files);
      return {done: Promise.resolve({status: 0,
        log: shard.files.map((file) => `ok ${file} (1 assertions, 5ms)`).join('\n')})};
    },
  });
  assert.equal(status, 0);
  assert.ok(sentRemote.includes('needs-docker.test.js'), 'the docker file went to the docker host');
  assert.ok(!ranLocal.includes('needs-docker.test.js'), 'and never ran here');
});

function placedSelection(t, needing) {
  const plain = Array.from({length: 150}, (_, index) => `test/scripts/plain-${index}.test.js`);
  return {files: [...needing, ...plain], checkoutFiles: [...needing, ...plain]};
}

test('through the entry, files no machine can run refuse by name with status, not an exception, and nothing is sent', async (t) => {
  const sent = [];
  let discovered = false;
  const run = await runEntry(t, {
    ...placedSelection(t, [NEEDS_USERNS, NEEDS_DOCKER]),
    probes: {usernsAvailable: () => false, dockerReachable: () => false},
    placement: {
      env: {},
      commitAt: () => 'a'.repeat(40),
      checkBase: () => null,
      controllerHeadroom: () => ({fit: true, reason: null}),
      discover: async () => {
        discovered = true;
        return {machines: [lab('lab', {usernsAvailable: false,
          dockerReachable: false, tools: {}})], record: async () => {}};
      },
      runRemote: (shard) => {
        sent.push(shard);
        return {done: Promise.resolve({status: 0, log: ''})};
      },
    },
  });
  assert.equal(discovered, true, 'the selection was large enough to be placed');
  assert.equal(run.status, PREREQUISITE_REFUSAL_EXIT);
  assert.deepEqual(sent, []);
  assert.deepEqual(batches(run), []);
  assert.match(run.text, /^# prerequisite-missing: docker: 1 file\(s\) need it, nothing started: test\/scripts\/needs-docker\.test\.js$/mu);
  assert.match(run.text, /^# prerequisite-missing: userns: 1 file\(s\) need it, nothing started: test\/scripts\/needs-userns\.test\.js$/mu);
});

test('through the entry, a machine-wide refusal is final: no lab machine is even asked', async (t) => {
  let discovered = false;
  const run = await runEntry(t, {
    ...placedSelection(t, []),
    nodeVersion: 'v20.11.0',
    placement: {
      env: {},
      commitAt: () => 'a'.repeat(40),
      checkBase: () => null,
      controllerHeadroom: () => ({fit: true, reason: null}),
      discover: async () => {
        discovered = true;
        return {machines: [lab('lab', {})], record: async () => {}};
      },
      runRemote: () => assert.fail('nothing is sent'),
    },
  });
  assert.equal(run.status, PREREQUISITE_REFUSAL_EXIT);
  assert.equal(discovered, false);
  assert.match(run.text, /prerequisite-missing: node>=22\.20\.0 <23\.0\.0: 150 file\(s\)/u);

  const unlocked = await runEntry(t, {
    ...placedSelection(t, []),
    lockfile: false,
    placement: {
      env: {},
      commitAt: () => 'a'.repeat(40),
      checkBase: () => null,
      controllerHeadroom: () => ({fit: true, reason: null}),
      discover: async () => {
        discovered = true;
        return {machines: [lab('lab', {})], record: async () => {}};
      },
      runRemote: () => assert.fail('nothing is sent'),
    },
  });
  assert.equal(unlocked.status, PREREQUISITE_REFUSAL_EXIT);
  assert.equal(discovered, false);
  assert.match(unlocked.text, /prerequisite-missing: readable:package-lock\.json: 150 file\(s\)/u);
});

// Receipt capability-declared-in-classification -------------------------------

test('the classification derives what the censused tests need, including constants, helpers, shell scripts and wrappers', () => {
  const files = [
    'test/scripts/nightly-controller-install.test.js',
    'test/scripts/nightly-lab-execution.test.js',
    'test/examples/movielens-3node-e2e.test.js',
    'test/distributed/harness/__tests__/scenario-b-live-product-qualification.test.js',
    'test/runtime/movielens-public-request-component-validation.test.js',
    'test/compatibility/pgwire-client-compat.test.js',
    'test/integration/pgwire-command-tag-real-engine.integration.test.js',
    'test/helm/lagrange-node-admin-default-deny.test.js',
    'test/scripts/publish-head.test.js',
    'test/scripts/lab-fleet-discovery.test.js',
    'test/address/address-manager.test.js',
    // R1: executed shell scripts needing jq, and local sh -c wrapper needing docker.
    'test/scripts/summarize-distributed-failure-report.test.js',
    'test/distributed/harness/__tests__/distributed-failure-analyzer-load-metrics-fallback.test.js',
    'test/distributed/harness/__tests__/real-product-postgres-sync-ha-standby.test.js',
  ];
  const derived = deriveTestRequirements(root, files);
  const needs = (file) => Object.keys(derived[file] ?? {});
  assert.deepEqual(needs(files[0]), ['exec:jq', REQUIRES_USERNS]);
  assert.ok(needs(files[1]).includes(DATASET), 'the test whose land failed with ENOENT needs the dataset');
  assert.ok(needs(files[2]).includes(DATASET), 'the E2E that returned silently without the file needs it');
  assert.deepEqual(needs(files[3]), [REQUIRES_DOCKER]);
  assert.ok(needs(files[4]).includes(TOOL));
  assert.deepEqual(needs(files[5]), ['exec:psql']);
  assert.deepEqual(needs(files[6]), ['exec:psql']);
  assert.ok(needs(files[7]).includes('exec:helm'));
  assert.deepEqual(needs(files[8]), []);
  assert.deepEqual(needs(files[9]), []);
  assert.deepEqual(needs(files[10]), [], 'an ordinary test needs nothing');
  assert.ok(needs(files[11]).includes('exec:jq'), 'R1: summarize-distributed-failure-report needs exec:jq');
  assert.ok(needs(files[12]).includes('exec:jq'), 'R1: distributed-failure-analyzer needs exec:jq');
  assert.deepEqual(needs(files[13]), [REQUIRES_DOCKER], 'R1: postgres sync HA standby needs docker');
  assert.match(derived[files[5]]['exec:psql'], /^test\/compatibility\/pgwire-client-compat\.test\.js:\d+$/u,
    'each need names the place that needs it');
});

test('a need is a spawn or a read that the test reaches, through a constant, a helper, a shell script or a wrapper', (t) => {
  const directory = temporary(t, 'lagrange-derivation-');
  const files = {
    'test/a/constant.test.js': 'import {execFile} from \'node:child_process\';\n' +
      'const PSQL_COMMAND = \'psql\';\nexecFile(PSQL_COMMAND, [\'-c\', \'select 1\']);\n',
    'test/a/member.test.js': 'import {spawnSync} from \'node:child_process\';\n' +
      'const BUILD = Object.freeze({COMMAND: \'docker\'});\nspawnSync(BUILD.COMMAND, [\'build\']);\n',
    'test/a/imported-constant.test.js': 'import {spawn} from \'node:child_process\';\n' +
      'import {HELM} from \'./helpers/names.js\';\nspawn(HELM, [\'template\']);\n',
    'test/a/helpers/names.js': 'export const HELM = \'/usr/local/bin/helm\';\n',
    'test/a/helper-user.test.js': 'import {render} from \'../../scripts/render.js\';\nrender();\n',
    'scripts/render.js': 'import {spawnSync} from \'node:child_process\';\n' +
      'const JAVA = \'java\';\nexport function render() { return run(); }\n' +
      'function run() { return spawnSync(JAVA, [\'-version\']); }\n' +
      'export function pure() { return 1; }\n',
    'test/a/pure-user.test.js': 'import {pure} from \'../../scripts/render.js\';\npure();\n',
    'scripts/cli.js': 'import {spawnSync} from \'node:child_process\';\n' +
      'export const VERSION = 1;\nfunction main() { spawnSync(\'jq\', [\'.\']); }\n' +
      'if (process.argv[1] === new URL(import.meta.url).pathname) main();\n',
    'test/a/cli-importer.test.js': 'import {VERSION} from \'../../scripts/cli.js\';\nVERSION;\n',
    'test/a/cli-executor.test.js': 'import {spawnSync} from \'node:child_process\';\n' +
      'spawnSync(process.execPath, [\'scripts/cli.js\']);\n',
    'examples/data.js': 'import {resolve} from \'node:path\';\n' +
      'export const RATINGS = resolve(\'data/examples/movielens-100k\', \'u.data\');\n',
    'test/a/dataset.test.js': 'import fs from \'node:fs\';\nimport {RATINGS} from \'../../examples/data.js\';\n' +
      'if (!fs.existsSync(RATINGS)) throw new Error(\'skip\');\n',
    'test/a/mentions.test.js': '// docker and unshare are mentioned here only\n' +
      'import {RATINGS} from \'../../examples/data.js\';\n' +
      'const text = \'spawnSync("docker", ["info"]); test -f data/examples/movielens-100k/u.data\';\n' +
      'if (!text.includes(RATINGS)) throw new Error(\'no\');\n',
    // R1: executed .sh scripts, literal sh -c / bash -c, and local shell wrappers.
    'scripts/use-jq.sh': '#!/usr/bin/env bash\n' +
      'cat <<\'EOF\'\ndocker ps\nEOF\n' +
      '# psql -V\n' +
      'if command -v docker >/dev/null; then true; fi\n' +
      'val="$(sudo -u svc /usr/bin/jq -r .a "$1")"\n',
    'test/a/shell-script.test.js': 'import {execFileSync} from \'node:child_process\';\n' +
      'const S = \'scripts/use-jq.sh\';\nexecFileSync(\'bash\', [S, \'x.json\']);\n',
    'test/a/shell-script-read-only.test.js': 'import fs from \'node:fs\';\n' +
      'fs.readFileSync(\'scripts/use-jq.sh\', \'utf8\');\n',
    'test/a/shell-inline-c.test.js': 'import {spawnSync} from \'node:child_process\';\n' +
      'spawnSync(\'/bin/bash\', [\'-euo\', \'pipefail\', \'-c\', \'FOO=1 psql -V\']);\n',
    'test/a/shell-inline-non-command.test.js': 'import {spawnSync} from \'node:child_process\';\n' +
      'spawnSync(\'sh\', [\'-c\', \'echo psql\']);\n',
    'test/a/shell-wrapper.test.js': 'import {execFileSync} from \'node:child_process\';\n' +
      'function runSh(command) { return execFileSync(\'sh\', [\'-c\', command]); }\n' +
      'function check(img) { return runSh(`docker image inspect ${img}`); }\n' +
      'check(\'postgres:17-alpine\');\n',
    // R3: kill D2 (export {x} from), D3 (export * from), D4 (dynamic import),
    // D7 (shell first word), D10 (side-effect import), D15 (template literal).
    'test/a/reexport-impl.js': 'import {spawnSync} from \'node:child_process\';\n' +
      'export function runPsql() { spawnSync(\'psql\', [\'-V\']); }\n' +
      'export function harmless() { return 1; }\n',
    'test/a/reexport-barrel.js': 'export {runPsql as execPsql, harmless} from \'./reexport-impl.js\';\n',
    'test/a/d2-reexport-used.test.js': 'import {execPsql} from \'./reexport-barrel.js\';\nexecPsql();\n',
    'test/a/d2-reexport-pure.test.js': 'import {harmless} from \'./reexport-barrel.js\';\nharmless();\n',
    'test/a/star-impl.js': 'import {spawnSync} from \'node:child_process\';\n' +
      'export function runRg() { spawnSync(\'rg\', [\'--version\']); }\n' +
      'export function quiet() { return 2; }\n',
    'test/a/star-barrel.js': 'export * from \'./star-impl.js\';\n',
    'test/a/d3-star-used.test.js': 'import {runRg} from \'./star-barrel.js\';\nrunRg();\n',
    'test/a/d3-star-pure.test.js': 'import {quiet} from \'./star-barrel.js\';\nquiet();\n',
    'test/a/dyn-target.js': 'import {spawnSync} from \'node:child_process\';\n' +
      'export function runHelm() { spawnSync(\'helm\', [\'version\']); }\n',
    'test/a/d4-dynamic-used.test.js': 'async function go() { const m = await import(\'./dyn-target.js\'); m.runHelm(); }\ngo();\n',
    'test/a/d4-dynamic-unused.test.js': 'export function unused() { return import(\'./dyn-target.js\'); }\n',
    'test/a/d7-shell-first-word.test.js': 'import {execSync} from \'node:child_process\';\n' +
      'execSync(\'psql -c "select 1"\');\n',
    'test/a/d7-shell-arg-only.test.js': 'import {execSync} from \'node:child_process\';\n' +
      'execSync(\'echo psql\');\n',
    'test/a/side-effect-target.js': 'import {spawnSync} from \'node:child_process\';\n' +
      'spawnSync(\'java\', [\'-version\']);\n',
    'test/a/d10-side-effect.test.js': 'import \'./side-effect-target.js\';\n',
    'test/a/d15-template-const.test.js': 'import {spawnSync} from \'node:child_process\';\n' +
      'const CMD = `psql`;\nspawnSync(CMD, [\'-V\']);\n',
  };
  for (const [file, source] of Object.entries(files)) put(directory, file, source);
  const tests = Object.keys(files).filter((file) => file.endsWith('.test.js'));
  const derived = deriveTestRequirements(directory, tests);
  const needs = Object.fromEntries(Object.entries(derived).map(([file, found]) =>
    [file, Object.keys(found)]));
  assert.deepEqual(needs, {
    'test/a/constant.test.js': ['exec:psql'],
    'test/a/member.test.js': [REQUIRES_DOCKER],
    'test/a/imported-constant.test.js': ['exec:helm'],
    'test/a/helper-user.test.js': ['exec:java'],
    'test/a/cli-executor.test.js': ['exec:jq'],
    'test/a/dataset.test.js': [DATASET],
    'test/a/shell-script.test.js': ['exec:jq'],
    'test/a/shell-inline-c.test.js': ['exec:psql'],
    'test/a/shell-wrapper.test.js': [REQUIRES_DOCKER],
    'test/a/d2-reexport-used.test.js': ['exec:psql'],
    'test/a/d3-star-used.test.js': ['exec:rg'],
    'test/a/d4-dynamic-used.test.js': ['exec:helm'],
    'test/a/d7-shell-first-word.test.js': ['exec:psql'],
    'test/a/d10-side-effect.test.js': ['exec:java'],
    'test/a/d15-template-const.test.js': ['exec:psql'],
  });
});

test('an answer that does not show a capability is not a capability', () => {
  assert.deepEqual(unmetRequirements(undefined, [REQUIRES_USERNS, REQUIRES_DOCKER, DATASET, TOOL]),
    [REQUIRES_USERNS, REQUIRES_DOCKER, DATASET, TOOL]);
  assert.deepEqual(unmetRequirements({}, [REQUIRES_DOCKER]), [REQUIRES_DOCKER]);
  assert.deepEqual(unmetRequirements({usernsAvailable: null, dockerReachable: null,
    movielensSha256: WRONG_SHA256, tools: {'wasm-tools': null}},
  [REQUIRES_USERNS, REQUIRES_DOCKER, DATASET, TOOL, 'exec:never-declared', 'mystery']),
  [REQUIRES_USERNS, REQUIRES_DOCKER, DATASET, TOOL, 'exec:never-declared', 'mystery']);
  assert.deepEqual(unmetRequirements({usernsAvailable: true, dockerReachable: true,
    movielensSha256: PINNED.sha256, tools: {'wasm-tools': true}},
  [REQUIRES_USERNS, REQUIRES_DOCKER, DATASET, TOOL]), []);
  const known = Object.keys(parseCapability('').tools);
  for (const name of REQUIRED_EXECUTABLES) {
    assert.ok(known.includes(name), `the lab probe answers for ${name}`);
  }
});

// Receipt userns-relaxation-hosted-only -----------------------------------------

test('no script or hook writes the user-namespace relaxation, and the probe only observes', () => {
  const writes = /apparmor_restrict_unprivileged_userns|unprivileged_userns_clone|max_user_namespaces|sysctl\s+(?:-w|--write)\b|>\s*\/proc\/sys\//u;
  const offenders = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(path.join(root, directory), {withFileTypes: true})) {
      const relative = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(relative);
      } else if (writes.test(fs.readFileSync(path.join(root, relative), UTF8))) {
        offenders.push(relative);
      }
    }
  };
  walk('scripts');
  walk('.githooks');
  assert.deepEqual(offenders, [], 'the relaxation is not in any script or hook');
  const probe = fs.readFileSync(path.join(root, 'scripts/lab/probe.js'), UTF8);
  assert.match(probe, /\/usr\/bin\/unshare -Ur \/usr\/bin\/true/u, 'the lab probe enters a namespace');
  const step = fs.readFileSync(
    path.join(root, 'scripts/checks/test-resource-classification-prerequisites.js'), UTF8);
  assert.match(step, /USERNS_ARGUMENTS = Object\.freeze\(\['-Ur', '\/usr\/bin\/true'\]\)/u);
  assert.match(step, new RegExp(`USERNS_PROGRAM = '${UNSHARE}'`, 'u'));
});

test('the relaxation is written only by workflows that run on the hosted ubuntu image', () => {
  const workflows = path.join(root, '.github/workflows');
  const holders = fs.readdirSync(workflows).filter((name) => /\.ya?ml$/u.test(name) &&
    /sysctl -w kernel\.apparmor_restrict_unprivileged_userns=0/u.test(
      fs.readFileSync(path.join(workflows, name), UTF8)));
  assert.deepEqual(holders.sort(), ['ci.yml', 'full-corpus-canary.yml']);
  for (const name of holders) {
    const runners = [...fs.readFileSync(path.join(workflows, name), UTF8)
      .matchAll(/^\s*runs-on:\s*(\S+)/gmu)].map((match) => match[1]);
    assert.ok(runners.length > 0 && runners.every((runner) => /^ubuntu-/u.test(runner)),
      `${name} runs only on the hosted image: ${runners}`);
  }
});
