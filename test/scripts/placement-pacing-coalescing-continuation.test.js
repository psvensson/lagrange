// Focused regression witnesses for:
// 1. Supervisor exit-75 vs completed leaf exit-75 custody classification
// 2. Per-host thermal pacing (CPUQuota / cpuAffinity / maxLaneJobs) in ordinary & predecessor scripts
// 3. Hybrid E-core detection & thermally supervised controller overflow at jobs=1
// 4. Per-host redistribution coalescing, micro-shard suppression & 1,447-file workload simulation
// 5. Manifest executor timeout cancellation & full descendant process-group cleanup
// 6. Dual-authority continuation validation (predecessor 9e176795e vs HEAD) + adversarial cases

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {runAcceptanceManifest} from '../../scripts/checks/acceptance-proof-manifest-runner.js';
import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {runProcessGroupSync} from '../../scripts/checks/process-group-supervisor.js';
import {
  THERMAL_REFUSAL_EXIT, THERMAL_REFUSAL_LINE,
} from '../../scripts/checks/wait-for-thermal-headroom.js';
import {
  detectEfficiencyCores, parseCpuList, wrapWithCpuAffinity,
} from '../../scripts/lab/controller-affinity.js';
import {attachHostUidMapRequirements} from '../../scripts/lab/host-capability-requirements.js';
import {
  effectiveHostLaneCap, effectiveHostSpeed, hostPaceShellLines, hostPolicyLaneCapLines,
  normalizeHostPolicy,
} from '../../scripts/lab/host-pacing.js';
import {createIncrementalAdjudicator} from '../../scripts/lab/placement-adjudication.js';
import {
  CUSTODY_REPORT_KIND, buildPlacementContinuation, classifyShardCustody,
} from '../../scripts/lab/placement-policy.js';
import {planPeerRedistribution} from '../../scripts/lab/placement-redistribution.js';
import {prepareTimingContext} from '../../scripts/lab/placement-timing-cache.js';
import {
  PLACEMENT_EXIT, placeTestFiles, placementScript, runPlacedTestFiles,
} from '../../scripts/lab/probe.js';
import {remoteWorkerJobsCap} from '../../scripts/lab/process.js';
import {subreaperPythonScript, subreaperSpawnSpec} from '../../scripts/lab/subreaper-launch.js';
import {WORKER_STOP_PIPE_ENV} from '../../scripts/test-dispatch-gate.js';
import {
  EXECUTION_SECTIONS_ENV, RETRY_POLICY, TEST_EXECUTION_OBLIGATION,
  appendExecutionSection, buildExecutionReport, executionReportProblems, readExecutionRuns,
} from '../../scripts/test-execution-report.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PREDECESSOR_BASE = '9e176795ea91807c12f60d754b3c494dcbb94485';
const MINUTE = 60_000;
const SHA = 'a'.repeat(40);
const TREE = 'b'.repeat(40);

function labHost(name, speed = 1, extra = {}) {
  return {
    name,
    controller: false,
    speed,
    cores: 8,
    memKiB: 16 * 1024 * 1024,
    capability: {nodeVersion: 'v22.23.2', tools: {git: true}, dockerReachable: true},
    avoid: [],
    gapsKey: 'v22.23.2',
    ...extra,
  };
}

function makeRun({runId, planned, results = [], settled = [], complete = true, exitStatus = 0,
  sha = SHA, tree = TREE, clean = true}) {
  return {
    runId,
    checkout: {head: sha, tree, clean},
    planned,
    complete,
    exitStatus,
    ...(complete ? {results} : {settled}),
  };
}

function pass(file, assertions = 5) {
  return {file, ok: true, assertions, attempts: [{ok: true, assertions}]};
}

function fail(file, assertions = 1) {
  return {file, ok: false, assertions, attempts: [{ok: false, assertions}]};
}

function loadPredecessorReportModule(t) {
  const verify = spawnGit(['rev-parse', '--verify', '--quiet', `${PREDECESSOR_BASE}^{commit}`],
    {cwd: REPO_ROOT, encoding: 'utf8', env: gitProcessEnvironment()});
  if (verify.status !== 0) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-pred-report-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const tar = path.join(dir, 'pred.tar');
  const archived = spawnGit(
    ['archive', '--format=tar', '-o', tar, PREDECESSOR_BASE, '--', 'package.json', 'scripts'],
    {cwd: REPO_ROOT, encoding: 'utf8', env: gitProcessEnvironment()},
  );
  assert.equal(archived.status, 0, archived.stderr);
  const unpacked = spawnSync('tar', ['-xf', tar, '-C', dir], {encoding: 'utf8'});
  assert.equal(unpacked.status, 0, unpacked.stderr);
  return import(pathToFileURL(path.join(dir, 'scripts/test-execution-report.js')).href);
}

// ---------------------------------------------------------------------------
// 1. Supervisor exit-75 vs completed leaf exit-75 custody classification
// ---------------------------------------------------------------------------

test('classifyShardCustody distinguishes supervisor exit 75 from completed leaf output and unsettled exits', () => {
  const thermalExit = classifyShardCustody({
    outcome: {status: THERMAL_REFUSAL_EXIT, reason: null},
    lines: ['placement-pid=101'],
    unreportedCount: 5,
    exits: PLACEMENT_EXIT,
    thermalRefusalLine: THERMAL_REFUSAL_LINE,
    deadlineReason: 'deadline',
  });
  assert.deepEqual(thermalExit, {
    settled: true, reportKind: CUSTODY_REPORT_KIND.THERMAL, reason: 'too hot to run',
  });

  const completedLeafText = classifyShardCustody({
    outcome: {status: 1, reason: null},
    lines: [
      'placement-pid=102',
      'thermal: thermal-headroom-exhausted - leaf test printed this string',
      'not ok test/a.test.js (1 assertions, 50ms)',
    ],
    unreportedCount: 0,
    exits: PLACEMENT_EXIT,
    thermalRefusalLine: THERMAL_REFUSAL_LINE,
    deadlineReason: 'deadline',
  });
  assert.equal(completedLeafText.reportKind, CUSTODY_REPORT_KIND.COMPLETE);
  assert.equal(completedLeafText.settled, true);

  const unsettledDeadlineWithLeafText = classifyShardCustody({
    outcome: {status: null, reason: 'deadline'},
    lines: [
      'placement-pid=103',
      'thermal: thermal-headroom-exhausted - leaf test printed this earlier',
    ],
    unreportedCount: 4,
    exits: PLACEMENT_EXIT,
    thermalRefusalLine: THERMAL_REFUSAL_LINE,
    deadlineReason: 'deadline',
  });
  assert.equal(unsettledDeadlineWithLeafText.settled, false);
  assert.equal(unsettledDeadlineWithLeafText.reportKind, CUSTODY_REPORT_KIND.UNSETTLED);
});

// ---------------------------------------------------------------------------
// 2. Host-specific thermal pacing (CPUQuota / cpuAffinity / maxLaneJobs)
// ---------------------------------------------------------------------------

test('host pacing validates CPUQuota (including 100%), cpuAffinity, and wires both ordinary and predecessor scripts', () => {
  assert.deepEqual(
    normalizeHostPolicy({cpuQuotaPercent: 50, cpuAffinity: '8-9', maxLaneJobs: 1}),
    {cpuQuotaPercent: 50, cpuAffinity: '8-9', maxLaneJobs: 1},
  );
  assert.deepEqual(normalizeHostPolicy({cpuQuotaPercent: 100}), {cpuQuotaPercent: 100});
  assert.throws(() => normalizeHostPolicy({cpuQuotaPercent: 105}), /cpuQuotaPercent/u);
  assert.throws(() => normalizeHostPolicy({cpuQuotaPercent: '50abc'}), /cpuQuotaPercent/u);
  assert.throws(() => normalizeHostPolicy({cpuAffinity: 'bad;rm -rf /'}), /cpuAffinity/u);
  assert.equal(effectiveHostLaneCap(2, {maxLaneJobs: 1}), 1);
  assert.equal(effectiveHostSpeed(2, {cpuQuotaPercent: 50}), 4);
  assert.equal(effectiveHostSpeed(2, {cpuQuotaPercent: 50, speedMultiplier: 1.5}), 6);
  assert.throws(() => normalizeHostPolicy({speedMultiplier: 0}), /speedMultiplier/u);
  assert.equal(
    remoteWorkerJobsCap({cores: 8, memKiB: 16 * 1024 * 1024, policy: {maxLaneJobs: 1}}),
    1,
  );

  const paceLines = hostPaceShellLines({cpuQuotaPercent: 50, cpuAffinity: '0'});
  assert.ok(paceLines.some((line) => line.includes('taskset -c 0')));
  assert.ok(paceLines.some((line) => line.includes('CPUQuota=50%')));
  assert.ok(hostPolicyLaneCapLines({maxLaneJobs: 1}, 'LAGRANGE_LANE_JOBS_CAP')[0].includes('=1'));

  const ordinary = placementScript(
    ['test/a.test.js'], true, null, {cpuQuotaPercent: 50, maxLaneJobs: 1},
  );
  assert.ok(ordinary.includes('CPUQuota=50%'));
  assert.ok(ordinary.includes('${pace_prefix:+$pace_prefix }'));

  const pred = placementScript(['test/a.test.js'], true, {
    base: PREDECESSOR_BASE,
    archivePaths: ['package.json', 'scripts'],
    driverSource: 'process.exit(0);\n',
    serialCap: true,
  }, {cpuAffinity: '8-9', cpuQuotaPercent: 100, maxLaneJobs: 1});
  assert.ok(pred.includes('taskset -c 8-9'));
  assert.ok(pred.includes('CPUQuota=100%'));
  assert.ok(pred.includes('${pace_prefix:+$pace_prefix }'));
});

// ---------------------------------------------------------------------------
// 3. Hybrid E-core detection & thermally supervised controller overflow
// ---------------------------------------------------------------------------

test('detectEfficiencyCores identifies cpu_atom, cpu_capacity, and cpuinfo_max_freq tiers and handles non-hybrid safely', (t) => {
  assert.deepEqual(parseCpuList('0-2,5,8-9'), [0, 1, 2, 5, 8, 9]);

  const hybridRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-ecore-freq-'));
  t.after(() => fs.rmSync(hybridRoot, {recursive: true, force: true}));
  fs.mkdirSync(path.join(hybridRoot, 'devices/system/cpu'), {recursive: true});
  fs.writeFileSync(path.join(hybridRoot, 'devices/system/cpu/online'), '0-19\n');
  for (let cpu = 0; cpu < 20; cpu += 1) {
    const dir = path.join(hybridRoot, `devices/system/cpu/cpu${cpu}/cpufreq`);
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'cpuinfo_max_freq'), cpu < 12 ? '5100000\n' : '3900000\n');
  }
  const freqDetected = detectEfficiencyCores({sysRoot: hybridRoot, maxCores: 4});
  assert.deepEqual(freqDetected, {
    hybrid: true, cpuList: '12-15', cpus: [12, 13, 14, 15], source: 'cpuinfo_max_freq',
  });
  const wrapped = wrapWithCpuAffinity('/usr/bin/node', ['a.js'], freqDetected,
    {tasksetPath: '/usr/bin/taskset', existsSync: () => true});
  assert.deepEqual(wrapped, {
    executable: '/usr/bin/taskset', argv: ['-c', '12-15', '/usr/bin/node', 'a.js'], pinned: true,
  });

  const uniformRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-ecore-uni-'));
  t.after(() => fs.rmSync(uniformRoot, {recursive: true, force: true}));
  fs.mkdirSync(path.join(uniformRoot, 'devices/system/cpu'), {recursive: true});
  fs.writeFileSync(path.join(uniformRoot, 'devices/system/cpu/online'), '0-7\n');
  for (let cpu = 0; cpu < 8; cpu += 1) {
    const dir = path.join(uniformRoot, `devices/system/cpu/cpu${cpu}/cpufreq`);
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'cpuinfo_max_freq'), '3800000\n');
  }
  const uniformDetected = detectEfficiencyCores({sysRoot: uniformRoot});
  assert.equal(uniformDetected.hybrid, false);
  assert.equal(uniformDetected.cpuList, null);
  assert.equal(wrapWithCpuAffinity('/usr/bin/node', ['a.js'], uniformDetected).pinned, false);
});

test('cool controller absorbs overflow at jobs=1 on E-cores when >= 1 remote peer survives, and stays out when hot', async () => {
  const files = Array.from({length: 20}, (_, i) => `test/ov-${i}.test.js`);
  const localInvocations = [];
  const status = await runPlacedTestFiles(files, {
    env: {},
    write: () => {},
    planCosts: (list) => list.map((file) => ({file, ms: MINUTE, jobs: 2, lane: 'ordinary'})),
    runLocal: () => 0,
    runLocalChild: (planned, opts) => {
      localInvocations.push({count: planned.length, opts});
      return {done: Promise.resolve(0)};
    },
    controllerHeadroom: () => ({fit: true, reason: null}),
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => SHA,
    discover: async () => ({
      machines: [labHost('hot-a', 1), labHost('hot-b', 1), labHost('cool-c', 1.5)],
      record: async () => {},
    }),
    runRemote: (shard) => {
      if (shard.machine.name.startsWith('hot-')) {
        return {done: Promise.resolve({
          status: THERMAL_REFUSAL_EXIT,
          log: 'thermal: thermal-headroom-exhausted - CPU package 85C >= 85C abort\n',
        })};
      }
      return {done: new Promise((resolve) => setTimeout(() => resolve({
        status: 0,
        log: shard.files.map((file) => `ok ${file} (1 assertions, 5ms)`).join('\n'),
      }), 20))};
    },
  });
  assert.equal(status, 0);
  assert.ok(localInvocations.length >= 1, 'cool controller absorbed overflow');
  for (const call of localInvocations) {
    assert.equal(call.opts.laneJobsCap, 1);
    assert.equal(call.opts.pinEfficiencyCores, true);
  }
});

test('partial controller overflow thermal exit 75 redistributes only unreported files without duplicating passes', async () => {
  const files = Array.from({length: 12}, (_, i) => `test/part-${i}.test.js`);
  const peerRuns = [];
  let controllerRan = [];
  let controllerCompleted = [];
  const lines = [];
  const status = await runPlacedTestFiles(files, {
    env: {},
    write: (line) => lines.push(line),
    planCosts: (list) => list.map((file) => ({file, ms: MINUTE, jobs: 2, lane: 'ordinary'})),
    runLocal: () => 0,
    runLocalChild: (planned, opts) => {
      controllerRan = [...planned];
      controllerCompleted = planned.slice(0, Math.ceil(planned.length / 2));
      for (const f of controllerCompleted) {
        opts.onLine?.('out', `ok ${f} (2 assertions, 10ms)`);
      }
      opts.onLine?.('out', 'thermal: thermal-headroom-exhausted - CPU package 85C >= 85C abort');
      return {done: Promise.resolve(THERMAL_REFUSAL_EXIT)};
    },
    controllerHeadroom: () => ({fit: true, reason: null}),
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => SHA,
    discover: async () => ({
      machines: [labHost('hot-a', 1), labHost('cool-b', 1.5)],
      record: async () => {},
    }),
    runRemote: (shard) => {
      if (shard.machine.name === 'hot-a') {
        return {done: Promise.resolve({
          status: THERMAL_REFUSAL_EXIT,
          log: 'thermal: thermal-headroom-exhausted - CPU package 85C >= 85C abort\n',
        })};
      }
      peerRuns.push([...shard.files]);
      return {done: new Promise((resolve) => setTimeout(() => resolve({
        status: 0,
        log: shard.files.map((f) => `ok ${f} (1 assertions, 5ms)`).join('\n'),
      }), 20))};
    },
  });
  assert.equal(status, 0);
  assert.ok(controllerCompleted.length > 0, 'controller completed partial files before exit 75');
  const peerFlat = peerRuns.flat();
  for (const done of controllerCompleted) {
    assert.ok(!peerFlat.includes(done), `already-passed controller file ${done} must not duplicate`);
  }
  for (const rem of controllerRan.filter((f) => !controllerCompleted.includes(f))) {
    assert.ok(peerFlat.includes(rem), `unreported controller file ${rem} must move to cool-b`);
  }
  assert.ok(lines.some((line) => line.includes('host-thermal-unfit (controller)')));
});

// ---------------------------------------------------------------------------
// 4. Coalescing, micro-shard suppression & 1,447-file workload simulation
// ---------------------------------------------------------------------------

test('planPeerRedistribution suppresses micro-shards and 1,447-file cascading simulation coalesces with exact conservation', async () => {
  const microCosts = [
    {file: 'test/m1.test.js', ms: 5000, jobs: 1, lane: 'ordinary'},
    {file: 'test/m2.test.js', ms: 5000, jobs: 1, lane: 'ordinary'},
  ];
  const microPlan = planPeerRedistribution(['test/m1.test.js', 'test/m2.test.js'], {
    machines: [labHost('p1', 1), labHost('p2', 1)],
    unhealthy: new Set(),
    costs: microCosts,
    fits: () => true,
    jobsOn: () => 1,
    queuedLoadByHost: new Map(),
    pendingByHost: new Map(),
    setupMs: 30_000,
  });
  assert.equal(microPlan.shards.length, 1, 'two 5s files must coalesce onto one peer, not open two 30s setups');

  // Simulate the 1,447-file workload across 5 remote hosts under serialCap where
  // 3 hosts (adam-laptop, tv-dator, adams-gamla) abort thermally at staggered times.
  const allFiles = Array.from({length: 1447}, (_, i) => `test/sim/file-${String(i).padStart(4, '0')}.test.js`);
  const costs = allFiles.map((file, i) => ({
    file, ms: 500 + ((i * 197) % 3500), jobs: 1, lane: 'ordinary',
  }));
  const costMap = new Map(costs.map((c) => [c.file, c]));
  const executedFiles = new Set();
  const shardsStartedByHost = new Map();
  const microShardsOpened = [];
  const lines = [];

  const status = await runPlacedTestFiles(allFiles, {
    env: {},
    write: (line) => lines.push(line),
    planCosts: (list) => list.map((file) => costMap.get(file)),
    runLocal: () => 0,
    runLocalChild: (planned, opts) => {
      assert.equal(opts.laneJobsCap, 1);
      assert.equal(opts.pinEfficiencyCores, true);
      for (const file of planned) executedFiles.add(file);
      return {done: new Promise((resolve) => setTimeout(() => resolve(0), 5))};
    },
    controllerHeadroom: () => ({fit: true, reason: null}),
    lastGreen: () => true,
    checkBase: () => null,
    commitAt: () => SHA,
    discover: async () => ({
      machines: [
        labHost('adam-laptop', 1.96, {laneJobsCap: 1}),
        labHost('adams-gamla', 2.15, {laneJobsCap: 1}),
        labHost('lenovo-laptop', 2.24, {laneJobsCap: 1}),
        labHost('tv-dator', 1.47, {laneJobsCap: 1}),
        labHost('carinas-windows', 1.78, {laneJobsCap: 1}),
      ],
      record: async () => {},
    }),
    runRemote: (shard) => {
      const host = shard.machine.name;
      const seq = (shardsStartedByHost.get(host) ?? 0) + 1;
      shardsStartedByHost.set(host, seq);
      if (seq > 1 && shard.files.length <= 3) {
        microShardsOpened.push({host, count: shard.files.length});
      }
      if (host === 'adam-laptop') {
        const done = shard.files.slice(0, 26);
        for (const f of done) executedFiles.add(f);
        return {done: new Promise((resolve) => setTimeout(() => resolve({
          status: THERMAL_REFUSAL_EXIT,
          log: [...done.map((f) => `ok ${f} (1 assertions, 5ms)`),
            'thermal: thermal-headroom-exhausted - CPU package 85C >= 85C abort'].join('\n'),
        }), 5))};
      }
      if (host === 'tv-dator') {
        const done = shard.files.slice(0, 184);
        for (const f of done) executedFiles.add(f);
        return {done: new Promise((resolve) => setTimeout(() => resolve({
          status: THERMAL_REFUSAL_EXIT,
          log: [...done.map((f) => `ok ${f} (1 assertions, 5ms)`),
            'thermal: thermal-headroom-exhausted - CPU package 85C >= 85C abort'].join('\n'),
        }), 10))};
      }
      if (host === 'adams-gamla') {
        const done = shard.files.slice(0, 200);
        for (const f of done) executedFiles.add(f);
        return {done: new Promise((resolve) => setTimeout(() => resolve({
          status: THERMAL_REFUSAL_EXIT,
          log: [...done.map((f) => `ok ${f} (1 assertions, 5ms)`),
            'thermal: thermal-headroom-exhausted - CPU package 85C >= 85C abort'].join('\n'),
        }), 15))};
      }
      return {done: new Promise((resolve) => setTimeout(() => {
        for (const f of shard.files) executedFiles.add(f);
        resolve({
          status: 0,
          log: shard.files.map((f) => `ok ${f} (1 assertions, 5ms)`).join('\n'),
        });
      }, 30))};
    },
  });

  assert.equal(status, 0);
  assert.equal(executedFiles.size, 1447, 'every one of the 1,447 files executed exactly once');
  assert.deepEqual(microShardsOpened, [], 'no 1-file/3-file micro-shards opened on surviving peers');
  assert.ok((shardsStartedByHost.get('carinas-windows') ?? 0) <= 2,
    `carinas-windows must coalesce redistributed work (got ${shardsStartedByHost.get('carinas-windows')} shards)`);
  assert.ok((shardsStartedByHost.get('lenovo-laptop') ?? 0) <= 2,
    `lenovo-laptop must coalesce redistributed work (got ${shardsStartedByHost.get('lenovo-laptop')} shards)`);
  const summaryLines = lines.filter((line) => line.startsWith('placement: host-summary '));
  let totalCompleted = 0;
  for (const line of summaryLines) {
    const m = /assigned=(\d+) started=(\d+) completed=(\d+) failed=(\d+) redistributed=(\d+) outstanding=(\d+)/u.exec(line);
    assert.ok(m, line);
    const [assigned, , completed, failed, redistributed, outstanding] = m.slice(1).map(Number);
    assert.equal(assigned, completed + failed + redistributed + outstanding, line);
    totalCompleted += completed;
  }
  assert.equal(totalCompleted, 1447, 'host-summary conservation matches 1,447 completed files');
});

// ---------------------------------------------------------------------------
// 5. Manifest executor timeout cancellation & descendant process-group cleanup
// ---------------------------------------------------------------------------

test('runAcceptanceManifest cancels timed-out command process group and drains grandchildren cleanly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-manifest-timeout-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const pidFile = path.join(dir, 'grandchild.pid');
  const cleanedFile = path.join(dir, 'grandchild.cleaned');
  const grandchildScript = path.join(dir, 'grandchild.mjs');
  const childScript = path.join(dir, 'child.mjs');
  fs.writeFileSync(grandchildScript, [
    'import fs from "node:fs";',
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    'process.on("SIGTERM", () => {',
    `  fs.writeFileSync(${JSON.stringify(cleanedFile)}, "cleaned");`,
    '  process.exit(0);',
    '});',
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  fs.writeFileSync(childScript, [
    'import {spawnSync} from "node:child_process";',
    `spawnSync(process.execPath, [${JSON.stringify(grandchildScript)}], {stdio: "inherit"});`,
  ].join('\n'));
  const manifestPath = 'manifest.json';
  fs.writeFileSync(path.join(dir, manifestPath), JSON.stringify({
    schemaVersion: 1,
    id: 'timeout-cleanup-witness',
    environment: {inherit: true, set: {}},
    commands: [{
      id: 'hang-with-grandchild',
      executable: process.execPath,
      argv: [childScript],
      timeoutMs: 600,
      acceptableExitCodes: [0],
      requiredArtifact: {mode: 'captured-output', path: 'out/hang.json'},
    }],
  }));

  const run = runAcceptanceManifest({root: dir, manifestPath});
  assert.equal(run.passed, false);
  assert.equal(run.commands[0].status, 'FAIL');
  assert.ok(run.commands[0].reasons.some((r) => r.includes('timed out')));
  assert.equal(fs.readFileSync(cleanedFile, 'utf8'), 'cleaned',
    'grandchild must receive SIGTERM and complete cleanup before manifest returns');
  const grandchildPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
  assert.throws(() => process.kill(grandchildPid, 0), {code: 'ESRCH'},
    'grandchild process must not outlive manifest timeout');

  // Also verify SIGKILL escalation for a process ignoring SIGTERM.
  const stubborn = runProcessGroupSync(process.execPath, [
    '-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);',
  ], {timeoutMs: 250, graceMs: 250, capture: true});
  assert.equal(stubborn.error?.code, 'ETIMEDOUT');
  assert.equal(stubborn.status, null);
});

// ---------------------------------------------------------------------------
// 6. Dual-authority continuation validation (9e176795e vs HEAD) + adversarial cases
// ---------------------------------------------------------------------------

test('continuation validation against both predecessor 9e176795e and HEAD covers valid & adversarial cases', async (t) => {
  const pred = await loadPredecessorReportModule(t);
  assert.ok(pred, `predecessor ${PREDECESSOR_BASE} must be present in git history`);

  const validateBoth = (report, planned) => ({
    head: executionReportProblems(report, {
      sha: SHA, tree: TREE, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, requiredFiles: planned,
    }).problems,
    pred: pred.executionReportProblems(report, {
      sha: SHA, tree: TREE, retryPolicy: pred.RETRY_POLICY.ADMIT_QUALIFIED, requiredFiles: planned,
    }).problems,
  });

  // Case A: Single-hop remote miss rerun on controller -> ADMITTED by BOTH.
  {
    const planned = ['test/a.test.js', 'test/b.test.js'];
    const runs = [
      makeRun({runId: 'r1', planned: ['test/a.test.js'], results: [pass('test/a.test.js')]}),
      makeRun({runId: 'r2', planned: ['test/b.test.js'], results: [fail('test/b.test.js')], exitStatus: 1}),
      makeRun({runId: 'r3', planned: ['test/b.test.js'], results: [pass('test/b.test.js')]}),
    ];
    const continuation = buildPlacementContinuation(runs, planned, 0);
    assert.ok(continuation);
    const report = buildExecutionReport({
      candidate: {sha: SHA, tree: TREE, clean: true, identity: null},
      producer: {kind: 'test', id: 'dual-a'},
      commands: [{label: 'pred', argv: ['node'], exitStatus: 0,
        obligation: TEST_EXECUTION_OBLIGATION, runs: runs.map((r) => r.runId)}],
      planned, runs, continuation,
    });
    const res = validateBoth(report, planned);
    assert.deepEqual(res.head, []);
    assert.deepEqual(res.pred, []);
  }

  // Case B: Multi-hop redistribution (Host A truncated -> Host B partially clears & truncates -> Host C clears)
  // -> ADMITTED by BOTH 9e176795e and HEAD.
  {
    const planned = ['test/a.test.js', 'test/b.test.js', 'test/c.test.js'];
    const runs = [
      makeRun({runId: 'r-a', planned, settled: [pass('test/a.test.js')], complete: false, exitStatus: 75}),
      makeRun({runId: 'r-b', planned: ['test/b.test.js', 'test/c.test.js'],
        settled: [pass('test/b.test.js')], complete: false, exitStatus: 75}),
      makeRun({runId: 'r-c', planned: ['test/c.test.js'], results: [pass('test/c.test.js')]}),
    ];
    const continuation = buildPlacementContinuation(runs, planned, 0);
    assert.ok(continuation);
    assert.equal(continuation.rounds.length, 2, 'multi-hop emits ordered intermediate and deciding rounds');
    const report = buildExecutionReport({
      candidate: {sha: SHA, tree: TREE, clean: true, identity: null},
      producer: {kind: 'test', id: 'dual-b'},
      commands: [{label: 'pred', argv: ['node'], exitStatus: 0,
        obligation: TEST_EXECUTION_OBLIGATION, runs: runs.map((r) => r.runId)}],
      planned, runs, continuation,
    });
    const res = validateBoth(report, planned);
    assert.deepEqual(res.head, []);
    assert.deepEqual(res.pred, []);
  }

  // Case C: Documented predecessor boundary (complete:true, exitStatus:75 with partial passing results):
  // HEAD admits; predecessor 9e176795e rejects execution-report-run-failed.
  {
    const planned = ['test/a.test.js', 'test/b.test.js'];
    const runs = [
      makeRun({runId: 'r-hot', planned, results: [pass('test/a.test.js')], complete: true, exitStatus: 75}),
      makeRun({runId: 'r-peer', planned: ['test/b.test.js'], results: [pass('test/b.test.js')]}),
    ];
    const continuation = buildPlacementContinuation(runs, planned, 0);
    assert.ok(continuation);
    const report = buildExecutionReport({
      candidate: {sha: SHA, tree: TREE, clean: true, identity: null},
      producer: {kind: 'test', id: 'dual-c'},
      commands: [{label: 'pred', argv: ['node'], exitStatus: 0,
        obligation: TEST_EXECUTION_OBLIGATION, runs: runs.map((r) => r.runId)}],
      planned, runs, continuation,
    });
    const res = validateBoth(report, planned);
    assert.deepEqual(res.head, []);
    assert.ok(res.pred.some((p) => p.code === 'execution-report-run-failed'));
  }

  // Adversarial A1: Causal order inversion ("time-travel continuation" [pass, fail] with rounds:[pass])
  {
    const planned = ['test/a.test.js'];
    const runs = [
      makeRun({runId: 'r-pass', planned, results: [pass('test/a.test.js')]}),
      makeRun({runId: 'r-fail', planned, results: [fail('test/a.test.js')], exitStatus: 1}),
    ];
    assert.equal(buildPlacementContinuation(runs, planned, 0), null,
      'buildPlacementContinuation must refuse time-travel clearing runs');
    const forged = buildExecutionReport({
      candidate: {sha: SHA, tree: TREE, clean: true, identity: null},
      producer: {kind: 'test', id: 'adv-time-travel'},
      commands: [{label: 'pred', argv: ['node'], exitStatus: 0,
        obligation: TEST_EXECUTION_OBLIGATION, runs: ['r-pass', 'r-fail']}],
      planned,
      runs,
      continuation: {
        of: '0'.repeat(64),
        files: ['test/a.test.js'],
        rounds: [{trigger: 'explicit', reason: 'forged', runs: ['r-pass']}],
      },
    });
    const headProblems = executionReportProblems(forged, {
      sha: SHA, tree: TREE, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, requiredFiles: planned,
    }).problems;
    assert.ok(headProblems.some((p) => p.detail.includes('reverses causal run order')),
      `HEAD must reject causal order inversion: ${JSON.stringify(headProblems)}`);
  }

  // Adversarial A1b: Time-travel bypass via complete:true exitStatus:75 with empty results
  {
    const planned = ['test/f.test.js'];
    const runs = [
      makeRun({runId: 'early-pass', planned, results: [pass('test/f.test.js')]}),
      makeRun({runId: 'later-abort', planned, results: [], complete: true, exitStatus: 75}),
    ];
    assert.equal(buildPlacementContinuation(runs, planned, 0), null);
    const forged = buildExecutionReport({
      candidate: {sha: SHA, tree: TREE, clean: true, identity: null},
      producer: {kind: 'test', id: 'adv-time-travel-exit75'},
      commands: [{label: 'pred', argv: ['node'], exitStatus: 0,
        obligation: TEST_EXECUTION_OBLIGATION, runs: ['early-pass', 'later-abort']}],
      planned,
      runs,
      continuation: {
        of: '0'.repeat(64),
        files: planned,
        rounds: [{trigger: 'explicit', reason: 'forged', runs: ['early-pass']}],
      },
    });
    const headProblems = executionReportProblems(forged, {
      sha: SHA, tree: TREE, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, requiredFiles: planned,
    }).problems;
    assert.ok(headProblems.some((p) => p.detail.includes('reverses causal run order')),
      `HEAD must reject exit-75 causal inversion: ${JSON.stringify(headProblems)}`);
  }

  // Honest parallel 2-hop recovery: peer-1 finishes [f3] (idx 2) before peer-2 aborts (idx 3),
  // then peer-3 clears [f2] (idx 4) -> chronological round split admitted by BOTH authorities.
  {
    const planned = ['test/f1.test.js', 'test/f2.test.js', 'test/f3.test.js'];
    const runs = [
      makeRun({runId: 'host-a', planned: ['test/f1.test.js', 'test/f2.test.js'],
        settled: [], complete: false, exitStatus: 75}),
      makeRun({runId: 'host-b', planned: ['test/f3.test.js'],
        settled: [], complete: false, exitStatus: 75}),
      makeRun({runId: 'peer-1', planned: ['test/f3.test.js'],
        results: [pass('test/f3.test.js')]}),
      makeRun({runId: 'peer-2', planned: ['test/f1.test.js', 'test/f2.test.js'],
        settled: [pass('test/f1.test.js')], complete: false, exitStatus: 75}),
      makeRun({runId: 'peer-3', planned: ['test/f2.test.js'],
        results: [pass('test/f2.test.js')]}),
    ];
    const continuation = buildPlacementContinuation(runs, planned, 0);
    assert.ok(continuation);
    assert.deepEqual(continuation.rounds.map((r) => r.runs), [
      ['peer-1', 'peer-2'],
      ['peer-3'],
    ]);
    const report = buildExecutionReport({
      candidate: {sha: SHA, tree: TREE, clean: true, identity: null},
      producer: {kind: 'test', id: 'honest-parallel-2hop'},
      commands: [{label: 'pred', argv: ['node'], exitStatus: 0,
        obligation: TEST_EXECUTION_OBLIGATION, runs: runs.map((r) => r.runId)}],
      planned, runs, continuation,
    });
    const res = validateBoth(report, planned);
    assert.deepEqual(res.head, []);
    assert.deepEqual(res.pred, []);
  }

  // Adversarial A2: Duplicate runId in report.runs hiding an earlier failure
  {
    const planned = ['test/a.test.js'];
    const runs = [
      makeRun({runId: 'r-fail', planned, results: [fail('test/a.test.js')], exitStatus: 1}),
      makeRun({runId: 'r-dup', planned, results: [fail('test/a.test.js')], exitStatus: 0}),
      makeRun({runId: 'r-dup', planned, results: [pass('test/a.test.js')], exitStatus: 0}),
    ];
    assert.equal(buildPlacementContinuation(runs, planned, 0), null,
      'buildPlacementContinuation must refuse duplicate runIds');
    const forged = buildExecutionReport({
      candidate: {sha: SHA, tree: TREE, clean: true, identity: null},
      producer: {kind: 'test', id: 'adv-dup-runid'},
      commands: [{label: 'pred', argv: ['node'], exitStatus: 0,
        obligation: TEST_EXECUTION_OBLIGATION, runs: ['r-fail', 'r-dup']}],
      planned,
      runs,
      continuation: {
        of: '0'.repeat(64),
        files: ['test/a.test.js'],
        rounds: [{trigger: 'explicit', reason: 'forged', runs: ['r-dup']}],
      },
    });
    const headProblems = executionReportProblems(forged, {
      sha: SHA, tree: TREE, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, requiredFiles: planned,
    }).problems;
    assert.ok(headProblems.length > 0, 'HEAD must reject duplicate runIds');
  }

  // Adversarial A3-A6: Forged green with still-failed file, missing planned file, zero-assertion pass, unsettled custody
  for (const [label, runs, continuation] of [
    ['forged green still failed', [
      makeRun({runId: 'r1', planned: ['test/a.test.js'], results: [fail('test/a.test.js')], exitStatus: 1}),
      makeRun({runId: 'r2', planned: ['test/a.test.js'], results: [fail('test/a.test.js')], exitStatus: 0}),
    ], {of: '0'.repeat(64), files: ['test/a.test.js'], rounds: [{trigger: 'explicit', reason: 'x', runs: ['r2']}]}],
    ['unexecuted planned file', [
      makeRun({runId: 'r1', planned: ['test/a.test.js'], results: [pass('test/a.test.js')]}),
    ], undefined],
    ['zero-assertion pass', [
      makeRun({runId: 'r1', planned: ['test/a.test.js'], results: [pass('test/a.test.js', 0)]}),
    ], undefined],
    ['unsettled custody', [
      makeRun({runId: 'r1', planned: ['test/a.test.js'], settled: [], complete: false, exitStatus: 255}),
    ], undefined],
  ]) {
    const planned = ['test/a.test.js', ...(label === 'unexecuted planned file' ? ['test/b.test.js'] : [])];
    const report = buildExecutionReport({
      candidate: {sha: SHA, tree: TREE, clean: true, identity: null},
      producer: {kind: 'test', id: label},
      commands: [{label: 'pred', argv: ['node'], exitStatus: 0,
        obligation: TEST_EXECUTION_OBLIGATION, runs: runs.map((r) => r.runId)}],
      planned, runs, ...(continuation ? {continuation} : {}),
    });
    const res = validateBoth(report, planned);
    assert.ok(res.head.length > 0, `HEAD must reject ${label}`);
    assert.ok(res.pred.length > 0, `9e176795e must reject ${label}`);
  }
});

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

// ---------------------------------------------------------------------------
// 7. Subreaper zombie reaping & FD-3 stop-pipe preservation inside unshare
// ---------------------------------------------------------------------------

test('subreaperSpawnSpec wraps Linux PID 1 and reaps orphaned grandchildren while preserving FD 3', (t) => {
  assert.equal(subreaperSpawnSpec('node', ['a.js'], {platform: 'linux', pid: 42, ppid: 40}).subreaped, false);
  assert.equal(subreaperSpawnSpec('node', ['a.js'], {platform: 'linux', pid: 42, ppid: 1, env: {}}).subreaped, false);
  assert.equal(subreaperSpawnSpec('node', ['a.js'], {platform: 'darwin', pid: 1}).subreaped, false);
  const wrapped = subreaperSpawnSpec('node', ['a.js'], {
    platform: 'linux', pid: 42, ppid: 1, env: {[WORKER_STOP_PIPE_ENV]: '3'},
  });
  assert.equal(wrapped.subreaped, true);
  assert.equal(wrapped.command, 'python3');
  assert.equal(wrapped.args[0], '-c');
  assert.equal(wrapped.args[1], subreaperPythonScript());
  assert.deepEqual(wrapped.args.slice(2), ['node', 'a.js']);

  // Live unshare witness on Linux hosts where unprivileged userns + python3 are available.
  if (process.platform !== 'linux') return;
  const probe = spawnSync('/usr/bin/unshare', [
    '--user', '--map-current-user', '--pid', '--fork', '--mount-proc', '--kill-child=KILL',
    'python3', '-c', 'print(1)',
  ], {encoding: 'utf8'});
  if (probe.status !== 0) return;

  const dir = makeTempDir(t, 'lagrange-subreaper-');
  const pid1Script = path.join(dir, 'pid1.mjs');
  const childScript = path.join(dir, 'child.mjs');
  fs.writeFileSync(childScript, [
    'import {spawn} from "node:child_process";',
    'import {once} from "node:events";',
    'import fs from "node:fs";',
    'import {setTimeout as delay} from "node:timers/promises";',
    'fs.writeSync(3, "stop-pipe-ok");',
    'const sub = spawn(process.execPath, ["-e",',
    '  "const c = require(\'node:child_process\').spawn(\'sleep\', [\'0.1\'], {stdio: \'ignore\'});"',
    '  + " console.log(c.pid); c.unref();"], {stdio: ["ignore", "pipe", "inherit"]});',
    'let out = ""; sub.stdout.on("data", (d) => { out += d; });',
    'await once(sub, "close");',
    'const orphanPid = Number(out.trim());',
    'if (!(orphanPid > 1)) process.exit(2);',
    'await delay(350);',
    'try { process.kill(orphanPid, 0); process.exit(3); } catch (e) {',
    '  if (e.code !== "ESRCH") process.exit(4);',
    '}',
  ].join('\n'));
  fs.writeFileSync(pid1Script, [
    'import {spawn} from "node:child_process";',
    `import {subreaperSpawnSpec} from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'scripts/lab/subreaper-launch.js')).href)};`,
    'if (process.pid !== 1) process.exit(9);',
    `const spec = subreaperSpawnSpec(process.execPath, [${JSON.stringify(childScript)}], {pid: 1});`,
    'const child = spawn(spec.command, spec.args, {',
    `  env: {...process.env, ${WORKER_STOP_PIPE_ENV}: "3"},`,
    '  stdio: ["ignore", "inherit", "inherit", "pipe"],',
    '});',
    'let pipeText = ""; child.stdio[3].on("data", (d) => { pipeText += String(d); });',
    'child.on("close", (code) => {',
    '  if (pipeText !== "stop-pipe-ok") process.exit(8);',
    '  process.exit(code ?? 1);',
    '});',
  ].join('\n'));
  const run = spawnSync('/usr/bin/unshare', [
    '--user', '--map-current-user', '--pid', '--fork', '--mount-proc', '--kill-child=KILL',
    process.execPath, pid1Script,
  ], {encoding: 'utf8', timeout: 15_000});
  assert.equal(run.status, 0, `subreaper unshare failed: stdout=${run.stdout} stderr=${run.stderr}`);
});

// ---------------------------------------------------------------------------
// 8. Host-UID-map capability routing (nightly admission & host-PID-1 EPERM)
// ---------------------------------------------------------------------------

test('attachHostUidMapRequirements routes nightly-admission & PID-1 EPERM tests to controller', () => {
  const sampleCosts = [
    {file: 'test/solve/evidence-store.test.js', ms: 2000, jobs: 1, lane: 'ordinary'},
    {file: 'test/scripts/proof-authority.test.js', ms: 2000, jobs: 1, lane: 'ordinary'},
    {file: 'test/scripts/nightly-lab-execution.test.js', ms: 2000, jobs: 1, lane: 'ordinary'},
    {file: 'test/scripts/nightly-lab-admission.test.js', ms: 2000, jobs: 1, lane: 'ordinary'},
    {file: 'test/scripts/execution-obligation-continuation.test.js', ms: 2000, jobs: 1, lane: 'ordinary'},
    {file: 'test/scripts/host-pacing-plain.test.js', ms: 120_000, jobs: 1, lane: 'ordinary'},
  ];
  const enriched = attachHostUidMapRequirements(REPO_ROOT, sampleCosts);
  for (const file of sampleCosts.slice(0, 5).map((c) => c.file)) {
    const entry = enriched.find((c) => c.file === file);
    assert.equal(entry.requiresHostUidMap, true, `${file} must require host-uid-map`);
  }
  const plain = enriched.find((c) => c.file === 'test/scripts/host-pacing-plain.test.js');
  assert.equal(Boolean(plain.requiresHostUidMap), false);

  const machines = [
    {name: '(controller)', controller: true, speed: 1, tier: 2, capability: {}},
    {name: 'worker-a', controller: false, sshTarget: 'u@a', speed: 1.5, tier: 0, capability: {}},
  ];
  const shards = placeTestFiles(enriched, machines, {setupMs: 30_000});
  const ctrlShard = shards.find((s) => s.machine.controller);
  const remoteShard = shards.find((s) => !s.machine.controller);
  assert.ok(ctrlShard && remoteShard);
  for (const file of sampleCosts.slice(0, 5).map((c) => c.file)) {
    assert.ok(ctrlShard.files.includes(file), `${file} must route to controller`);
  }
  assert.deepEqual(remoteShard.files, ['test/scripts/host-pacing-plain.test.js']);
});

// ---------------------------------------------------------------------------
// 9. Scheduling-only timing cache: clean recording & zero double-scaling
// ---------------------------------------------------------------------------

test('placement-timing-cache records only clean greens and never double-scales same-host paced samples', (t) => {
  const dir = makeTempDir(t, 'lagrange-timing-cache-');
  const cachePath = path.join(dir, 'placement-timing-cache.json');
  const machineA = {
    name: 'adam-laptop',
    speed: 6.0,
    laneJobsCap: 1,
    policy: {maxLaneJobs: 1, cpuQuotaPercent: 50, speedMultiplier: 1.5},
    capability: {nodeVersion: 'v22.23.2', cpuSampleMs: 309, thermal: 'measured'},
  };
  const machineB = {
    name: 'tv-dator',
    speed: 2.0,
    laneJobsCap: 1,
    policy: {maxLaneJobs: 1, cpuQuotaPercent: 100, cpuAffinity: '8-9', speedMultiplier: 1.35},
    capability: {nodeVersion: 'v22.23.2', cpuSampleMs: 233, thermal: 'measured'},
  };
  const costs = [
    {file: 'test/a.test.js', ms: 355, jobs: 1, lane: 'ordinary'},
    {file: 'test/retried.test.js', ms: 355, jobs: 1, lane: 'ordinary'},
    {file: 'test/zero.test.js', ms: 355, jobs: 1, lane: 'ordinary'},
    {file: 'test/cold.test.js', ms: 500, jobs: 1, lane: 'ordinary'},
  ];
  const digests = new Map([
    ['test/a.test.js', 'd'.repeat(40)],
    ['test/retried.test.js', 'e'.repeat(40)],
    ['test/zero.test.js', 'f'.repeat(40)],
    ['test/cold.test.js', '1'.repeat(40)],
  ]);
  const outcome = {
    status: 0,
    log: [
      'ok test/a.test.js (12 assertions, 18000ms)',
      'not ok test/retried.test.js (1 assertions, 4000ms)',
      'ok test/retried.test.js (5 assertions, 3500ms)',
      'ok test/zero.test.js (0 assertions, 100ms)',
    ].join('\n'),
  };
  const now = 1_700_000_000_000;
  const writer = prepareTimingContext({
    timingCachePath: cachePath, contentDigests: digests, controllerCpuSampleMs: 156, now,
  });
  const count = writer.recordSettled({machine: machineA, outcome, costs, at: now});
  assert.equal(count, 1, 'only clean single-attempt positive-assertion green recorded');
  const reader = prepareTimingContext({timingCachePath: cachePath, contentDigests: digests, now});
  const {costOn} = reader;
  // Expired (> 30d TTL) samples are pruned on load before scheduling.
  assert.deepEqual(reader.load(now + (31 * 24 * 60 * 60 * 1000)).samples, {});

  // Same-host exact pacing -> raw 18,000ms (NEVER 18,000 * 6.0 = 108,000ms!).
  assert.equal(costOn(machineA, costs[0]), 18_000);
  // Same-host quota change (50% -> 100%) -> scales ONLY by quota ratio (18,000 * 50/100 = 9,000ms).
  const machineAQuota100 = {...machineA, policy: {...machineA.policy, cpuQuotaPercent: 100}};
  assert.equal(costOn(machineAQuota100, costs[0]), 9_000);
  // Cross-host transfer -> normalized once via effectiveSpeedAtObs (18,000 / 6.0 * 2.0 = 6,000ms).
  assert.equal(costOn(machineB, costs[0]), 6_000);
  // Cold file -> baseline cost.ms * machine.speed.
  assert.equal(costOn(machineB, costs[3]), 1_000);
  // Changed content digest -> invalidates stale sample back to baseline.
  const changed = new Map(digests);
  changed.set('test/a.test.js', '2'.repeat(40));
  const changedCtx = prepareTimingContext({
    timingCachePath: cachePath, contentDigests: changed, now,
  });
  assert.equal(changedCtx.costOn(machineA, costs[0]), 355 * 6.0);
});

// ---------------------------------------------------------------------------
// 10. Incremental controller adjudication & Phase-2 canonical section flush
// ---------------------------------------------------------------------------

test('incremental adjudicator runs shard-1 reds before shard-2 finishes and flushes sections in Phase 2', async (t) => {
  const dir = makeTempDir(t, 'lagrange-inc-adj-');
  const mainReport = path.join(dir, 'execution-sections.ndjson');
  const controller = {name: '(controller)', controller: true};
  const context = {activeByHost: new Map()};
  const events = [];
  const checkout = {head: SHA, tree: TREE, clean: true};
  const shard1 = {machine: {name: 'worker-a', gapsKey: 'v22'}, files: ['test/red.test.js']};
  const shard2 = {machine: {name: 'worker-b', gapsKey: 'v22'}, files: ['test/slow.test.js']};

  let shard2Done = false;
  const adjudicator = createIncrementalAdjudicator({
    controller,
    context,
    executionReportFile: mainReport,
    rerunCap: 20,
    write: () => {},
    root: dir,
    controllerHeadroom: () => ({fit: true}),
    launchLocal: (files, opts) => {
      events.push({type: 'adj-start', files, shard2Done});
      const tempPath = opts.env?.[EXECUTION_SECTIONS_ENV];
      assert.ok(tempPath && tempPath !== mainReport, 'adjudication must write to private temp report');
      appendExecutionSection(tempPath, {
        kind: 'start', runId: 'adj-1', checkout, argv: files, planned: files,
      });
      appendExecutionSection(tempPath, {
        kind: 'end', runId: 'adj-1', checkout, argv: files, planned: files,
        exitStatus: 0, results: [pass(files[0])],
      });
      opts.onLine?.('out', `ok ${files[0]} (3 assertions, 50ms)`);
      return {done: Promise.resolve(0), abort: () => {}};
    },
  });

  // Shard 1 finishes early with a red file; adjudication begins while shard 2 is still running.
  adjudicator.enqueueShardReds(shard1, ['test/red.test.js']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(events.length, 1);
  assert.equal(events[0].shard2Done, false, 'adjudication started before shard 2 finished');
  assert.equal(fs.existsSync(mainReport), false, 'buffered sections must not flush before Phase 1');

  // Phase 1: Both remote shards relay into mainReport.
  shard2Done = true;
  appendExecutionSection(mainReport, {
    kind: 'start', runId: 'remote-1', checkout, argv: shard1.files, planned: shard1.files,
  });
  appendExecutionSection(mainReport, {
    kind: 'end', runId: 'remote-1', checkout, argv: shard1.files, planned: shard1.files,
    exitStatus: 1, results: [fail('test/red.test.js')],
  });
  appendExecutionSection(mainReport, {
    kind: 'start', runId: 'remote-2', checkout, argv: shard2.files, planned: shard2.files,
  });
  appendExecutionSection(mainReport, {
    kind: 'end', runId: 'remote-2', checkout, argv: shard2.files, planned: shard2.files,
    exitStatus: 0, results: [pass('test/slow.test.js')],
  });

  // Phase 2: Adjudicator flushes buffered sections strictly after remote relays.
  const recordedMisses = [];
  const result = await adjudicator.finalize({
    fleet: {record: async (host, key, misses) => recordedMisses.push({host, key, misses})},
    lastGreen: () => false,
  });
  assert.equal(result.overCap, false);
  assert.deepEqual(result.statuses, [0]);
  assert.deepEqual(recordedMisses, [{host: 'worker-a', key: 'v22', misses: ['test/red.test.js']}]);

  // Verify canonical run order [remote-1, remote-2, adj-1] passes BOTH 9e176795e and HEAD!
  const runs = readExecutionRuns(mainReport);
  assert.deepEqual(runs.map((r) => r.runId), ['remote-1', 'remote-2', 'adj-1']);
  const planned = ['test/red.test.js', 'test/slow.test.js'];
  const continuation = buildPlacementContinuation(runs, planned, 0);
  assert.ok(continuation);
  assert.deepEqual(continuation.files, ['test/red.test.js']);
  const report = buildExecutionReport({
    candidate: {sha: SHA, tree: TREE, clean: true, identity: null},
    producer: {kind: 'test', id: 'inc-adj'},
    commands: [{label: 'pred', argv: ['node'], exitStatus: 0,
      obligation: TEST_EXECUTION_OBLIGATION, runs: runs.map((r) => r.runId)}],
    planned, runs, continuation,
  });
  assert.deepEqual(executionReportProblems(report, {
    sha: SHA, tree: TREE, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, requiredFiles: planned,
  }).problems, []);
  const pred = await loadPredecessorReportModule(t);
  assert.deepEqual(pred.executionReportProblems(report, {
    sha: SHA, tree: TREE, retryPolicy: pred.RETRY_POLICY.ADMIT_QUALIFIED, requiredFiles: planned,
  }).problems, []);

  // Over-cap must immediately abort any in-flight adjudication child and delete temp files.
  let aborted = false;
  let capturedTempFile = null;
  const overCapAdj = createIncrementalAdjudicator({
    controller,
    context: {activeByHost: new Map()},
    executionReportFile: mainReport,
    rerunCap: 1,
    write: () => {},
    root: dir,
    controllerHeadroom: () => ({fit: true}),
    launchLocal: (files, opts) => {
      capturedTempFile = opts.env?.[EXECUTION_SECTIONS_ENV];
      fs.writeFileSync(capturedTempFile, '{"kind":"start"}\n');
      let resolveDone;
      const done = new Promise((resolve) => {
        resolveDone = resolve;
      });
      return {
        done,
        abort: () => {
          aborted = true;
          resolveDone(1);
        },
      };
    },
  });
  overCapAdj.enqueueShardReds(shard1, ['test/red.test.js']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  overCapAdj.enqueueShardReds(shard2, ['test/red2.test.js']);
  assert.equal(aborted, true, 'overCap must immediately abort in-flight adjudication child');
  assert.equal(fs.existsSync(capturedTempFile), false, 'overCap abort must clean up temp file');
  const overRes = await overCapAdj.finalize({
    fleet: {record: async () => {}}, lastGreen: () => false,
  });
  assert.equal(overRes.overCap, true);
});
