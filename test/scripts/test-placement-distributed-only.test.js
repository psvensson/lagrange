// Verification of distributed-only large-batch enforcement, thermal concurrency
// caps on the controller, healthy-host mid-run shard redistribution, held-host
// queuing, and predecessor-staged remote execution against hostile candidates.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {proofMachineryChanges} from '../../scripts/checks/change-selection-constants.js';
import {collectRun} from '../../scripts/checks/fallback-branch-census.js';
import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {loadPredecessor} from '../../scripts/checks/proof-machinery.js';
import {PROOF_CHECKOUT_GENERATORS} from '../../scripts/checks/proof-checkout-preparation.js';
import {THERMAL_STATE} from '../../scripts/checks/wait-for-thermal-headroom.js';
import {
  LARGE_BATCH_MIN_FILES,
  resolveControllerThermalCap,
  withControllerThermalLaneCap,
} from '../../scripts/lab/placement-policy.js';
import {
  bundleFor,
  PLACEMENT_MIN_PLAN_MS,
  placeLabLanes,
  runPlacedTestFiles,
} from '../../scripts/lab/probe.js';
import {predecessorStagingLines} from '../../scripts/lab/placement-predecessor-script.js';
import {firstPublicationGateEnvironment} from '../../scripts/publish-head.js';
import {
  EXECUTION_SECTIONS_ENV,
  RETRY_POLICY,
  buildExecutionReport,
  describeCheckout,
  executionReportProblems,
  openExecutionSections,
  readExecutionRuns,
} from '../../scripts/test-execution-report.js';
import {lab} from './test-placement-fixtures.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MINUTE = 60_000;
const REMOTE_PASS_TEST = 'test/address/address-round-trip.property.test.js';
const IMPORT_GRAPH_PRODUCER = PROOF_CHECKOUT_GENERATORS[0].producer;

function git(cwd, ...args) {
  const result = spawnGit(args, {cwd, encoding: 'utf8', env: gitProcessEnvironment()});
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

test('controller thermal cap defaults measured hosts to 2 workers and respects explicit overrides', () => {
  const measuredReading = {state: THERMAL_STATE.OK, cpuCelsius: 60};
  const unmeasuredReading = {state: THERMAL_STATE.UNMEASURABLE, cpuCelsius: null};

  assert.equal(resolveControllerThermalCap({env: {}, reading: measuredReading}), 2);
  assert.equal(resolveControllerThermalCap({env: {}, reading: unmeasuredReading}), 4);
  assert.equal(
    resolveControllerThermalCap({env: {LAGRANGE_LANE_JOBS_CAP: '1'}, reading: measuredReading}),
    1,
  );
  assert.equal(
    withControllerThermalLaneCap({}, measuredReading).LAGRANGE_LANE_JOBS_CAP,
    '2',
  );
  assert.equal(
    withControllerThermalLaneCap({}, unmeasuredReading).LAGRANGE_LANE_JOBS_CAP,
    undefined,
  );
  assert.equal(
    withControllerThermalLaneCap({LAGRANGE_LANE_JOBS_CAP: '1'}, measuredReading).LAGRANGE_LANE_JOBS_CAP,
    '1',
  );
});

test('firstPublicationGateEnvironment strips ambient LAGRANGE_PLACEMENT=local', () => {
  const saved = process.env.LAGRANGE_PLACEMENT;
  process.env.LAGRANGE_PLACEMENT = 'local';
  try {
    const env = firstPublicationGateEnvironment();
    assert.equal(env.LAGRANGE_PLACEMENT, undefined);
  } finally {
    if (saved === undefined) delete process.env.LAGRANGE_PLACEMENT;
    else process.env.LAGRANGE_PLACEMENT = saved;
  }
});

test('large file-count batch refuses single-host execution even with tiny per-file timings', async () => {
  const files = Array.from({length: LARGE_BATCH_MIN_FILES}, (_, i) => `test/cold-${i}.test.js`);
  const lines = [];
  let localCalls = 0;
  const status = await runPlacedTestFiles(files, {
    env: {},
    write: (line) => lines.push(line),
    planCosts: (list) => list.map((file) => ({file, ms: 500, jobs: 4, lane: 'ordinary'})),
    runLocal: () => {
      localCalls += 1;
      return 0;
    },
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => null,
    discover: async () => ({machines: [], record: async () => {}}),
  });
  assert.equal(status, 1, '50+ files on a dirty tree must refuse single-host execution');
  assert.equal(localCalls, 0);
  assert.match(lines[0], /^placement: refused single-host execution of large batch \(50 file\(s\)/u);

  // CI runner is explicitly recognized as single-host.
  const ciStatus = await runPlacedTestFiles(files, {
    env: {CI: 'true'},
    write: () => {},
    planCosts: (list) => list.map((file) => ({file, ms: 500, jobs: 4, lane: 'ordinary'})),
    runLocal: () => {
      localCalls += 1;
      return 0;
    },
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => null,
    discover: async () => ({machines: [], record: async () => {}}),
  });
  assert.equal(ciStatus, 0);
  assert.equal(localCalls, 1);
});

test('mid-run thermal abort redistributes to remaining healthy peers instead of dumping onto controller', async () => {
  const files = Array.from({length: 60}, (_, i) => `test/t${i}.test.js`);
  const startedOn = [];
  const localCalls = [];
  const status = await runPlacedTestFiles(files, {
    env: {},
    write: () => {},
    planCosts: (list) => list.map((file) => ({file, ms: 30_000, jobs: 1, lane: 'ordinary'})),
    runLocal: (list) => {
      localCalls.push([...list]);
      return 0;
    },
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => 'a'.repeat(40),
    discover: async () => ({
      machines: [lab('hot-host', 1), lab('cool-peer', 1.2)],
      record: async () => {},
    }),
    runRemote: (shard) => {
      startedOn.push({host: shard.machine.name, count: shard.files.length});
      if (shard.machine.name === 'hot-host') {
        return {done: Promise.resolve({
          status: 75,
          log: 'thermal: thermal-headroom-exhausted - CPU package 85C >= 85C abort\n',
        })};
      }
      return {done: Promise.resolve({
        status: 0,
        log: shard.files.map((file) => `ok ${file} (1 assertions, 5ms)`).join('\n'),
      })};
    },
  });
  assert.equal(status, 0);
  assert.equal(localCalls.length, 0, 'controller stays in reserve and receives zero dumped files');
  assert.equal(startedOn.filter((entry) => entry.host === 'hot-host').length, 1);
  assert.equal(startedOn.filter((entry) => entry.host === 'cool-peer').length, 2,
    'healthy peer ran its own shard AND picked up hot-host unfinished files');
});

test('large mid-run leftover (by file count OR >= 5 min duration) refuses dumping onto controller', async () => {
  for (const [label, count, ms] of [
    ['55 files', 55, 30_000],
    ['10 files x 2 min (20 min, < 50 files)', 10, 2 * MINUTE],
  ]) {
    const files = Array.from({length: count}, (_, i) => `test/left-${count}-${i}.test.js`);
    const lines = [];
    let localCalls = 0;
    const status = await runPlacedTestFiles(files, {
      env: {},
      write: (line) => lines.push(line),
      planCosts: (list) => list.map((file) => ({file, ms, jobs: 1, lane: 'ordinary'})),
      runLocal: () => {
        localCalls += 1;
        return 0;
      },
      lastGreen: () => true,
      checkBase: () => null,
      commitAt: () => 'b'.repeat(40),
      discover: async () => ({
        machines: [lab('host-a', 1), lab('host-b', 1)],
        record: async () => {},
      }),
      runRemote: () => ({done: Promise.resolve({
        status: 75,
        log: 'thermal: thermal-headroom-exhausted - CPU package 85C >= 85C abort\n',
      })}),
    });
    assert.equal(status, 1, `${label}: dumping onto 1 host must refuse`);
    assert.equal(localCalls, 0, `${label}: local runner must not execute`);
    assert.ok(lines.some((line) =>
      /refused single-host execution of large batch.*mid-run remote failures/u.test(line)), label);
  }
});

test('mid-run redistribution awaits peer active shard before starting moved work (no lock self-contention)', async () => {
  const files = Array.from({length: 12}, (_, i) => `test/seq-${i}.test.js`);
  const events = [];
  let releaseCoolFirst;
  let coolCalls = 0;
  const status = await runPlacedTestFiles(files, {
    env: {},
    write: () => {},
    planCosts: (list) => list.map((file) => ({file, ms: MINUTE, jobs: 1, lane: 'ordinary'})),
    runLocal: () => 0,
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => 'd'.repeat(40),
    discover: async () => ({
      machines: [lab('hot-a', 1), lab('cool-b', 1.1)],
      record: async () => {},
    }),
    runRemote: (shard) => {
      if (shard.machine.name === 'hot-a') {
        events.push('hot-a:start');
        return {done: Promise.resolve({
          status: 75,
          log: 'thermal: thermal-headroom-exhausted - CPU package 85C >= 85C abort\n',
        })};
      }
      coolCalls += 1;
      const seq = coolCalls;
      events.push(`cool-b:start-${seq}`);
      if (seq === 1) {
        return {done: new Promise((resolve) => {
          releaseCoolFirst = () => {
            events.push('cool-b:finish-1');
            resolve({
              status: 0,
              log: shard.files.map((file) => `ok ${file} (1 assertions, 5ms)`).join('\n'),
            });
          };
          setTimeout(releaseCoolFirst, 30);
        })};
      }
      return {done: Promise.resolve({
        status: 0,
        log: shard.files.map((file) => `ok ${file} (1 assertions, 5ms)`).join('\n'),
      })};
    },
  });
  assert.equal(status, 0);
  assert.ok(events.indexOf('cool-b:finish-1') < events.indexOf('cool-b:start-2'),
    `moved shard must wait for cool-b's active shard to finish (${events.join(', ')})`);
});

test('PROOF_MACHINERY_RULES covers every newly added placement and runner-format module', () => {
  for (const file of [
    'scripts/test-output-format.js',
    'scripts/test-execution-report-constants.js',
    'scripts/lab/placement-policy.js',
    'scripts/lab/placement-bundle.js',
    'scripts/lab/placement-predecessor-script.js',
    'scripts/lab/placement-worker.js',
    'scripts/checks/proof-machinery-placed.js',
  ]) {
    assert.ok(
      proofMachineryChanges([file]).length > 0,
      `${file} must trigger provePredecessor via PROOF_MACHINERY_RULES`,
    );
  }
});

test('two concurrent failing hosts serialize cleanly onto one healthy peer without lock self-contention', async () => {
  const files = Array.from({length: 18}, (_, i) => `test/multi-${i}.test.js`);
  let coolInFlight = 0;
  let maxCoolConcurrent = 0;
  let coolRuns = 0;
  const status = await runPlacedTestFiles(files, {
    env: {},
    write: () => {},
    planCosts: (list) => list.map((file) => ({file, ms: MINUTE, jobs: 1, lane: 'ordinary'})),
    runLocal: () => 0,
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => 'e'.repeat(40),
    discover: async () => ({
      machines: [lab('hot-1', 1), lab('hot-2', 1.05), lab('cool-peer', 1.1)],
      record: async () => {},
    }),
    runRemote: (shard) => {
      if (shard.machine.name.startsWith('hot-')) {
        return {done: Promise.resolve({
          status: 75,
          log: 'thermal: thermal-headroom-exhausted - CPU package 85C >= 85C abort\n',
        })};
      }
      coolRuns += 1;
      coolInFlight += 1;
      maxCoolConcurrent = Math.max(maxCoolConcurrent, coolInFlight);
      return {done: new Promise((resolve) => {
        setTimeout(() => {
          coolInFlight -= 1;
          resolve({
            status: 0,
            log: shard.files.map((file) => `ok ${file} (1 assertions, 5ms)`).join('\n'),
          });
        }, 25);
      })};
    },
  });
  assert.equal(status, 0);
  assert.equal(coolRuns, 3, 'cool-peer ran its own shard plus both moved shards');
  assert.equal(maxCoolConcurrent, 1, 'at most one shard ran on cool-peer at any instant');
});

test('predecessor staging rejects non-40-hex base refs, heredoc collisions, and cleans up temp bundle refs', (t) => {
  assert.throws(
    () => predecessorStagingLines({
      base: 'origin/main', archivePaths: ['scripts'], driverSource: 'console.log(1);',
    }, 97),
    /exact 40-hex commit SHA/u,
  );
  assert.throws(
    () => predecessorStagingLines({
      base: 'a'.repeat(40),
      archivePaths: ['scripts'],
      driverSource: 'const x = "LAGRANGE_PREDECESSOR_DRIVER";\n',
    }, 97),
    /heredoc delimiter/u,
  );
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-bundle-refs-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  git(scratch, 'init', '-q');
  git(scratch, 'config', 'user.email', 'ref-test@example.invalid');
  git(scratch, 'config', 'user.name', 'Ref Test');
  fs.writeFileSync(path.join(scratch, 'a.txt'), '1\n');
  git(scratch, 'add', 'a.txt');
  git(scratch, 'commit', '-qm', 'base');
  const baseSha = git(scratch, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(scratch, 'a.txt'), '2\n');
  git(scratch, 'commit', '-qam', 'mid');
  const midSha = git(scratch, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(scratch, 'a.txt'), '3\n');
  git(scratch, 'commit', '-qam', 'tip');

  const bundle = bundleFor({name: 'host-1', repoHead: baseSha}, {
    root: scratch,
    sha: midSha,
    local: path.join(scratch, 'out'),
    predecessor: {base: midSha},
  });
  assert.ok(bundle && fs.existsSync(bundle), 'bundle created for non-HEAD commit');
  const leaked = git(scratch, 'for-each-ref', '--format=%(refname)', 'refs/lagrange-placement/');
  assert.equal(leaked, '', 'bundleFor must delete all temporary refs in finally');
});

test('runPlacedTestFiles queues on held lab hosts when free machines list is empty', async () => {
  const files = Array.from({length: 8}, (_, i) => `test/q${i}.test.js`);
  const remoteHosts = [];
  const status = await runPlacedTestFiles(files, {
    env: {},
    write: () => {},
    planCosts: (list) => list.map((file) => ({file, ms: 2 * MINUTE, jobs: 1, lane: 'ordinary'})),
    runLocal: () => 0,
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => 'c'.repeat(40),
    discover: async () => ({
      machines: [],
      held: [lab('busy-a', 1, {waitMs: MINUTE}), lab('busy-b', 1.2, {waitMs: MINUTE})],
      record: async () => {},
    }),
    runRemote: (shard) => {
      remoteHosts.push(shard.machine.name);
      return {done: Promise.resolve({
        status: 0,
        log: shard.files.map((file) => `ok ${file} (1 assertions, 5ms)`).join('\n'),
      })};
    },
  });
  assert.equal(status, 0);
  assert.deepEqual(remoteHosts.sort(), ['busy-a', 'busy-b']);
});

test('fallback-branch-census refuses unsharded single-host unit/integration collection', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'census-refusal-'));
  t.after(() => fs.rmSync(out, {recursive: true, force: true}));
  for (const lane of ['unit', 'integration']) {
    assert.throws(
      () => collectRun({lane, out, env: {}}),
      /refused unsharded single-host collection of lane/u,
      `lane ${lane} refuses unsharded single-host collection`,
    );
  }
});

test('placeLabLanes refuses large single-host run without --split unless --on or opt-in is set', () => {
  const largePlan = [{
    resourceClass: 'ordinary',
    files: Array.from({length: LARGE_BATCH_MIN_FILES}, (_, i) => `test/l${i}.test.js`),
    jobs: 4,
  }];
  const costs = largePlan[0].files.map((file) => ({file, ms: 30_000, jobs: 4}));
  const machines = [lab('alpha', 1), lab('beta', 1.2)];
  assert.throws(
    () => placeLabLanes(largePlan, machines, {costs, env: {}}),
    /refused single-host execution of large batch without --split/u,
  );
  const explicit = placeLabLanes(largePlan, machines, {on: 'alpha', costs, env: {}});
  assert.equal(explicit.length, 1);
  assert.equal(explicit[0].machine.name, 'alpha');
  const split = placeLabLanes(largePlan, machines, {split: true, costs, env: {}});
  assert.ok(split.length >= 2, 'single-lane --split distributes across ready hosts');
});

test('predecessor-staged remote placement executes ONLY base machinery against a hostile candidate', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-pred-staged-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const controller = path.join(scratch, 'controller');
  const remoteNode = path.join(scratch, 'remote');
  const labLockDir = path.join(scratch, 'lab-locks');
  fs.mkdirSync(labLockDir, {recursive: true});

  git(scratch, 'clone', '-q', '--shared', REPO_ROOT, remoteNode);
  git(scratch, 'clone', '-q', '--shared', REPO_ROOT, controller);
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(remoteNode, 'node_modules'));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(controller, 'node_modules'));
  const base = git(controller, 'rev-parse', 'HEAD');

  // Copy the candidate's placement orchestration files into `controller`, then
  // sabotage ALL FIVE execution/reporting/worker/generator files in `controller`:
  // if ANY of those 5 files is even imported on controller OR remote host,
  // the process exits 95-99 immediately.
  for (const relPath of [
    'scripts/test-output-format.js',
    'scripts/test-execution-report-constants.js',
    'scripts/lab/placement-bundle.js',
    'scripts/lab/placement-policy.js',
    'scripts/lab/placement-predecessor-script.js',
    'scripts/lab/placement-execution-report-relay.js',
    'scripts/lab/probe.js',
    'scripts/checks/proof-machinery-placed.js',
  ]) {
    fs.copyFileSync(path.join(REPO_ROOT, relPath), path.join(controller, relPath));
  }
  for (const [relPath, exitCode] of [
    ['scripts/run-test-files.js', 99],
    ['scripts/run-classified-test-files.js', 98],
    [IMPORT_GRAPH_PRODUCER, 97],
    ['scripts/test-execution-report.js', 96],
    ['scripts/lab/placement-worker.js', 95],
  ]) {
    const target = path.join(controller, relPath);
    const original = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, `process.exit(${exitCode});\n${original}`);
  }
  const {spawnSync} = await import('node:child_process');
  const refreshed = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, IMPORT_GRAPH_PRODUCER), '--refresh-import-graph-only'],
    {cwd: controller, encoding: 'utf8', env: gitProcessEnvironment()},
  );
  assert.equal(refreshed.status, 0, refreshed.stderr);
  git(controller, 'config', 'user.email', 'staged-test@example.invalid');
  git(controller, 'config', 'user.name', 'Staged Test');
  git(controller, 'add', '.');
  git(controller, 'commit', '-qm', 'hostile candidate runner/leaf/generator/report/worker');
  const sha = git(controller, 'rev-parse', 'HEAD');
  const tree = git(controller, 'rev-parse', `${sha}^{tree}`);

  const loaded = await loadPredecessor({
    root: controller,
    base,
    changedPaths: ['scripts/run-test-files.js'],
    vanishedPaths: {},
  });
  t.after(() => loaded.predecessor?.remove());
  assert.equal(loaded.problem, undefined, loaded.problem);

  const sectionsFile = openExecutionSections(path.join(scratch, 'sections.ndjson'));
  const env = {
    ...gitProcessEnvironment(),
    LAB_LOCK_DIR: labLockDir,
    [EXECUTION_SECTIONS_ENV]: sectionsFile,
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.LAGRANGE_PLACEMENT;
  delete env.LAGRANGE_PLACEMENT_CHILD;

  // Dynamically import the CANDIDATE checkout's own proof-machinery-placed.js:
  // proving controller-side isolation even when candidate sabotaged all 5 files.
  const {pathToFileURL} = await import('node:url');
  const candidatePlaced = await import(
    pathToFileURL(path.join(controller, 'scripts/checks/proof-machinery-placed.js')).href
  );
  const candidateProbe = await import(
    pathToFileURL(path.join(controller, 'scripts/lab/probe.js')).href
  );

  const machine = {
    name: 'worker-staged',
    sshTarget: null,
    repoPath: remoteNode,
    repoHead: base,
    nodeMajor: '',
    factor: 1,
    speed: 1,
    cores: 4,
    memKiB: 16 * 1024 * 1024,
    tier: 0,
    gaps: new Set(),
    gapsKey: 'worker-staged',
  };
  const lines = [];
  const status = await candidatePlaced.runPredecessorStagedPlacedFiles([REMOTE_PASS_TEST], {
    base,
    predDir: loaded.predecessor.directory,
    root: controller,
    sha,
    env,
    write: (line) => lines.push(line),
    placement: {
      planCosts: (list) => list.map((file) => ({
        file, ms: PLACEMENT_MIN_PLAN_MS, jobs: 1, lane: 'ordinary',
      })),
      runLocal: () => {
        throw new Error('must execute remotely via base machinery, not local fallback');
      },
      runLocalChild: () => {
        throw new Error('must execute remotely via base machinery');
      },
      checkBase: () => base,
      discover: async () => ({machines: [machine], held: [], record: async () => {}}),
      controllerHeadroom: () => ({fit: false, reason: 'force-remote'}),
      runRemote: (shard, options) => candidateProbe.startRemoteShard(shard, {
        ...options,
        root: controller,
        env,
        predecessor: {
          base,
          archivePaths: ['package.json', 'scripts', 'src'],
          driverSource: candidatePlaced.PREDECESSOR_SHARD_DRIVER_SOURCE,
        },
      }),
    },
  });
  assert.equal(status, 0, lines.join('\n'));
  const runs = readExecutionRuns(sectionsFile);
  assert.equal(runs.length, 1, 'remote base leaf relayed one complete execution run');
  const checkout = describeCheckout(controller);
  const report = buildExecutionReport({
    candidate: {sha: checkout.head, tree: checkout.tree, clean: checkout.clean, identity: null},
    producer: {kind: 'push-gate-predecessor', id: `pid-${process.pid}`},
    commands: [{label: 'predecessor', argv: process.argv, exitStatus: status}],
    planned: [REMOTE_PASS_TEST],
    runs,
  });
  assert.deepEqual(
    executionReportProblems(report, {
      sha, tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, requiredFiles: [REMOTE_PASS_TEST],
    }).problems,
    [],
    'base admission accepts remote staged execution at exact hostile-candidate sha/tree',
  );
});
