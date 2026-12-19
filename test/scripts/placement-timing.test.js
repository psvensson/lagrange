import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {LANE_JOBS_CAP_ENV} from '../../scripts/checks/test-resource-classification-constants.js';
import {assignShardsBySchedule} from '../../scripts/lab/placement-scheduler.js';
import {
  createSameHostCostEstimator,
  extractCleanShardObservations,
  loadTimingStore,
  logVerdicts,
  preparePlacementTiming,
  readCommitContentDigests,
  recordTimingObservations,
} from '../../scripts/lab/placement-timing.js';
import {placeTestFiles, planLabSplit} from '../../scripts/lab/probe.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const FIXED_NOW = 1_760_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const DIGEST_A = '1'.repeat(40);
const DIGEST_B = '2'.repeat(40);
const DIGEST_A_EDITED = '3'.repeat(40);
const BOOT_A = '12345678-9abc-4def-b012-3456789abcde';
const BOOT_B = '23456789-9abc-4def-b012-3456789abcde';
const BOOT_C = '34567890-9abc-4def-b012-3456789abcde';

function makeHost(name, overrides = {}) {
  const {capability, ...rest} = overrides;
  return {
    name,
    controller: false,
    speed: 2.5,
    cores: 8,
    memKiB: 16 * 1024 * 1024,
    avoid: [],
    ...rest,
    capability: {
      nodeVersion: 'v22.22.3',
      bootId: BOOT_A,
      thermal: 'measured',
      ...(capability ?? {}),
    },
  };
}

function jobsOn(machine, cost) {
  if (machine.controller) return cost.jobs;
  return Math.min(cost.jobs, machine.capability?.thermal === 'unmeasurable' ? 1 : 2);
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function gitRun(cwd, args) {
  const result = spawnGit(args, {cwd, encoding: 'utf8', env: gitProcessEnvironment()});
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function buildProductionShardLog({sha = SHA_A, lanes}) {
  const totalPlanned = lanes.reduce((sum, lane) => sum + lane.verdicts.length, 0);
  const lines = [`placement-head=${sha}`, `# test-files planned=${totalPlanned}`];
  for (const lane of lanes) {
    lines.push(
      `classified lane ${lane.lane}: ${lane.verdicts.length} file(s), jobs=${lane.jobs}`,
    );
    let assertionTotal = 0;
    for (const item of lane.verdicts) {
      assertionTotal += item.assertions;
      lines.push(`ok ${item.file} (${item.assertions} assertions, ${item.ms}ms)`);
    }
    lines.push(
      `# test-files total=${lane.verdicts.length} pass=${lane.verdicts.length} ` +
      `fail=0 assertions=${assertionTotal}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

test('same-host timing binds host, bootId, digest, runtime, lane, jobs, pacing, and TTL strictly',
  (t) => {
    const root = makeTempDir(t, 'placement-timing-bind-');
    const otherRoot = makeTempDir(t, 'placement-timing-other-');
    const storePath = path.join(root, 'test-output', 'placement', 'same-host-timing.json');
    const hostA = makeHost('host-a', {speed: 2.5, capability: {bootId: BOOT_A}});
    const hostB = makeHost('host-b', {speed: 2.5, capability: {bootId: BOOT_A}});
    const costA = {file: 'test/unit/alpha.test.js', ms: 40_000, jobs: 4, lane: 'ordinary'};
    const digests = new Map([[costA.file, DIGEST_A]]);
    const costsByFile = new Map([[costA.file, costA]]);

    const goodLog = buildProductionShardLog({
      sha: SHA_A,
      lanes: [{
        lane: 'ordinary',
        jobs: 2,
        verdicts: [{file: costA.file, assertions: 5, ms: 12_345}],
      }],
    });
    const observations = extractCleanShardObservations({
      result: {
        shard: {machine: hostA, files: [costA.file]},
        outcome: {status: 0, confirmedClosed: true, log: goodLog},
      },
      sha: SHA_A,
      checkoutRoot: root,
      costsByFile,
      contentDigests: digests,
      jobsOn,
      now: FIXED_NOW,
    });
    assert.equal(observations.length, 1);
    assert.equal(observations[0].bootId, BOOT_A);
    assert.equal(recordTimingObservations(storePath, observations, {now: FIXED_NOW}), 1);

    const store = loadTimingStore(storePath, {now: FIXED_NOW});
    const estimator = createSameHostCostEstimator({
      store,
      checkoutRoot: root,
      contentDigests: digests,
      jobsOn,
      now: FIXED_NOW,
    });

    // Verified same-host hit returns unscaled ms directly, ignoring changed host speed.
    assert.equal(estimator(hostA, costA), 12_345);
    assert.equal(estimator({...hostA, speed: 3.7}, costA), 12_345);

    // Negative control: replaced physical host (different bootId) or missing bootId is rejected.
    assert.equal(estimator(makeHost('host-a', {capability: {bootId: BOOT_B}}), costA), null);
    assert.equal(estimator(makeHost('host-a', {capability: {bootId: ''}}), costA), null);
    assert.equal(estimator(makeHost('host-a', {capability: {bootId: null}}), costA), null);

    // Negative control: different alias (even with same bootId) never reuses host-a's timing.
    assert.equal(estimator(hostB, costA), null);

    // Negative control: controller never reads remote timing entries.
    assert.equal(estimator({...hostA, controller: true}, costA), null);

    // Negative control: changed or missing content digest is rejected.
    const editedEst = createSameHostCostEstimator({
      store,
      checkoutRoot: root,
      contentDigests: new Map([[costA.file, DIGEST_A_EDITED]]),
      jobsOn,
      now: FIXED_NOW,
    });
    assert.equal(editedEst(hostA, costA), null);
    const missingDigestEst = createSameHostCostEstimator({
      store, checkoutRoot: root, contentDigests: new Map(), jobsOn, now: FIXED_NOW,
    });
    assert.equal(missingDigestEst(hostA, costA), null);

    // Negative control: different checkout root is rejected.
    const otherCheckoutEst = createSameHostCostEstimator({
      store, checkoutRoot: otherRoot, contentDigests: digests, jobsOn, now: FIXED_NOW,
    });
    assert.equal(otherCheckoutEst(hostA, costA), null);

    // Negative control: changed or missing runtime (nodeVersion) is rejected.
    assert.equal(estimator(makeHost('host-a', {
      capability: {nodeVersion: 'v22.23.0', bootId: BOOT_A, thermal: 'measured'},
    }), costA), null);
    assert.equal(estimator(makeHost('host-a', {
      capability: {nodeVersion: null, bootId: BOOT_A, thermal: 'measured'},
    }), costA), null);

    // Negative control: changed or missing lane is rejected.
    assert.equal(estimator(hostA, {...costA, lane: 'bootstrap'}), null);
    assert.equal(estimator(hostA, {...costA, lane: ''}), null);

    // Negative control: changed effective jobs is rejected.
    assert.equal(estimator(hostA, {...costA, jobs: 1}), null);

    // Negative control: changed pacing (thermal source, mem cap, or quota policy) is rejected.
    assert.equal(estimator(makeHost('host-a', {
      capability: {nodeVersion: 'v22.22.3', bootId: BOOT_A, thermal: 'unmeasurable'},
    }), costA), null);
    assert.equal(estimator(makeHost('host-a', {memKiB: 6 * 1024 * 1024}), costA), null);
    assert.equal(estimator(makeHost('host-a', {policy: {cpuQuotaPercent: 50}}), costA), null);
    assert.equal(estimator(makeHost('host-a', {
      capability: {nodeVersion: 'v22.22.3', bootId: BOOT_A, thermal: 'unknown'},
    }), costA), null);

    // Negative control: controller-capped LAGRANGE_LANE_JOBS_CAP disables advisory reuse/writes.
    const cappedSession = preparePlacementTiming({
      root,
      timingStorePath: storePath,
      env: {[LANE_JOBS_CAP_ENV]: '1'},
      files: [costA.file],
      sha: SHA_A,
      jobsOn,
      contentDigests: digests,
      now: FIXED_NOW,
    });
    assert.equal(cappedSession.storePath, null);
    assert.equal(cappedSession.costOn, null);

    // Negative control: stale sample past TTL and future-skewed sample are rejected.
    const staleEst = createSameHostCostEstimator({
      store, checkoutRoot: root, contentDigests: digests, jobsOn, now: FIXED_NOW + 15 * DAY_MS,
    });
    assert.equal(staleEst(hostA, costA), null);
    const futureStore = {
      schema: store.schema,
      samples: {
        [costA.file]: {
          'host-a': {
            ...store.samples[costA.file]['host-a'],
            observedAt: FIXED_NOW + 10 * MINUTE_MS,
          },
        },
      },
    };
    const futureEst = createSameHostCostEstimator({
      store: futureStore, checkoutRoot: root, contentDigests: digests, jobsOn, now: FIXED_NOW,
    });
    assert.equal(futureEst(hostA, costA), null);

    // Negative control: wrong provenance, wrong schema, or malformed JSON degrade cleanly.
    const wrongProvPath = path.join(root, 'wrong-prov.json');
    fs.writeFileSync(wrongProvPath, JSON.stringify({
      schema: store.schema,
      samples: {
        [costA.file]: {
          'host-a': {...store.samples[costA.file]['host-a'], provenance: 'csv-import'},
        },
      },
    }));
    assert.deepEqual(loadTimingStore(wrongProvPath, {now: FIXED_NOW}).samples, {});

    const wrongSchemaPath = path.join(root, 'wrong-schema.json');
    fs.writeFileSync(wrongSchemaPath, JSON.stringify({version: 1, samples: store.samples}));
    assert.deepEqual(loadTimingStore(wrongSchemaPath, {now: FIXED_NOW}).samples, {});

    const malformedPath = path.join(root, 'malformed.json');
    fs.writeFileSync(malformedPath, '{not-valid-json');
    assert.deepEqual(loadTimingStore(malformedPath, {now: FIXED_NOW}).samples, {});
  });

test('clean shard extraction enforces real production log coherence and rejects bad records',
  (t) => {
    const root = makeTempDir(t, 'placement-timing-gate-');
    const hostA = makeHost('host-a');
    const fileA = 'test/unit/a.test.js';
    const fileB = 'test/unit/b.test.js';
    const fileC = 'test/integration/c.test.js';
    const costsByFile = new Map([
      [fileA, {file: fileA, ms: 20_000, jobs: 2, lane: 'ordinary'}],
      [fileB, {file: fileB, ms: 20_000, jobs: 2, lane: 'ordinary'}],
      [fileC, {file: fileC, ms: 30_000, jobs: 1, lane: 'exclusive'}],
    ]);
    const contentDigests = new Map([
      [fileA, DIGEST_A], [fileB, DIGEST_B], [fileC, DIGEST_A_EDITED],
    ]);
    const extract = (result) => extractCleanShardObservations({
      result, sha: SHA_A, checkoutRoot: root, costsByFile, contentDigests, jobsOn, now: FIXED_NOW,
    });
    const cleanLog = buildProductionShardLog({
      sha: SHA_A,
      lanes: [{
        lane: 'ordinary',
        jobs: 2,
        verdicts: [
          {file: fileA, assertions: 4, ms: 2100},
          {file: fileB, assertions: 2, ms: 3400},
        ],
      }],
    });
    const cleanOutcome = {status: 0, confirmedClosed: true, log: cleanLog};

    // Baseline single-lane clean settled shard passes.
    const clean = extract({shard: {machine: hostA, files: [fileA, fileB]}, outcome: cleanOutcome});
    assert.equal(clean.length, 2);
    assert.equal(clean[0].ms, 2100);
    assert.equal(clean[1].ms, 3400);

    // Coherent sequential multi-lane settled shard passes.
    const multiLog = buildProductionShardLog({
      sha: SHA_A,
      lanes: [
        {lane: 'ordinary', jobs: 2, verdicts: [{file: fileA, assertions: 4, ms: 2100}]},
        {lane: 'exclusive', jobs: 1, verdicts: [{file: fileC, assertions: 3, ms: 5500}]},
      ],
    });
    const multi = extract({
      shard: {machine: hostA, files: [fileA, fileC]},
      outcome: {status: 0, confirmedClosed: true, log: multiLog},
    });
    assert.equal(multi.length, 2);
    assert.equal(multi[1].lane, 'exclusive');
    assert.equal(multi[1].jobs, 1);

    // Disqualifying cases: every one MUST yield zero observations.
    const singleFileLog = buildProductionShardLog({
      sha: SHA_A,
      lanes: [{lane: 'ordinary', jobs: 2, verdicts: [{file: fileA, assertions: 5, ms: 12_345}]}],
    }).trimEnd();
    const rejectedCases = [
      ['missing placement-head', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: singleFileLog.split('\n').slice(1).join('\n'),
        },
      }],
      ['wrong observed worker jobs', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: singleFileLog.replace('jobs=2', 'jobs=4'),
        },
      }],
      ['failed totals in summary', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: singleFileLog.replace('pass=1 fail=0', 'pass=0 fail=1'),
        },
      }],
      ['missing terminal summary', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: singleFileLog.split('\n').slice(0, -1).join('\n'),
        },
      }],
      ['mismatched assertion total in summary', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: singleFileLog.replace('assertions=5', 'assertions=4'),
        },
      }],
      ['missing planned header', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: singleFileLog.replace('# test-files planned=1\n', ''),
        },
      }],
      ['mismatched planned count', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: singleFileLog.replace('planned=1', 'planned=2'),
        },
      }],
      ['wrong lane header for file', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: singleFileLog.replace('classified lane ordinary:', 'classified lane bootstrap:'),
        },
      }],
      ['malformed classified lane header', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: `${singleFileLog}\nclassified lane ordinary: broken`,
        },
      }],
      ['malformed placement-head line', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: `${singleFileLog}\nplacement-head=not-a-sha`,
        },
      }],
      ['non-zero status', {
        shard: {machine: hostA, files: [fileA, fileB]},
        outcome: {...cleanOutcome, status: 1},
      }],
      ['interrupted reason', {
        shard: {machine: hostA, files: [fileA, fileB]},
        outcome: {...cleanOutcome, reason: 'interrupted'},
      }],
      ['unclosed worker', {
        shard: {machine: hostA, files: [fileA, fileB]},
        outcome: {...cleanOutcome, confirmedClosed: false},
      }],
      ['null status', {
        shard: {machine: hostA, files: [fileA, fileB]},
        outcome: {...cleanOutcome, status: null},
      }],
      ['pre-dispatch refusal', {
        shard: {machine: hostA, files: [fileA, fileB]},
        outcome: {...cleanOutcome, preDispatchRefusal: true},
      }],
      ['setup failure flag', {
        shard: {machine: hostA, files: [fileA, fileB]},
        outcome: cleanOutcome,
        setup: true,
      }],
      ['reassigned partial shard', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {status: 0, confirmedClosed: true, log: singleFileLog},
        assigned: [fileA, fileB],
      }],
      ['red-then-retry pass', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: [
            `placement-head=${SHA_A}`,
            '# test-files planned=1',
            'classified lane ordinary: 1 file(s), jobs=2',
            `not ok ${fileA} (1 assertions, 1500ms)`,
            `ok ${fileA} (4 assertions, 2100ms)`,
            `# retried-once pass ${fileA}`,
            '# test-files total=1 pass=1 fail=0 assertions=4',
          ].join('\n'),
        },
      }],
      ['finding passed-on-retry banner', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: `${singleFileLog}\n# finding passed-on-retry ${fileA}: ok`,
        },
      }],
      ['duplicate verdict for same file', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: [
            `placement-head=${SHA_A}`,
            '# test-files planned=1',
            'classified lane ordinary: 1 file(s), jobs=2',
            `ok ${fileA} (4 assertions, 2100ms)`,
            `ok ${fileA} (4 assertions, 2200ms)`,
            '# test-files total=1 pass=1 fail=0 assertions=8',
          ].join('\n'),
        },
      }],
      ['zero assertions', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: singleFileLog
            .replace('(5 assertions', '(0 assertions')
            .replace('assertions=5', 'assertions=0'),
        },
      }],
      ['zero duration', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: singleFileLog.replace('12345ms)', '0ms)'),
        },
      }],
      ['thermal refusal line', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: `${singleFileLog}\n` +
            'thermal: thermal-headroom-exhausted - CPU package 86C >= 85C',
        },
      }],
      ['batch signal line', {
        shard: {machine: hostA, files: [fileA]},
        outcome: {
          status: 0,
          confirmedClosed: true,
          log: `${singleFileLog}\n# signal-SIGTERM: 1 file(s) not run: ${fileB}`,
        },
      }],
      ['incomplete coverage (missing fileB)', {
        shard: {machine: hostA, files: [fileA, fileB]},
        outcome: {status: 0, confirmedClosed: true, log: singleFileLog},
      }],
      ['extra unexpected verdict file', {
        shard: {machine: hostA, files: [fileA]},
        outcome: cleanOutcome,
      }],
      ['mismatched placement-head commit', {
        shard: {machine: hostA, files: [fileA, fileB]},
        outcome: {...cleanOutcome, log: cleanOutcome.log.replace(SHA_A, SHA_B)},
      }],
      ['missing bootId on host never recorded', {
        shard: {machine: makeHost('host-a', {capability: {bootId: null}}), files: [fileA]},
        outcome: {status: 0, confirmedClosed: true, log: singleFileLog},
      }],
      ['controller shard never recorded', {
        shard: {machine: {...hostA, controller: true}, files: [fileA, fileB]},
        outcome: cleanOutcome,
      }],
    ];
    for (const [label, candidate] of rejectedCases) {
      assert.deepEqual(extract(candidate), [], `${label} must be rejected`);
    }

    // Shared logVerdicts parser retains exact retry-recovery semantics for probe.js.
    const parsed = logVerdicts([fileA, fileB], [
      `not ok ${fileA} (1 assertions, 1500ms)`,
      `# retried-once pass ${fileA}`,
      `ok ${fileB} (3 assertions, 900ms)`,
    ].join('\n'));
    assert.equal(parsed.green.has(fileA), true);
    assert.equal(parsed.red.has(fileA), false);
    assert.equal(parsed.green.has(fileB), true);
    assert.deepEqual(parsed.unreported, []);
  });

test('advisory store enforces byte/entry bounds, oldest-first eviction, and zero dry-run writes',
  (t) => {
    const root = makeTempDir(t, 'placement-timing-bounds-');
    const storeDir = path.join(root, 'test-output', 'placement');
    const storePath = path.join(storeDir, 'same-host-timing.json');
    const hostA = makeHost('host-a', {capability: {bootId: BOOT_A}});
    const hostB = makeHost('host-b', {capability: {bootId: BOOT_B}});
    const hostC = makeHost('host-c', {capability: {bootId: BOOT_C}});

    // Pure dispatch planning must create ZERO files on disk and skip costOn when store is empty.
    const session = preparePlacementTiming({
      root,
      timingStorePath: storePath,
      files: ['test/unit/f0.test.js'],
      sha: SHA_A,
      jobsOn,
      contentDigests: new Map([['test/unit/f0.test.js', DIGEST_A]]),
      now: FIXED_NOW,
    });
    assert.equal(session.costOn, null, 'empty store skips estimator creation');
    const costs = [{file: 'test/unit/f0.test.js', ms: 30_000, jobs: 2, lane: 'ordinary'}];
    placeTestFiles(costs, [hostA, hostB], {costOn: session.costOn});
    planLabSplit(
      [{resourceClass: 'ordinary', jobs: 2, files: ['test/unit/f0.test.js']}],
      [hostA, hostB],
      {costs, costOn: session.costOn},
    );
    assert.equal(session.flush(), 0);
    assert.equal(fs.existsSync(storePath), false, 'read-only planning must not write store');

    // Disabled session (null storePath) performs zero I/O and returns null costOn.
    const disabled = preparePlacementTiming({root, timingStorePath: null, files: [], jobsOn});
    assert.equal(disabled.storePath, null);
    assert.equal(disabled.costOn, null);
    assert.equal(disabled.flush(), 0);

    // Bounded maxFiles and maxHostsPerFile eviction keeps newest observations only.
    const observations = [
      {file: 'test/unit/f0.test.js', host: 'host-a', observedAt: FIXED_NOW - 3000, ms: 1000},
      {file: 'test/unit/f0.test.js', host: 'host-b', observedAt: FIXED_NOW - 2000, ms: 2000},
      {file: 'test/unit/f0.test.js', host: 'host-c', observedAt: FIXED_NOW - 1000, ms: 3000},
      {file: 'test/unit/f1.test.js', host: 'host-a', observedAt: FIXED_NOW - 500, ms: 4000},
      {file: 'test/unit/f2.test.js', host: 'host-a', observedAt: FIXED_NOW, ms: 5000},
    ].map((entry) => ({
      ...entry,
      provenance: 'settled-clean-shard',
      checkoutRoot: path.resolve(root),
      contentDigest: DIGEST_A,
      bootId: BOOT_A,
      runtime: 'v22.22.3',
      lane: 'ordinary',
      jobs: 2,
      pacing: 'thermal=measured|mode=standard|cap=2|quota=default|aff=any',
    }));
    const written = recordTimingObservations(storePath, observations, {
      now: FIXED_NOW,
      maxFiles: 2,
      maxHostsPerFile: 2,
    });
    assert.equal(written, 5);
    const loaded = loadTimingStore(storePath, {now: FIXED_NOW});
    assert.deepEqual(Object.keys(loaded.samples).sort(), [
      'test/unit/f1.test.js',
      'test/unit/f2.test.js',
    ]);
    assert.equal(
      fs.readdirSync(storeDir).some((name) => name.includes('.tmp-')),
      false,
      'atomic write leaves no temporary files behind',
    );

    // Per-file host cap keeps newest 2 hosts when file is retained.
    const hostCapPath = path.join(storeDir, 'host-cap.json');
    recordTimingObservations(hostCapPath, observations.slice(0, 3), {
      now: FIXED_NOW,
      maxFiles: 10,
      maxHostsPerFile: 2,
    });
    const hostCapped = loadTimingStore(hostCapPath, {now: FIXED_NOW});
    assert.deepEqual(
      Object.keys(hostCapped.samples['test/unit/f0.test.js']).sort(),
      [hostB.name, hostC.name],
    );

    // Byte-size ceiling evicts oldest entries first and stays readable within maxBytes.
    const byteCapPath = path.join(storeDir, 'byte-cap.json');
    const byteBudget = 900;
    recordTimingObservations(byteCapPath, observations, {
      now: FIXED_NOW,
      maxFiles: 100,
      maxHostsPerFile: 16,
      maxBytes: byteBudget,
    });
    const size = fs.statSync(byteCapPath).size;
    assert.ok(size <= byteBudget, `written store (${size}B) must stay <= ${byteBudget}B`);
    const reloaded = loadTimingStore(byteCapPath, {now: FIXED_NOW, maxBytes: byteBudget});
    assert.ok(
      Object.hasOwn(reloaded.samples, 'test/unit/f2.test.js'),
      'newest observation survives byte-budget eviction',
    );
    assert.equal(
      Object.hasOwn(reloaded.samples, 'test/unit/f0.test.js'),
      false,
      'oldest observations are evicted first under byte budget',
    );

    // Scheduler precomputes sort weights once: fits and costOn are evaluated at most once per pair.
    const manyCosts = Array.from({length: 32}, (_, idx) => ({
      file: `test/unit/m-${String(idx).padStart(2, '0')}.test.js`,
      ms: 10_000 + idx * 500,
      jobs: 2,
      lane: 'ordinary',
    }));
    let costOnCalls = 0;
    let fitsCalls = 0;
    assignShardsBySchedule(manyCosts, [hostA, hostB], {
      fits: () => {
        fitsCalls += 1;
        return true;
      },
      jobsOn,
      costOn: () => {
        costOnCalls += 1;
        return 12_000;
      },
    });
    assert.equal(costOnCalls, manyCosts.length * 2, 'costOn called once per (machine, file)');
    assert.equal(fitsCalls, manyCosts.length * 2, 'fits called once per (machine, file)');
  });

test('git commit content digests invalidate edited files while preserving unchanged files',
  (t) => {
    const repo = makeTempDir(t, 'placement-timing-git-');
    gitRun(repo, ['init']);
    gitRun(repo, ['config', 'user.email', 'test@example.com']);
    gitRun(repo, ['config', 'user.name', 'Test User']);
    const fileA = 'test/unit/a.test.js';
    const fileB = 'test/unit/b.test.js';
    fs.mkdirSync(path.join(repo, 'test', 'unit'), {recursive: true});
    fs.writeFileSync(path.join(repo, fileA), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, fileB), 'export const b = 1;\n');
    gitRun(repo, ['add', fileA, fileB]);
    gitRun(repo, ['commit', '-m', 'initial']);
    const sha1 = gitRun(repo, ['rev-parse', 'HEAD']);

    const hostA = makeHost('host-a');
    const costs = [
      {file: fileA, ms: 50_000, jobs: 2, lane: 'ordinary'},
      {file: fileB, ms: 50_000, jobs: 2, lane: 'ordinary'},
    ];
    const costByFile = new Map(costs.map((cost) => [cost.file, cost]));
    const session1 = preparePlacementTiming({
      root: repo, files: [fileA, fileB], sha: sha1, jobsOn, now: FIXED_NOW,
    });
    assert.equal(session1.collectSettled({
      shard: {machine: hostA, files: [fileA, fileB]},
      outcome: {
        status: 0,
        confirmedClosed: true,
        log: buildProductionShardLog({
          sha: sha1,
          lanes: [{
            lane: 'ordinary',
            jobs: 2,
            verdicts: [
              {file: fileA, assertions: 2, ms: 7000},
              {file: fileB, assertions: 2, ms: 9000},
            ],
          }],
        }),
      },
    }, costByFile), 2);
    assert.equal(session1.flush(), 2);

    // Edit fileA in commit 2; leave fileB unchanged.
    fs.writeFileSync(path.join(repo, fileA), 'export const a = 2;\n');
    gitRun(repo, ['add', fileA]);
    gitRun(repo, ['commit', '-m', 'edit a']);
    const sha2 = gitRun(repo, ['rev-parse', 'HEAD']);

    // Also dirty fileB in the working tree: git ls-tree at sha2 must still bind to commit blob.
    fs.writeFileSync(path.join(repo, fileB), 'export const b = 999;\n');
    const digests2 = readCommitContentDigests(repo, [fileA, fileB], sha2);
    assert.equal(digests2.size, 2);

    const session2 = preparePlacementTiming({
      root: repo, files: [fileA, fileB], sha: sha2, jobsOn, now: FIXED_NOW + 1000,
    });
    assert.equal(session2.costOn(hostA, costs[0]), null, 'edited fileA invalidates cached timing');
    assert.equal(
      session2.costOn(hostA, costs[1]), 9000, 'unchanged fileB retains same-host timing',
    );
  });
