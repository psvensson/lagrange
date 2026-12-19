import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {REQUIRES_DOCKER} from '../../scripts/checks/test-resource-classification-constants.js';
import {nativeShard} from '../../scripts/lab/harnessd.js';
import {runBatches} from '../../scripts/lab/placement-batches.js';
import {
  DEFAULT_MAX_FILES_PER_BATCH,
  DEFAULT_UNKNOWN_FILE_MS,
  DEFAULT_UNKNOWN_UNCERTAINTY,
  NATIVE_MAX_BUNDLE_BYTES,
  PREFLIGHT_REASON,
  assignShardsBySchedule,
  effectiveFileMs,
  effectiveSpeedForCost,
  estimateShardWallMs,
  preflightNativeShard,
  simulateAssignedShards,
} from '../../scripts/lab/placement-scheduler.js';
import {
  extractCleanShardObservations,
  loadTimingStore,
  preparePlacementTiming,
  recordTimingObservations,
} from '../../scripts/lab/placement-timing.js';
import {
  PLACEMENT_EXIT, placeTestFiles, placementScript, planLabSplit, runPlacedTestFiles,
} from '../../scripts/lab/probe.js';

const CONTROLLER = {name: '(controller)', controller: true, speed: 1, cores: 20, memKiB: 32e6};
const SHA = 'a'.repeat(40);
const jobsOn = (machine, cost) => {
  if (machine.controller) return cost.jobs;
  const cap = machine.memKiB && machine.memKiB < 10e6 ? 1 : 2;
  return Math.min(cost.jobs, cap);
};
const labHost = (name, speed, extra = {}) => ({
  name, controller: false, speed, cores: 8, memKiB: 16e6, avoid: [], ...extra,
});

test('slow host, per-lane speed, indivisible 240s file, and unknown-file uncertainty are priced accurately', () => {
  const fast = labHost('fast', 1.2, {laneSpeeds: {ordinary: 1.0, integration: 2.5}});
  const slow = labHost('slow', 2.4, {laneSpeeds: {ordinary: 2.4, integration: 1.2}});
  assert.equal(effectiveSpeedForCost(fast, {lane: 'integration'}), 2.5);
  assert.equal(effectiveSpeedForCost(slow, {lane: 'integration'}), 1.2);
  assert.equal(effectiveSpeedForCost(fast, {lane: 'unit'}), 1.2);

  // Unknown files carry uncertainty instead of 0ms and fit remote lab hosts cleanly.
  const unknownEstimate = effectiveFileMs({file: 'test/new.test.js', jobs: 4, unknown: true});
  assert.equal(unknownEstimate, DEFAULT_UNKNOWN_FILE_MS * DEFAULT_UNKNOWN_UNCERTAINTY);
  const remoteOnly = placeTestFiles(
    [{file: 'test/new.test.js', lane: 'ordinary', jobs: 4, unknown: true}],
    [fast, slow],
    {setupMs: 25_000},
  );
  assert.equal(remoteOnly.reduce((sum, s) => sum + s.files.length, 0), 1,
    'unknown file fits remote hosts without throwing PlacementRefusal');

  // planLabSplit with empty costs (all unknown files) routes to free lab hosts, not reserved controller.
  const split = planLabSplit(
    [{resourceClass: 'ordinary', jobs: 4, files: ['test/u1.test.js', 'test/u2.test.js', 'test/u3.test.js', 'test/u4.test.js']}],
    [fast, slow],
    {controller: CONTROLLER, costs: []},
  );
  assert.equal(split.controller.reserve, true);
  assert.equal(
    split.assignments.filter((a) => a.machine.controller).reduce((n, a) => n + a.lanes.length, 0),
    0,
    'reserved controller must receive zero unknown ordinary files when free lab hosts exist',
  );
  assert.equal(
    split.assignments.filter((a) => !a.machine.controller)
      .reduce((n, a) => n + a.lanes.reduce((c, l) => c + l.files.length, 0), 0),
    4,
    'all 4 unknown files placed onto free lab hosts',
  );

  // Mixed-lane batch with serial file first still runs parallel files across full worker count.
  const mixedCosts = [
    {file: 'test/serial.test.js', ms: 30_000, jobs: 1, lane: 'exclusive'},
    ...Array.from({length: 8}, (_, i) => ({
      file: `test/par-${i}.test.js`, ms: 10_000, jobs: 4, lane: 'ordinary',
    })),
  ];
  const mixedSim = simulateAssignedShards(
    [{machine: CONTROLLER, files: mixedCosts.map((c) => c.file), loadMs: 50_000}],
    new Map(mixedCosts.map((c) => [c.file, c])),
    {jobsOn, coldSetupMs: 25_000},
  );
  assert.equal(mixedSim.simulatedMakespanMs, 50_000,
    'serial file at index 0 must not collapse 4-worker parallel files to 1 worker');

  // Concrete lane-sequential counterexamples (1 host, speed 1, same batch, 0 setup, 0 wait):
  // 1) 240s ordinary (4 slots) + 240s bootstrap (2 slots) -> BOTH predicted and simulated = 480s.
  const singleHost = labHost('single-host', 1.0, {cores: 12, memKiB: 16e6});
  const unCappedJobsOn = (_machine, cost) => cost.jobs;
  const ordBootCosts = [
    {file: 'test/ord-240s.test.js', ms: 240_000, jobs: 4, lane: 'ordinary'},
    {file: 'test/boot-240s.test.js', ms: 240_000, jobs: 2, lane: 'bootstrap'},
  ];
  assert.equal(
    estimateShardWallMs(singleHost, ordBootCosts, {jobsOn: unCappedJobsOn, coldSetupMs: 0}),
    480_000,
    '240s ordinary + 240s bootstrap must predict 480s sequentially',
  );
  const ordBootAssigned = assignShardsBySchedule(ordBootCosts, [singleHost], {
    fits: () => true, jobsOn: unCappedJobsOn, coldSetupMs: 0, warmSetupMs: 0,
  });
  assert.equal(ordBootAssigned.shards[0].loadMs, 480_000);
  const ordBootSim = simulateAssignedShards(
    ordBootAssigned.shards,
    new Map(ordBootCosts.map((c) => [c.file, c])),
    {jobsOn: unCappedJobsOn, coldSetupMs: 0, warmSetupMs: 0},
  );
  assert.equal(ordBootSim.predictedMakespanMs, 480_000);
  assert.equal(ordBootSim.simulatedMakespanMs, 480_000);

  // 2) 240s ordinary (4 slots) + 240s exclusive (1 slot) -> BOTH predicted and simulated = 480s.
  const ordExclCosts = [
    {file: 'test/ord-240s.test.js', ms: 240_000, jobs: 4, lane: 'ordinary'},
    {file: 'test/excl-240s.test.js', ms: 240_000, jobs: 1, lane: 'exclusive'},
  ];
  assert.equal(
    estimateShardWallMs(singleHost, ordExclCosts, {jobsOn: unCappedJobsOn, coldSetupMs: 0}),
    480_000,
    '240s ordinary + 240s exclusive must predict 480s sequentially',
  );
  const ordExclAssigned = assignShardsBySchedule(ordExclCosts, [singleHost], {
    fits: () => true, jobsOn: unCappedJobsOn, coldSetupMs: 0, warmSetupMs: 0,
  });
  assert.equal(ordExclAssigned.shards[0].loadMs, 480_000);
  const ordExclSim = simulateAssignedShards(
    ordExclAssigned.shards,
    new Map(ordExclCosts.map((c) => [c.file, c])),
    {jobsOn: unCappedJobsOn, coldSetupMs: 0, warmSetupMs: 0},
  );
  assert.equal(ordExclSim.predictedMakespanMs, 480_000);
  assert.equal(ordExclSim.simulatedMakespanMs, 480_000);

  // One 240s test on 4 workers cannot finish in 60s.
  const hugeCost = {file: 'test/huge-240s.test.js', ms: 240_000, jobs: 4, lane: 'ordinary'};
  const estimate = estimateShardWallMs(CONTROLLER, [hugeCost], {jobsOn, coldSetupMs: 25_000});
  assert.equal(estimate, 240_000, 'indivisible single file bounds batch wall time');

  // Slow host receives proportionally less work than fast host.
  const costs = Array.from({length: 30}, (_, i) => ({
    file: `test/unit/case-${String(i).padStart(2, '0')}.test.js`,
    ms: 30_000,
    jobs: 4,
    lane: 'ordinary',
  }));
  const shards = placeTestFiles(costs, [CONTROLLER, fast, slow], {setupMs: 25_000});
  const countOf = (name) => shards.find((s) => s.machine.name === name)?.files.length ?? 0;
  assert.ok(countOf('slow') < countOf('fast'), 'slower host takes fewer files');
  assert.equal(shards.reduce((sum, s) => sum + s.files.length, 0), costs.length);
});

test('one 49th file prices the extra batch setup during assignment rather than after', () => {
  const hostA = labHost('host-a', 1.0);
  const hostB = labHost('host-b', 1.05);
  // 49 identical fast files with cold setup 25s, warm setup 15s, controller hot.
  const costs = Array.from({length: DEFAULT_MAX_FILES_PER_BATCH + 1}, (_, i) => ({
    file: `test/unit/f-${String(i).padStart(2, '0')}.test.js`,
    ms: 2_000,
    jobs: 2,
    lane: 'ordinary',
  }));
  const hotController = {...CONTROLLER, tier: 2};
  const {shards} = assignShardsBySchedule(costs, [hotController, hostA, hostB], {
    fits: (m, c) => !(m.controller && c.remoteOnly),
    jobsOn,
    coldSetupMs: 25_000,
    warmSetupMs: 15_000,
  });
  const countA = shards.find((s) => s.machine.name === 'host-a').files.length;
  const countB = shards.find((s) => s.machine.name === 'host-b').files.length;
  assert.ok(countA <= DEFAULT_MAX_FILES_PER_BATCH, `host-a stayed within 1 batch (${countA})`);
  assert.ok(countB <= DEFAULT_MAX_FILES_PER_BATCH, `host-b stayed within 1 batch (${countB})`);
  assert.equal(countA + countB, DEFAULT_MAX_FILES_PER_BATCH + 1);
});

test('hot controller, busy lease, and incompatible hosts respect tiers and capability gates', () => {
  const hotController = {...CONTROLLER, tier: 2, capability: {dockerReachable: true}};
  const freeLab = labHost('free-lab', 1.3, {capability: {dockerReachable: false}});
  const busyLab = labHost('busy-lab', 1.2, {
    tier: 1, waitMs: 180_000, capability: {dockerReachable: false},
  });
  const incompatibleLab = labHost('incompat-lab', 1.0, {
    capability: {dockerReachable: false, tools: {}},
  });
  const costs = [
    {file: 'test/sensitive.test.js', ms: 20_000, jobs: 1, controllerOnly: true},
    {file: 'test/docker.test.js', ms: 20_000, jobs: 1, requires: ['docker']},
    ...Array.from({length: 12}, (_, i) => ({
      file: `test/ordinary-${i}.test.js`, ms: 30_000, jobs: 2,
    })),
  ];
  const shards = placeTestFiles(costs, [hotController, freeLab, busyLab, incompatibleLab], {
    setupMs: 20_000,
  });
  const ctrlFiles = shards.find((s) => s.machine.controller)?.files ?? [];
  assert.ok(ctrlFiles.includes('test/sensitive.test.js'), 'hot controller keeps controller-only');
  assert.ok(ctrlFiles.includes('test/docker.test.js'), 'hot controller keeps docker-required');
  assert.equal(ctrlFiles.length, 2, 'hot controller takes zero ordinary files while free hosts exist');
  assert.equal(shards.find((s) => s.machine.name === 'busy-lab'), undefined,
    'tier-1 busy host is unused when tier-0 free hosts fit');
});

test('local placement cutoff uses lane-sequential makespan rather than divided work sum',
  async () => {
    const files = ['test/ord-240s.test.js', 'test/boot-240s.test.js'];
    let discovered = false;
    let ranRemotely = false;
    const fastPeer = labHost('peer-1', 1.0);
    const status = await runPlacedTestFiles(files, {
      env: {},
      write: () => {},
      commitAt: () => SHA,
      checkBase: () => null,
      // Divided sum would be 240s/4 + 240s/2 = 180s (< 300s cutoff), but true lane-sequential
      // wall time is 480s (>= 300s cutoff) so placement MUST engage.
      planCosts: () => [
        {file: files[0], ms: 240_000, jobs: 4, lane: 'ordinary'},
        {file: files[1], ms: 240_000, jobs: 2, lane: 'bootstrap'},
      ],
      discover: async () => {
        discovered = true;
        return {machines: [fastPeer]};
      },
      runLocal: () => 0,
      runRemote: ({files: remoteFiles}) => {
        ranRemotely = true;
        return {
          done: Promise.resolve({
            status: 0,
            log: remoteFiles.map((f) => `ok ${f} (1 assertions, 5ms)`).join('\n'),
          }),
        };
      },
    });
    assert.equal(status, 0);
    assert.equal(discovered, true, '480s lane-sequential plan must cross the 300s local cutoff');
    assert.equal(ranRemotely, true, 'crossing cutoff must place one lane onto the ready lab host');
  });

async function runCriticalLaneSample(peerTimesMs, {peer, controllerCapability, controllerHeadroom,
  requires = [], jobs = 4, untimedFirst = 0} = {}) {
  const localFile = 'test/scripts/proof-authority.test.js';
  const peerFiles = peerTimesMs.map((_, index) => `test/ordinary-${index}.test.js`);
  const files = [localFile, ...peerFiles];
  const peerCosts = peerFiles.map((file, index) => ({
    file, ms: peerTimesMs[index], jobs, lane: 'ordinary', requires,
  }));
  const costs = [
    ...peerCosts.slice(0, untimedFirst),
    {file: localFile, ms: 360_000, jobs, lane: 'ordinary'},
    ...peerCosts.slice(untimedFirst),
  ];
  const calls = {discovery: 0, checkBase: 0, lines: [], local: [], remote: []};
  assert.equal(await runPlacedTestFiles(files, {
    env: {},
    write: (line) => calls.lines.push(line),
    commitAt: () => SHA,
    checkBase: () => {
      calls.checkBase += 1;
      return null;
    },
    planCosts: () => costs,
    controllerCapability,
    controllerHeadroom,
    discover: async () => {
      calls.discovery += 1;
      return {machines: [peer ?? labHost('peer', 1)]};
    },
    runLocal: (planned) => {
      calls.local.push(...planned);
      return 0;
    },
    runRemote: ({files: planned}) => {
      calls.remote.push(...planned);
      return {done: Promise.resolve({status: 0,
        log: planned.map((file) => `ok ${file} (1 assertions, 5ms)`).join('\n')})};
    },
  }), 0);
  assert.deepEqual([...calls.local, ...calls.remote].sort(), [...files].sort());
  return {calls, files, peerFiles};
}

test('automatic placement avoids a remote job that cannot shorten the local plan', async () => {
  // Both files fit in one local wave. Offloading the short one saves no time.
  const {calls, files} = await runCriticalLaneSample([120_000]);
  assert.equal(calls.discovery, 1);
  assert.deepEqual(calls.remote, []);
  assert.equal(calls.checkBase, 0);
  assert.deepEqual(calls.local, files);
  assert.match(calls.lines[0], /^placement: local - no lab machine would shorten this run$/u);
});

test('automatic placement still helps when files do not fit into the local lane estimate', async () => {
  // The local work/slots bound is six minutes. Five indivisible 200-second files
  // need two waves on the three workers left by the six-minute file.
  const {calls} = await runCriticalLaneSample([200_000, 200_000, 200_000, 200_000, 200_000]);
  assert.ok(calls.remote.length > 0);
});

test('automatic placement accounts for untimed files already ordered first in a lane', async () => {
  // The runner prices untimed files at the measured lane median and runs them first.
  // With two jobs the 360-second file starts at 60 seconds, although LPT would start it at zero.
  const {calls, peerFiles} = await runCriticalLaneSample(
    [60_000, 60_000, 60_000, 60_000, 60_000], {jobs: 2, untimedFirst: 2},
  );
  assert.deepEqual(calls.remote, peerFiles);
});

test('automatic placement preserves headroom and capability routing when the split costs more',
  async () => {
    const peer = labHost('peer', 1, {waitMs: 240_000, capability: {dockerReachable: true}});
    const hot = await runCriticalLaneSample([120_000], {peer,
      controllerHeadroom: () => ({fit: false, reason: 'load exceeds the limit'})});
    assert.deepEqual(hot.calls.remote, hot.peerFiles);
    const needsDocker = await runCriticalLaneSample([120_000], {peer,
      controllerCapability: {dockerReachable: false}, requires: [REQUIRES_DOCKER]});
    assert.deepEqual(needsDocker.calls.remote, needsDocker.peerFiles);
  });

test('preflight fails closed on missing/unknown facts and refuses oversized native bundles (>720 KiB)',
  async (t) => {
    const allTrue = {
      bundleBytes: 64 * 1024,
      shaReachable: true,
      nodeMajorCompatible: true,
      hasRequiredTools: true,
      telemetryFresh: true,
      identityValid: true,
    };
    assert.deepEqual(preflightNativeShard(allTrue), {ok: true, reasons: []});

    // Missing/omitted/undefined readiness facts MUST fail closed (never treated as true).
    const omitted = preflightNativeShard({bundleBytes: 64 * 1024});
    assert.equal(omitted.ok, false);
    assert.deepEqual(omitted.reasons, [
      PREFLIGHT_REASON.MISSING_OBJECTS,
      PREFLIGHT_REASON.NODE_INCOMPATIBLE,
      PREFLIGHT_REASON.TOOLS_MISSING,
      PREFLIGHT_REASON.TELEMETRY_STALE,
      PREFLIGHT_REASON.IDENTITY_INVALID,
    ]);

    assert.deepEqual(preflightNativeShard({...allTrue, bundleBytes: Number.NaN}), {
      ok: false, reasons: [PREFLIGHT_REASON.BUNDLE_TOO_LARGE],
    });
    const oversized = preflightNativeShard({...allTrue, bundleBytes: NATIVE_MAX_BUNDLE_BYTES + 1});
    assert.equal(oversized.ok, false);
    assert.deepEqual(oversized.reasons, [PREFLIGHT_REASON.BUNDLE_TOO_LARGE]);

    const multiFail = preflightNativeShard({
      bundleBytes: NATIVE_MAX_BUNDLE_BYTES + 10,
      shaReachable: false,
      nodeMajorCompatible: false,
      hasRequiredTools: false,
      telemetryFresh: false,
      identityValid: false,
    });
    assert.equal(multiFail.ok, false);
    assert.deepEqual(multiFail.reasons, [
      PREFLIGHT_REASON.BUNDLE_TOO_LARGE,
      PREFLIGHT_REASON.MISSING_OBJECTS,
      PREFLIGHT_REASON.NODE_INCOMPATIBLE,
      PREFLIGHT_REASON.TOOLS_MISSING,
      PREFLIGHT_REASON.TELEMETRY_STALE,
      PREFLIGHT_REASON.IDENTITY_INVALID,
    ]);

    // Real nativeShard enforces the 720 KiB bundle limit fail-closed without calling Harnessd.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'step7a-oversized-bundle-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    let remoteCalls = 0;
    const bundlePath = path.join(root, 'oversized.bundle');
    fs.writeFileSync(bundlePath, Buffer.alloc(NATIVE_MAX_BUNDLE_BYTES + 16, 0x41));
    const fixedNow = 1_760_000_000_000;
    const machine = {
      name: 'alpha',
      capability: {
        bootId: 'boot-1',
        probedAt: fixedNow - 10_000,
        nodeVersion: 'v22.22.3',
        thermal: 'measured',
        repoPath: '/repo',
        repo: {present: true, head: SHA, nodeModules: true, dependenciesCurrent: true},
        tools: {git: true},
        usernsAvailable: true,
      },
      readiness: {ready: true, missing: [], gaps: []},
      requirement: {nodeMinimum: '22.12.0'},
      factor: 1,
      target: {host: 'alpha', endpoint: 'peer@alpha'},
      repoPath: '/repo',
      speed: 1,
      nodeMajor: '22',
      avoid: [],
    };
    const outcome = await nativeShard(
      {machine, files: ['test/a.test.js']},
      {sha: SHA, deadlineMs: 5000, now: () => fixedNow},
      {
        root,
        args: ['', '', '', '', ''],
        bundleFor: () => bundlePath,
        script: (list, head) => placementScript(list, true, head),
        call: async () => {
          remoteCalls += 1;
          return {status: 0, log: `placement-head=${SHA}`};
        },
      },
    ).done;
    assert.equal(remoteCalls, 0, 'oversized delta never invokes remote Harnessd');
    assert.equal(outcome.status, PLACEMENT_EXIT.SETUP);
    assert.equal(outcome.preDispatchRefusal, true);
    assert.equal(outcome.reason, `Harnessd native preflight refused: ${PREFLIGHT_REASON.BUNDLE_TOO_LARGE}`);
    assert.equal(fs.existsSync(bundlePath), false, 'temporary bundle cleaned up on refusal');
  });

test('lost worker and mid-batch cancellation keep exact unstarted-only work stealing and zero duplicate live runs',
  async () => {
    const files = Array.from({length: 120}, (_, i) => `test/suite-${String(i).padStart(3, '0')}.test.js`);
    const costs = files.map((file) => ({file, ms: 20_000, jobs: 2}));
    const host1 = labHost('worker-1', 1.0);
    const host2 = labHost('worker-2', 1.2);
    const shards = [
      {machine: host1, files: files.slice(0, 96)},
      {machine: host2, files: files.slice(96)},
    ];
    const startedByFile = new Map();
    let cancelled = false;
    const leftovers = await runBatches({
      shards,
      costs,
      fits: () => true,
      jobsOn,
      setupMs: 10_000,
      cancelled: () => cancelled,
      run: async ({machine, files: batchFiles}) => {
        for (const f of batchFiles) {
          assert.equal(startedByFile.has(f), false, `no duplicate live dispatch for ${f}`);
          startedByFile.set(f, machine.name);
        }
        if (machine.name === 'worker-1') {
          // Simulate lost worker after first batch (retires worker-1; worker-2 steals only unstarted batch 2).
          return false;
        }
        return true;
      },
    });
    assert.deepEqual(leftovers, [], 'free compatible worker-2 drained unstarted batch from lost worker-1');
    assert.equal(startedByFile.size, files.length, 'exact invocation coverage across all 120 files');

    // Mid-batch cancellation leaves unstarted batches untouched and dispatches zero batches after cancel.
    const seenBeforeCancel = [];
    cancelled = false;
    const unstartedAfterCancel = await runBatches({
      shards,
      costs,
      fits: () => true,
      jobsOn,
      setupMs: 10_000,
      cancelled: () => cancelled,
      run: async ({files: batchFiles}) => {
        seenBeforeCancel.push(...batchFiles);
        cancelled = true;
        return true;
      },
    });
    assert.equal(seenBeforeCancel.length + unstartedAfterCancel.length, files.length);
    assert.ok(unstartedAfterCancel.length > 0, 'cancellation stops claiming remaining unstarted batches');
    assert.equal(new Set([...seenBeforeCancel, ...unstartedAfterCancel]).size, files.length);

    // Lost remote connection under runPlacedTestFiles never duplicates already-reported files.
    const reported = [];
    const localRan = [];
    const status = await runPlacedTestFiles(files.slice(0, 40), {
      env: {},
      write: () => {},
      commitAt: () => SHA,
      checkBase: () => null,
      planCosts: (list) => list.map((file) => ({file, ms: 30_000, jobs: 1})),
      discover: async () => ({machines: [host1]}),
      runLocal: (list) => {
        localRan.push(...list);
        return 0;
      },
      runRemote: ({files: batchFiles}) => {
        reported.push(...batchFiles.slice(0, 3));
        return {
          done: Promise.resolve({
            status: 75,
            log: batchFiles.slice(0, 3).map((f) => `ok ${f} (1 assertions, 5ms)`).join('\n') +
              '\nthermal: thermal-headroom-exhausted - CPU package 86C >= 85C abort',
          }),
        };
      },
    });
    assert.equal(status, 0);
    assert.deepEqual([...reported, ...localRan].sort(), files.slice(0, 40).sort());
  });

test('batch-aware scheduler beats legacy assignment on multi-batch makespan and indivisible-file prediction error',
  () => {
    const fleet = [
      CONTROLLER,
      labHost('tv-dator', 1.33, {cores: 12, memKiB: 16e6}),
      labHost('carinas-windows', 1.62, {cores: 12, memKiB: 8e6}),
      labHost('adam-laptop', 1.96, {cores: 8, memKiB: 16e6}),
    ];
    const costs = [
      {file: 'test/huge-240s.test.js', ms: 240_000, jobs: 4, lane: 'ordinary'},
      ...Array.from({length: 300}, (_, i) => ({
        file: `test/ordinary/t-${String(i).padStart(3, '0')}.test.js`,
        ms: 6_000 + (i % 7) * 2_000,
        jobs: 4,
        lane: 'ordinary',
      })),
    ];
    const costByFile = new Map(costs.map((c) => [c.file, c]));
    const coldSetupMs = 25_000;
    const warmSetupMs = 12_500;

    // Legacy post-hoc batch pricing baseline
    const legacyShards = fleet.map((machine) => ({
      machine, files: [], loadMs: machine.controller ? 0 : coldSetupMs,
    }));
    const sorted = [...costs].sort((a, b) => (b.ms / b.jobs) - (a.ms / a.jobs));
    for (const c of sorted) {
      let best = legacyShards[0];
      let bestFinish = Infinity;
      for (const s of legacyShards) {
        const f = s.loadMs + (c.ms / jobsOn(s.machine, c)) * s.machine.speed;
        if (f < bestFinish) {
          best = s;
          bestFinish = f;
        }
      }
      best.files.push(c.file);
      best.loadMs = bestFinish;
    }
    for (const s of legacyShards) {
      if (!s.machine.controller && s.files.length > 0) {
        s.loadMs += (Math.ceil(s.files.length / DEFAULT_MAX_FILES_PER_BATCH) - 1) * coldSetupMs;
      }
    }

    const {shards: proposedShards} = assignShardsBySchedule(costs, fleet, {
      fits: () => true, jobsOn, coldSetupMs, warmSetupMs,
    });
    const legacySim = simulateAssignedShards(
      legacyShards, costByFile, {jobsOn, coldSetupMs, warmSetupMs},
    );
    const proposedSim = simulateAssignedShards(
      proposedShards, costByFile, {jobsOn, coldSetupMs, warmSetupMs},
    );

    const legacyErr = Math.abs(legacySim.predictedMakespanMs - legacySim.simulatedMakespanMs);
    const proposedErr = Math.abs(proposedSim.predictedMakespanMs - proposedSim.simulatedMakespanMs);
    assert.ok(proposedErr < legacyErr,
      `proposed prediction error (${proposedErr}ms) must beat legacy (${legacyErr}ms)`);
    assert.ok(proposedSim.simulatedMakespanMs <= legacySim.simulatedMakespanMs,
      `proposed simulated makespan (${proposedSim.simulatedMakespanMs}ms) must not exceed legacy (${legacySim.simulatedMakespanMs}ms)`);
  });

test('unused busy hosts report 0ms and are excluded from predicted and simulated makespan', () => {
  const busyTier1 = labHost('busy-tier1', 1.2, {tier: 1, waitMs: 180_000});
  const costs = [{file: 'test/ten-sec.test.js', ms: 10_000, jobs: 1, lane: 'exclusive'}];
  assert.equal(estimateShardWallMs(busyTier1, [], {jobsOn, coldSetupMs: 25_000}), 0);

  const {shards, refused} = assignShardsBySchedule(costs, [CONTROLLER, busyTier1], {
    fits: () => true, jobsOn, coldSetupMs: 25_000,
  });
  assert.deepEqual(refused, []);
  const unusedShard = shards.find((s) => s.machine.name === 'busy-tier1');
  assert.equal(unusedShard.files.length, 0);
  assert.equal(unusedShard.loadMs, 0);

  const sim = simulateAssignedShards(
    shards, new Map(costs.map((c) => [c.file, c])), {jobsOn, coldSetupMs: 25_000},
  );
  assert.equal(sim.predictedMakespanMs, 10_000);
  assert.equal(sim.simulatedMakespanMs, 10_000);
  const unusedRow = sim.perHost.find((h) => h.name === 'busy-tier1');
  assert.deepEqual(unusedRow, {
    name: 'busy-tier1', fileCount: 0, batchCount: 0, predictedMs: 0, simulatedMs: 0,
  });
});

function cleanShardLog(sha, lane, jobs, entries) {
  const assertionTotal = entries.reduce((sum, entry) => sum + entry.assertions, 0);
  return [
    `placement-head=${sha}`,
    `# test-files planned=${entries.length}`,
    `classified lane ${lane}: ${entries.length} file(s), jobs=${jobs}`,
    ...entries.map(({file, assertions, ms}) => `ok ${file} (${assertions} assertions, ${ms}ms)`),
    `# test-files total=${entries.length} pass=${entries.length} fail=0 ` +
      `assertions=${assertionTotal}`,
  ].join('\n');
}

test('same-host timing improves placed scheduling without double-scaling and rejects invalid data',
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'step7a-same-host-timing-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const storePath = path.join(root, 'test-output', 'placement', 'same-host-timing.json');
    const fixedNow = 1_760_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;
    const bootA = '12345678-9abc-4def-b012-3456789abcde';
    const bootB = '23456789-9abc-4def-b012-3456789abcde';
    const bootReplaced = '34567890-9abc-4def-b012-3456789abcde';
    const hostA = labHost('host-a', 2.0, {
      capability: {nodeVersion: 'v22.22.3', bootId: bootA, thermal: 'measured'},
    });
    const hostB = labHost('host-b', 2.0, {
      capability: {nodeVersion: 'v22.22.3', bootId: bootB, thermal: 'measured'},
    });
    const files = [
      'test/ordinary/f1.test.js',
      'test/ordinary/f2.test.js',
      'test/ordinary/f3.test.js',
      'test/ordinary/f4.test.js',
      'test/ordinary/f5.test.js',
      'test/ordinary/f6.test.js',
    ];
    // 6 files * 120s / 2 jobs = 360s (>= 300s placement cutoff); 120s * 2.0 = 240s <= 300s fit cap.
    const costs = files.map((file) => ({file, ms: 120_000, jobs: 2, lane: 'ordinary'}));
    const costByFile = new Map(costs.map((cost) => [cost.file, cost]));
    const digests = new Map(files.map((file, idx) => [file, String(idx + 1).repeat(40)]));
    const trueMs = {
      'host-a': {
        [files[0]]: 40_000, [files[1]]: 40_000, [files[2]]: 40_000,
        [files[3]]: 180_000, [files[4]]: 180_000, [files[5]]: 180_000,
      },
      'host-b': {
        [files[0]]: 180_000, [files[1]]: 180_000, [files[2]]: 180_000,
        [files[3]]: 40_000, [files[4]]: 40_000, [files[5]]: 40_000,
      },
    };
    const shardLogFor = (machineName, shardFiles) => cleanShardLog(
      SHA, 'ordinary', 2,
      shardFiles.map((file) => ({file, assertions: 4, ms: trueMs[machineName][file]})),
    );
    const makeRun = ({
      timingStorePath, contentDigests, nowMs, remoteHandler, machines = [hostA, hostB],
    }) => {
      const dispatched = new Map();
      const deadlines = new Map();
      return {
        dispatched,
        deadlines,
        run: () => runPlacedTestFiles(files, {
          root,
          timingStorePath,
          contentDigests,
          now: () => nowMs,
          env: {},
          write: () => {},
          commitAt: () => SHA,
          checkBase: () => null,
          planCosts: () => costs,
          controllerHeadroom: () => ({fit: false, reason: 'load exceeds the limit'}),
          discover: async () => ({machines}),
          runLocal: () => 0,
          runRemote: (shard, options) => {
            dispatched.set(shard.machine.name, [...shard.files].sort());
            deadlines.set(shard.machine.name, options.deadlineMs);
            return {done: Promise.resolve(remoteHandler(shard))};
          },
        }),
      };
    };

    // Cold run: matches baseline split identically and records clean settled observations.
    const cold = makeRun({
      timingStorePath: storePath,
      contentDigests: digests,
      nowMs: fixedNow,
      remoteHandler: (shard) => ({
        status: 0,
        confirmedClosed: true,
        log: shardLogFor(shard.machine.name, shard.files),
      }),
    });
    assert.equal(await cold.run(), 0);
    const baselineShards = placeTestFiles(costs, [{...CONTROLLER, tier: 2}, hostA, hostB]);
    for (const shard of baselineShards) {
      assert.deepEqual(cold.dispatched.get(shard.machine.name), [...shard.files].sort());
    }
    const afterCold = loadTimingStore(storePath, {now: fixedNow});
    assert.equal(Object.keys(afterCold.samples).length, files.length);

    // Seed remaining clean observations so both hosts have verified same-host history for all 6.
    for (const host of [hostA, hostB]) {
      const obs = extractCleanShardObservations({
        result: {
          shard: {machine: host, files},
          outcome: {status: 0, confirmedClosed: true, log: shardLogFor(host.name, files)},
        },
        sha: SHA,
        checkoutRoot: root,
        costsByFile: costByFile,
        contentDigests: digests,
        jobsOn,
        now: fixedNow,
      });
      recordTimingObservations(storePath, obs, {now: fixedNow});
    }

    // Warm run: routes each host's fast files to that host without double-scaling.
    const warm = makeRun({
      timingStorePath: storePath,
      contentDigests: digests,
      nowMs: fixedNow + 1000,
      remoteHandler: (shard) => ({
        status: 0,
        confirmedClosed: true,
        log: shardLogFor(shard.machine.name, shard.files),
      }),
    });
    assert.equal(await warm.run(), 0);
    assert.deepEqual(warm.dispatched.get('host-a'), [files[0], files[1], files[2]]);
    assert.deepEqual(warm.dispatched.get('host-b'), [files[3], files[4], files[5]]);

    // True makespan improves strictly (80s vs 180s) using unscaled same-host ms (no x2 scaling).
    const trueWall = (map) => Math.max(...[hostA, hostB].map((host) => {
      const assigned = map.get(host.name) ?? [];
      const sorted = assigned.map((file) => trueMs[host.name][file]).sort((a, b) => b - a);
      const slots = [0, 0];
      for (const ms of sorted) slots[slots[0] <= slots[1] ? 0 : 1] += ms;
      return Math.max(...slots);
    }));
    assert.equal(trueWall(warm.dispatched), 80_000);
    assert.equal(trueWall(cold.dispatched), 180_000);

    const session = preparePlacementTiming({
      root, timingStorePath: storePath, files, sha: SHA, jobsOn, contentDigests: digests,
      now: fixedNow + 1000,
    });
    assert.equal(
      estimateShardWallMs(hostA, [costs[0], costs[1]], {
        jobsOn, coldSetupMs: 0, costOn: session.costOn,
      }),
      40_000,
      'same-host estimate must bypass host speed factor (40s, not 80s)',
    );
    // Deadline sizing remains strictly baseline-derived (unchanged by advisory timing).
    assert.equal(warm.deadlines.get('host-a'), cold.deadlines.get('host-a'));
    assert.equal(warm.deadlines.get('host-b'), cold.deadlines.get('host-b'));

    // Negative control 1: changed content digest falls back identically to cold baseline.
    const editedStore = path.join(root, 'test-output', 'placement', 'edited-timing.json');
    fs.copyFileSync(storePath, editedStore);
    const editedHex = ['a', 'b', 'c', 'd', 'e', 'f'];
    const editedDigests = new Map(files.map((file, idx) => [file, editedHex[idx].repeat(40)]));
    const edited = makeRun({
      timingStorePath: editedStore,
      contentDigests: editedDigests,
      nowMs: fixedNow + 2000,
      remoteHandler: (shard) => ({
        status: 0,
        confirmedClosed: true,
        log: shardLogFor(shard.machine.name, shard.files),
      }),
    });
    assert.equal(await edited.run(), 0);
    assert.deepEqual(edited.dispatched, cold.dispatched);

    // Negative control 2: stale timestamp past TTL falls back identically to cold baseline.
    const staleStore = path.join(root, 'test-output', 'placement', 'stale-timing.json');
    fs.copyFileSync(storePath, staleStore);
    const stale = makeRun({
      timingStorePath: staleStore,
      contentDigests: digests,
      nowMs: fixedNow + 15 * dayMs,
      remoteHandler: (shard) => ({
        status: 0,
        confirmedClosed: true,
        log: shardLogFor(shard.machine.name, shard.files),
      }),
    });
    assert.equal(await stale.run(), 0);
    assert.deepEqual(stale.dispatched, cold.dispatched);

    // Negative control 3: replaced physical hosts (different bootId) fall back to baseline.
    const replacedStore = path.join(root, 'test-output', 'placement', 'replaced-timing.json');
    fs.copyFileSync(storePath, replacedStore);
    const replaced = makeRun({
      timingStorePath: replacedStore,
      contentDigests: digests,
      nowMs: fixedNow + 2000,
      machines: [
        labHost('host-a', 2.0, {
          capability: {nodeVersion: 'v22.22.3', bootId: bootReplaced, thermal: 'measured'},
        }),
        labHost('host-b', 2.0, {
          capability: {nodeVersion: 'v22.22.3', bootId: bootReplaced, thermal: 'measured'},
        }),
      ],
      remoteHandler: (shard) => ({
        status: 0,
        confirmedClosed: true,
        log: shardLogFor(shard.machine.name, shard.files),
      }),
    });
    assert.equal(await replaced.run(), 0);
    assert.deepEqual(replaced.dispatched, cold.dispatched);

    // Negative control 4: retried, wrong-jobs, or missing-summary shards NEVER write store.
    const rejectedStore = path.join(root, 'test-output', 'placement', 'rejected-timing.json');
    const retriedRun = makeRun({
      timingStorePath: rejectedStore,
      contentDigests: digests,
      nowMs: fixedNow,
      remoteHandler: (shard) => ({
        status: 0,
        confirmedClosed: true,
        log: shard.files.flatMap((file) => [
          `not ok ${file} (1 assertions, 1000ms)`,
          `ok ${file} (2 assertions, 2000ms)`,
          `# retried-once pass ${file}`,
        ]).join('\n'),
      }),
    });
    assert.equal(await retriedRun.run(), 0);
    assert.equal(fs.existsSync(rejectedStore), false, 'retried shards must not create store');

    const wrongJobsRun = makeRun({
      timingStorePath: rejectedStore,
      contentDigests: digests,
      nowMs: fixedNow,
      remoteHandler: (shard) => ({
        status: 0,
        confirmedClosed: true,
        log: shardLogFor(shard.machine.name, shard.files).replace('jobs=2', 'jobs=4'),
      }),
    });
    assert.equal(await wrongJobsRun.run(), 0);
    assert.equal(fs.existsSync(rejectedStore), false, 'wrong worker jobs must not create store');
  });

test('same-host timing preserves no-gain local avoidance and writes nothing on local exit',
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'step7a-same-host-nogain-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const storePath = path.join(root, 'test-output', 'placement', 'same-host-timing.json');
    const fixedNow = 1_760_000_000_000;
    const peer = labHost('peer', 1.0, {
      capability: {
        nodeVersion: 'v22.22.3',
        bootId: '12345678-9abc-4def-b012-3456789abcde',
        thermal: 'measured',
      },
    });
    const localFile = 'test/scripts/proof-authority.test.js';
    const fileA = 'test/ordinary/a.test.js';
    const fileB = 'test/ordinary/b.test.js';
    const files = [localFile, fileA, fileB];
    const costs = [
      {file: localFile, ms: 360_000, jobs: 2, lane: 'ordinary'},
      {file: fileA, ms: 200_000, jobs: 2, lane: 'ordinary'},
      {file: fileB, ms: 200_000, jobs: 2, lane: 'ordinary'},
    ];
    const digests = new Map(files.map((file, idx) => [file, String(idx + 1).repeat(40)]));

    // Cold baseline: controller alone takes 380s; peer takes 230s for [fileA, fileB], so cold
    // placement engages and records the observed 400s same-host durations after safe completion.
    const coldRemote = [];
    assert.equal(await runPlacedTestFiles(files, {
      root,
      timingStorePath: storePath,
      contentDigests: digests,
      now: () => fixedNow,
      env: {},
      write: () => {},
      commitAt: () => SHA,
      checkBase: () => null,
      planCosts: () => costs,
      discover: async () => ({machines: [peer]}),
      runLocal: () => 0,
      runRemote: (shard) => {
        coldRemote.push(...shard.files);
        return {
          done: Promise.resolve({
            status: 0,
            confirmedClosed: true,
            log: cleanShardLog(
              SHA, 'ordinary', 2,
              shard.files.map((file) => ({file, assertions: 2, ms: 400_000})),
            ),
          }),
        };
      },
    }), 0);
    assert.deepEqual(coldRemote.sort(), [fileA, fileB]);
    const collected = loadTimingStore(storePath, {now: fixedNow});
    assert.equal(collected.samples[fileA]?.peer?.ms, 400_000);
    assert.equal(collected.samples[fileB]?.peer?.ms, 400_000);
    const beforeBytes = fs.readFileSync(storePath, 'utf8');

    // Warm run: peer would take 430s (> 380s local), so placement avoids pointless offload.
    const warmRemote = [];
    const warmLines = [];
    assert.equal(await runPlacedTestFiles(files, {
      root,
      timingStorePath: storePath,
      contentDigests: digests,
      now: () => fixedNow + 1000,
      env: {},
      write: (line) => warmLines.push(line),
      commitAt: () => SHA,
      checkBase: () => null,
      planCosts: () => costs,
      discover: async () => ({machines: [peer]}),
      runLocal: () => 0,
      runRemote: (shard) => {
        warmRemote.push(...shard.files);
        return {done: Promise.resolve({status: 0, log: ''})};
      },
    }), 0);
    assert.deepEqual(warmRemote, [], 'slow verified same-host timing avoids pointless remote job');
    assert.match(warmLines[0], /^placement: local - no lab machine would shorten this run$/u);
    assert.equal(
      fs.readFileSync(storePath, 'utf8'), beforeBytes, 'local exit never rewrites store',
    );
  });
