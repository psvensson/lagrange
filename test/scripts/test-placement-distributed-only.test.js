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
  PLACEMENT_EXIT,
  PLACEMENT_MIN_PLAN_MS,
  placeLabLanes,
  runPlacedTestFiles,
  startRemoteShard,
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

test('firstPublicationGateEnvironment strips ambient LAGRANGE_PLACEMENT and LAGRANGE_PLACEMENT_CHILD', () => {
  const savedPlacement = process.env.LAGRANGE_PLACEMENT;
  const savedChild = process.env.LAGRANGE_PLACEMENT_CHILD;
  process.env.LAGRANGE_PLACEMENT = 'local';
  process.env.LAGRANGE_PLACEMENT_CHILD = '1';
  try {
    const env = firstPublicationGateEnvironment();
    assert.equal(env.LAGRANGE_PLACEMENT, undefined);
    assert.equal(env.LAGRANGE_PLACEMENT_CHILD, undefined);
  } finally {
    if (savedPlacement === undefined) delete process.env.LAGRANGE_PLACEMENT;
    else process.env.LAGRANGE_PLACEMENT = savedPlacement;
    if (savedChild === undefined) delete process.env.LAGRANGE_PLACEMENT_CHILD;
    else process.env.LAGRANGE_PLACEMENT_CHILD = savedChild;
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
    'scripts/test-execution-continuation-guards.js',
    'scripts/lab/host-pacing.js',
    'scripts/lab/host-capability-requirements.js',
    'scripts/lab/subreaper-launch.js',
    'scripts/lab/controller-affinity.js',
    'scripts/lab/placement-policy.js',
    'scripts/lab/placement-redistribution.js',
    'scripts/lab/placement-adjudication.js',
    'scripts/lab/placement-timing-cache.js',
    'scripts/lab/placement-bundle.js',
    'scripts/lab/placement-predecessor-script.js',
    'scripts/lab/placement-worker.js',
    'scripts/checks/proof-machinery-placed.js',
    'scripts/checks/process-group-supervisor.js',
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
  assert.equal(coolRuns, 2, 'cool-peer ran its own shard plus one coalesced moved batch');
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
    'scripts/lab/host-pacing.js',
    'scripts/lab/host-capability-requirements.js',
    'scripts/lab/subreaper-launch.js',
    'scripts/lab/controller-affinity.js',
    'scripts/lab/placement-bundle.js',
    'scripts/lab/placement-policy.js',
    'scripts/lab/placement-redistribution.js',
    'scripts/lab/placement-adjudication.js',
    'scripts/lab/placement-timing-cache.js',
    'scripts/lab/placement-predecessor-script.js',
    'scripts/lab/placement-execution-report-relay.js',
    'scripts/lab/process.js',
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

test('distributed-only guard refuses multi-file large batch collapsing onto a single remote machine', async () => {
  const files = Array.from({length: LARGE_BATCH_MIN_FILES}, (_, i) => `test/solo-${i}.test.js`);
  const lines = [];
  let remoteStarts = 0;
  const status = await runPlacedTestFiles(files, {
    env: {},
    write: (line) => lines.push(line),
    planCosts: (list) => list.map((file) => ({file, ms: 5000, jobs: 2, lane: 'ordinary'})),
    runLocal: () => {
      throw new Error('must refuse, never run locally');
    },
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => 'c'.repeat(40),
    controllerHeadroom: () => ({fit: false, reason: 'controller hot'}),
    discover: async () => ({machines: [lab('solo-remote', 1.2)], held: [], record: async () => {}}),
    runRemote: () => {
      remoteStarts += 1;
      return {done: Promise.resolve({status: 0, log: ''})};
    },
  });
  assert.equal(status, 1);
  assert.equal(remoteStarts, 0, 'single remote machine must never start a multi-file large batch');
  assert.match(
    lines[0],
    /refused single-host execution of large batch.*only one host \(solo-remote\)/u,
  );
});

test('per-file multi-peer redistribution splits across heterogeneous avoid lists, serializes host slots, preserves failures, and conserves per-host accounting', async () => {
  const files = Array.from({length: 12}, (_, i) => `test/multi-${i}.test.js`);
  const lines = [];
  const localReruns = [];
  const activeOnHost = new Map();
  let overlapDetected = false;
  const peerA = {...lab('peer-a', 1.5), avoid: ['test/multi-0.test.js', 'test/multi-2.test.js']};
  const peerB = {...lab('peer-b', 1.8), avoid: ['test/multi-1.test.js', 'test/multi-3.test.js']};
  const hot = lab('hot-host', 1.0);

  const status = await runPlacedTestFiles(files, {
    env: {},
    write: (line) => lines.push(line),
    planCosts: (list) => list.map((file) => ({file, ms: MINUTE, jobs: 2, lane: 'ordinary'})),
    runLocal: (planned) => {
      localReruns.push(...planned);
      return 0;
    },
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => 'd'.repeat(40),
    discover: async () => ({machines: [hot, peerA, peerB], held: [], record: async () => {}}),
    runRemote: (shard) => {
      const host = shard.machine.name;
      if (activeOnHost.get(host)) overlapDetected = true;
      activeOnHost.set(host, true);
      const done = new Promise((resolve) => {
        setTimeout(() => {
          activeOnHost.set(host, false);
          if (host === 'hot-host') {
            const passed = shard.files[0];
            const failed = shard.files[1];
            resolve({
              status: 75,
              log: [
                'placement-pid=1111',
                `# test-files planned=${shard.files.length}`,
                `ok ${passed} (1 assertions, 5ms)`,
                `not ok ${failed} (1 assertions, 5ms)`,
                'thermal: thermal-headroom-exhausted - CPU package 85C >= 85C abort',
              ].join('\n'),
            });
            return;
          }
          for (const file of shard.files) {
            assert.ok(!shard.machine.avoid.includes(file),
              `${host} must never receive avoided file ${file}`);
          }
          resolve({
            status: 0,
            log: [
              'placement-pid=2222',
              `# test-files planned=${shard.files.length}`,
              ...shard.files.map((file) => `ok ${file} (1 assertions, 5ms)`),
            ].join('\n'),
          });
        }, host === 'hot-host' ? 5 : 20);
      });
      return {done};
    },
  });

  assert.equal(status, 0, lines.join('\n'));
  assert.equal(overlapDetected, false, 'per-host slot serialization prevents concurrent shards on same peer');
  assert.equal(localReruns.length, 1, 'only the single reported red file is verified on controller');
  const summaries = lines.filter((line) => line.startsWith('placement: host-summary '));
  assert.equal(summaries.length, 3, `expected summary for all 3 hosts:\n${lines.join('\n')}`);
  for (const summary of summaries) {
    const match = /assigned=(\d+) started=(\d+) completed=(\d+) failed=(\d+) redistributed=(\d+) outstanding=(\d+)/u
      .exec(summary);
    assert.ok(match, `malformed host summary: ${summary}`);
    const [, assigned, started, completed, failed, redistributed, outstanding] = match.map(Number);
    assert.equal(assigned, completed + failed + redistributed + outstanding, summary);
    assert.equal(started, completed + failed, summary);
    assert.equal(outstanding, 0, summary);
  }
  const hotSummary = summaries.find((line) => line.includes('host-summary hot-host:'));
  assert.match(hotSummary, /completed=1 failed=1 redistributed=[1-9]\d* outstanding=0/u);
});

test('unsettled remote execution custody (SSH 255 or deadline after placement-pid) never duplicates work onto peers or controller', async () => {
  for (const [label, unsettledOutcome] of [
    ['ssh-drop', (shard) => ({
      status: PLACEMENT_EXIT.SSH,
      log: [
        'placement-pid=3333',
        `ok ${shard.files[0]} (1 assertions, 5ms)`,
        `not ok ${shard.files[1]} (1 assertions, 5ms)`,
      ].join('\n'),
    })],
    ['deadline-active', (shard) => ({
      status: null,
      reason: 'deadline',
      log: [
        'placement-pid=4444',
        `ok ${shard.files[0]} (1 assertions, 5ms)`,
        `not ok ${shard.files[1]} (1 assertions, 5ms)`,
      ].join('\n'),
    })],
    ['terminated-interrupted', (shard) => ({
      status: PLACEMENT_EXIT.TERMINATED,
      reason: 'interrupted',
      log: [
        'placement-pid=4555',
        `ok ${shard.files[0]} (1 assertions, 5ms)`,
        `not ok ${shard.files[1]} (1 assertions, 5ms)`,
      ].join('\n'),
    })],
  ]) {
    const files = Array.from({length: 10}, (_, i) => `test/unsettled-${i}.test.js`);
    const lines = [];
    const peerAssigned = [];
    const localRan = [];
    let flakyFiles = [];
    const status = await runPlacedTestFiles(files, {
      env: {},
      write: (line) => lines.push(line),
      planCosts: (list) => list.map((file) => ({file, ms: MINUTE, jobs: 1, lane: 'ordinary'})),
      runLocal: (planned) => {
        localRan.push(...planned);
        return 0;
      },
      lastGreen: () => true,
      checkBase: () => null,
      commitAt: () => 'e'.repeat(40),
      discover: async () => ({
        machines: [lab('flaky', 1), lab('peer', 1.2)],
        held: [],
        record: async () => {},
      }),
      runRemote: (shard) => {
        if (shard.machine.name === 'flaky') {
          flakyFiles = [...shard.files];
          return {done: Promise.resolve(unsettledOutcome(shard))};
        }
        peerAssigned.push(...shard.files);
        return {done: Promise.resolve({
          status: 0,
          log: shard.files.map((file) => `ok ${file} (1 assertions, 5ms)`).join('\n'),
        })};
      },
    });
    const unreported = flakyFiles.slice(2);
    assert.equal(status, 1, `${label}: unsettled custody must exit non-zero`);
    for (const file of unreported) {
      assert.ok(!peerAssigned.includes(file), `${label}: peer must never duplicate ${file}`);
      assert.ok(!localRan.includes(file), `${label}: controller must never duplicate ${file}`);
    }
    assert.deepEqual(localRan, [flakyFiles[1]],
      `${label}: reported failure is preserved for controller verification`);
    assert.ok(lines.some((line) => line.includes('execution custody unsettled')),
      `${label}: emits unsettled custody diagnostic`);
    const flakySummary = lines.find((line) => line.includes('host-summary flaky:'));
    assert.ok(flakySummary, `${label}: emits flaky host summary`);
    assert.match(flakySummary,
      new RegExp(`redistributed=0 outstanding=${unreported.length}$`, 'u'));
  }
});

test('settled zero-verdict exit or pre-start SSH failure safely redistributes across remaining healthy peers', async () => {
  for (const [label, settledOutcome] of [
    ['silent-zero-exit', {status: 0, log: 'placement-head=abc\nplacement-pid=5555\n'}],
    ['setup-failed', {status: PLACEMENT_EXIT.SETUP, log: '', reason: 'bundle upload failed'}],
    ['pre-start-ssh', {status: PLACEMENT_EXIT.SSH, log: '', errors: 'ssh: connect failed'}],
  ]) {
    const files = Array.from({length: 12}, (_, i) => `test/settled-${i}.test.js`);
    const lines = [];
    const peerRuns = new Map();
    const status = await runPlacedTestFiles(files, {
      env: {},
      write: (line) => lines.push(line),
      planCosts: (list) => list.map((file) => ({file, ms: MINUTE, jobs: 2, lane: 'ordinary'})),
      runLocal: () => {
        throw new Error(`${label}: healthy peers should absorb settled files`);
      },
      lastGreen: () => true,
      checkBase: () => null,
      commitAt: () => 'f'.repeat(40),
      discover: async () => ({
        machines: [lab('bad-host', 1), lab('good-a', 1.2), lab('good-b', 1.3)],
        held: [],
        record: async () => {},
      }),
      runRemote: (shard) => {
        if (shard.machine.name === 'bad-host') {
          return {done: Promise.resolve(settledOutcome)};
        }
        peerRuns.set(
          shard.machine.name,
          [...(peerRuns.get(shard.machine.name) ?? []), ...shard.files],
        );
        return {done: Promise.resolve({
          status: 0,
          log: shard.files.map((file) => `ok ${file} (1 assertions, 5ms)`).join('\n'),
        })};
      },
    });
    assert.equal(status, 0, `${label}:\n${lines.join('\n')}`);
    const proved = [...peerRuns.values()].flat().sort();
    assert.deepEqual(proved, [...files].sort(), `${label}: every file proved by healthy peers`);
    const badSummary = lines.find((line) => line.includes('host-summary bad-host:'));
    assert.match(badSummary, /started=0 completed=0 failed=0 redistributed=[1-9]\d* outstanding=0/u);
  }
});

test('symlinked remote repo canonicalizes repo and bundle paths, preserves current bundle during stale cleanup, and runs both ordinary and predecessor-9e176795e workers', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-symlink-placement-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));

  const controller = path.join(scratch, 'controller');
  const realRemote = path.join(scratch, 'real-remote');
  const symlinkRemote = path.join(scratch, 'symlink-remote');
  const labLockDir = path.join(scratch, 'lab-locks');
  fs.mkdirSync(labLockDir, {recursive: true});

  git(scratch, 'clone', '-q', '--shared', REPO_ROOT, controller);
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(controller, 'node_modules'));

  // Base commit carries the legacy 9e176795e symlink-fragile placement-worker.js.
  const workerPath = path.join(controller, 'scripts/lab/placement-worker.js');
  const candidateWorkerSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'scripts/lab/placement-worker.js'),
    'utf8',
  );
  const legacyWorkerSrc = candidateWorkerSrc.replace(
    /function isDirectEntrypoint[\s\S]*$/u,
    'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {\n' +
      '  supervisePlacement(arraySlice(process.argv, ARGV_START));\n}\n',
  );
  fs.writeFileSync(workerPath, legacyWorkerSrc);
  git(controller, 'config', 'user.email', 'symlink-test@example.invalid');
  git(controller, 'config', 'user.name', 'Symlink Test');
  git(controller, 'add', 'scripts/lab/placement-worker.js');
  git(controller, 'commit', '-qam', 'base with legacy symlink-fragile placement-worker');
  const base = git(controller, 'rev-parse', 'HEAD');

  git(scratch, 'clone', '-q', '--shared', controller, realRemote);
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(realRemote, 'node_modules'));
  fs.symlinkSync(realRemote, symlinkRemote);

  // Restore candidate placement-worker.js + refresh import graph seal so a bundle must be uploaded.
  const {spawnSync} = await import('node:child_process');
  fs.writeFileSync(workerPath, candidateWorkerSrc);
  const refreshed = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, IMPORT_GRAPH_PRODUCER), '--refresh-import-graph-only'],
    {cwd: controller, encoding: 'utf8', env: gitProcessEnvironment()},
  );
  assert.equal(refreshed.status, 0, refreshed.stderr || refreshed.stdout);
  git(controller, 'add', 'scripts/lab/placement-worker.js', 'test/shards/impact-graph-seal.json');
  git(controller, 'commit', '-qam', 'candidate commit requiring uploaded bundle');
  const sha = git(controller, 'rev-parse', 'HEAD');

  const env = {...gitProcessEnvironment(), LAB_LOCK_DIR: labLockDir};
  delete env.NODE_TEST_CONTEXT;
  delete env.LAGRANGE_PLACEMENT;
  delete env.LAGRANGE_PLACEMENT_CHILD;

  const machine = {
    name: 'symlink-host',
    sshTarget: null,
    repoPath: symlinkRemote,
    repoHead: base,
    nodeMajor: '',
    factor: 1,
    speed: 1,
    cores: 4,
    memKiB: 16 * 1024 * 1024,
    capability: {thermal: 'unmeasurable'},
  };

  // Seed stale artifacts behind a symlinked test-output directory inside realRemote
  // so both symlinked $repo and symlinked $repo/test-output are canonicalized together.
  const externalOutput = path.join(scratch, 'external-test-output');
  const staleDir = path.join(externalOutput, 'placement-worktrees');
  fs.mkdirSync(staleDir, {recursive: true});
  fs.symlinkSync(externalOutput, path.join(realRemote, 'test-output'));
  const staleBundle = path.join(staleDir, 'stale-old.bundle');
  const staleWorktree = path.join(staleDir, 'stale-worktree');
  fs.writeFileSync(staleBundle, 'stale');
  fs.mkdirSync(staleWorktree, {recursive: true});

  // 1) Ordinary worker via symlinked repo + uploaded bundle + stale cleanup + real import-graph.
  const ordinary = await startRemoteShard(
    {machine, files: [REMOTE_PASS_TEST], loadMs: MINUTE},
    {root: controller, sha, deadlineMs: 2 * MINUTE, env,
      holder: {purpose: 'test:symlink-ordinary', expectedMs: MINUTE}},
  ).done;
  assert.equal(ordinary.status, 0, `ordinary failed: ${ordinary.log}\n${ordinary.errors}`);
  assert.match(ordinary.log, new RegExp(`^placement-head=${sha}$`, 'mu'));
  assert.match(ordinary.log, /^placement-prepared=import-graph$/mu);
  assert.match(ordinary.log, new RegExp(`^ok ${REMOTE_PASS_TEST} `, 'mu'));
  assert.equal(fs.existsSync(staleBundle), false, 'stale bundle removed');
  assert.equal(fs.existsSync(staleWorktree), false, 'stale worktree removed');

  // 2) Predecessor-staged worker using base's unpatched symlink-fragile placement-worker.js.
  const {PREDECESSOR_SHARD_DRIVER_SOURCE} = await import('../../scripts/checks/proof-machinery-placed.js');
  const staleAgain = path.join(staleDir, 'stale-before-pred.bundle');
  fs.writeFileSync(staleAgain, 'stale');
  const staged = await startRemoteShard(
    {machine, files: [REMOTE_PASS_TEST], loadMs: MINUTE},
    {root: controller, sha, deadlineMs: 2 * MINUTE, env,
      holder: {purpose: 'test:symlink-predecessor', expectedMs: MINUTE},
      predecessor: {
        base,
        archivePaths: ['package.json', 'scripts', 'src'],
        driverSource: PREDECESSOR_SHARD_DRIVER_SOURCE,
      }},
  ).done;
  assert.equal(staged.status, 0, `predecessor-staged failed: ${staged.log}\n${staged.errors}`);
  assert.match(staged.log, new RegExp(`^placement-head=${sha}$`, 'mu'));
  assert.match(staged.log, /^placement-prepared=import-graph$/mu);
  assert.match(staged.log, new RegExp(`^ok ${REMOTE_PASS_TEST} `, 'mu'));
  assert.equal(fs.existsSync(staleAgain), false, 'stale artifact cleaned on predecessor run');

  // 3) Direct symlink invocation of candidate placement-worker.js inside real PID namespace.
  const workerSymlink = path.join(symlinkRemote, 'candidate-worker-link.js');
  fs.symlinkSync(path.join(REPO_ROOT, 'scripts/lab/placement-worker.js'), workerSymlink);
  const workerProbe = spawnSync(
    '/usr/bin/unshare',
    [
      '--user', '--map-current-user', '--pid', '--fork', '--mount-proc', '--kill-child=KILL',
      process.execPath, workerSymlink, '-e', 'console.log("symlink-worker-ran")',
    ],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {...env, LAGRANGE_WORKER_THERMAL_MODE: 'paced-unmeasurable'},
    },
  );
  assert.equal(workerProbe.status, 0, workerProbe.stdout + workerProbe.stderr);
  assert.match(workerProbe.stdout, /symlink-worker-ran/u,
    'candidate placement-worker.js executes when invoked via symlinked argv[1]');
});

test('runContinuousQueue re-checks file bounds after async admitFile wait so concurrent workers never claim undefined', async () => {
  const {runContinuousQueue} = await import('../../scripts/test-dispatch-gate.js');
  const seen = [];
  let calls = 0;
  let releaseFirst;
  const gate = {
    isDue: () => false,
    admit: async () => ({decision: 'proceed'}),
    admitFile: () => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => resolve({decision: 'proceed'});
        });
      }
      return Promise.resolve({decision: 'proceed'});
    },
  };
  const promise = runContinuousQueue(['only-file.test.js'], {
    jobs: 2,
    dispatchGate: gate,
    runFile: async (file) => {
      assert.equal(typeof file, 'string', `claimed non-string file: ${String(file)}`);
      seen.push(file);
      return {file, ok: true, assertions: 1};
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  releaseFirst();
  const out = await promise;
  assert.deepEqual(seen, ['only-file.test.js']);
  assert.equal(out.results.length, 1);
  assert.equal(out.refusal, null);
});

test('buildPlacementContinuation admits cleared remote misses and thermal aborts through executionReportProblems and refuses uncleared failures', async () => {
  const {buildPlacementContinuation} = await import('../../scripts/lab/placement-policy.js');
  const sha = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const checkout = {head: sha, tree, clean: true};
  const planned = ['test/a.test.js', 'test/b.test.js', 'test/c.test.js', 'test/d.test.js'];
  const pass = (file) => ({file, ok: true, assertions: 2, attempts: [{ok: true, assertions: 2}]});
  const fail = (file) => ({file, ok: false, assertions: 1, attempts: [{ok: false, assertions: 1}]});

  // Case 1: remote miss (exit 1) + thermal abort (exit 75) cleared by peer + controller runs.
  const runs = [
    {runId: 'remote-miss', complete: true, exitStatus: 1, checkout,
      planned: ['test/a.test.js', 'test/b.test.js'],
      results: [pass('test/a.test.js'), fail('test/b.test.js')]},
    {runId: 'remote-hot', complete: true, exitStatus: 75, checkout,
      planned: ['test/c.test.js', 'test/d.test.js'],
      results: [pass('test/c.test.js')]},
    {runId: 'peer-redistributed', complete: true, exitStatus: 0, checkout,
      planned: ['test/d.test.js'],
      results: [pass('test/d.test.js')]},
    {runId: 'controller-rerun', complete: true, exitStatus: 0, checkout,
      planned: ['test/b.test.js'],
      results: [pass('test/b.test.js')]},
  ];
  const continuation = buildPlacementContinuation(runs, planned, 0);
  assert.ok(continuation, 'produces explicit continuation for cleared non-zero remote runs');
  const report = buildExecutionReport({
    candidate: {sha, tree, clean: true, identity: null},
    producer: {kind: 'test', id: 'test-1'},
    commands: [{label: 'predecessor', argv: ['node'], exitStatus: 0}],
    planned,
    runs,
    continuation,
  });
  assert.deepEqual(
    executionReportProblems(report, {
      sha, tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, requiredFiles: planned,
    }).problems,
    [],
    'executionReportProblems admits cleared remote misses and thermal aborts',
  );

  // Case 2: status !== 0 (uncleared failure) returns null and is refused.
  assert.equal(buildPlacementContinuation(runs, planned, 1), null);
});

test('remote machine laneJobsCap=1 scales placement load estimation and deadlines for serial predecessor shards', async () => {
  const {placeTestFiles} = await import('../../scripts/lab/probe.js');
  const costs = Array.from({length: 6}, (_, i) => ({
    file: `test/serial-${i}.test.js`, ms: 60_000, jobs: 2, lane: 'ordinary', requires: [],
  }));
  const twoWorker = {...lab('host-a', 1), cores: 8, memKiB: 16 * 1024 * 1024};
  const oneWorker = {...twoWorker, laneJobsCap: 1};
  const [shardTwo] = placeTestFiles(costs, [twoWorker], {setupMs: 0});
  const [shardOne] = placeTestFiles(costs, [oneWorker], {setupMs: 0});
  assert.equal(shardOne.loadMs, shardTwo.loadMs * 2,
    'laneJobsCap=1 doubles estimated wall time (and deadline) vs jobs=2');
});

test('runPredecessorStagedPlacedFiles records remote-only misses via lastGreen without throwing on unexported runner helpers', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-pred-lastgreen-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(scratch, 'package.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'package-lock.json'), path.join(scratch, 'package-lock.json'));
  const testDest = path.join(scratch, REMOTE_PASS_TEST);
  fs.mkdirSync(path.dirname(testDest), {recursive: true});
  fs.writeFileSync(testDest, 'import test from \'node:test\'; test(\'ok\', () => {});\n');
  const tapDir = path.join(scratch, '.tap/test-results', path.dirname(REMOTE_PASS_TEST));
  fs.mkdirSync(tapDir, {recursive: true});
  fs.writeFileSync(
    path.join(scratch, '.tap/test-results', `${REMOTE_PASS_TEST}.tap`),
    `ok 1 - ${REMOTE_PASS_TEST}\n# time=5ms\n`,
  );
  const {runPredecessorStagedPlacedFiles} = await import('../../scripts/checks/proof-machinery-placed.js');
  const recorded = [];
  const status = await runPredecessorStagedPlacedFiles([REMOTE_PASS_TEST], {
    base: 'a'.repeat(40),
    predDir: REPO_ROOT,
    root: scratch,
    sha: 'b'.repeat(40),
    env: {},
    write: () => {},
    placement: {
      planCosts: (list) => list.map((file) => ({
        file, ms: PLACEMENT_MIN_PLAN_MS, jobs: 1, lane: 'ordinary', requires: [],
      })),
      checkBase: () => 'a'.repeat(40),
      controllerHeadroom: () => ({fit: false, reason: 'force-remote'}),
      discover: async () => ({
        machines: [{...lab('remote-miss-host', 1), gapsKey: 'k1'}],
        held: [],
        record: async (host, gapsKey, misses) => recorded.push({host, gapsKey, misses}),
      }),
      runRemote: (shard) => ({
        done: Promise.resolve({
          status: 1,
          log: shard.files.map((file) => `not ok ${file} (1 assertions, 5ms)`).join('\n'),
        }),
      }),
      runLocal: () => 0,
      runLocalChild: () => ({done: Promise.resolve(0)}),
    },
  });
  assert.equal(status, 0);
  assert.deepEqual(recorded, [{host: 'remote-miss-host', gapsKey: 'k1', misses: [REMOTE_PASS_TEST]}]);
});
