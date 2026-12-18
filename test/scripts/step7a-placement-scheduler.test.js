import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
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
