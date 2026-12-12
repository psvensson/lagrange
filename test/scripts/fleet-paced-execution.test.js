import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import * as retention from '../../scripts/test-execution-retention.js';
import * as thermal from '../../scripts/checks/wait-for-thermal-headroom.js';
import {
  parseWslWindowsThermalJson,
  readWslWindowsThermal,
} from '../../scripts/checks/wsl-windows-thermal.js';
import {
  effectiveHostSpeed,
  estimateHostFileMs,
  hostPacingShellLines,
  mergeHostPolicyFlags,
  normalizeHostPolicy,
  readHostThermalPolicyFromEnv,
  recordHostTimingSamples,
} from '../../scripts/lab/fleet-host-policy.js';
import {
  computeFleetEfficiencyMetrics,
  formatFleetEfficiencyLine,
} from '../../scripts/lab/fleet-scheduler.js';
import {
  PLACEMENT_EXECUTION_REPORT_PREFIX,
  createLiveExecutionReportRelay,
} from '../../scripts/lab/placement-execution-report-relay.js';
import {
  classifiedWorkerLaunchLines,
  placementLaneCapScriptLines,
  remoteLaneJobsCap,
} from '../../scripts/lab/process.js';
import {
  cleanupRemoteSession,
  placementScript,
  runPlacedTestFiles,
} from '../../scripts/lab/probe.js';
import {
  buildExecutionReport,
  openExecutionSections,
  appendExecutionSection,
  readExecutionRuns,
  SECTION_KIND,
  writeExecutionReport,
} from '../../scripts/test-execution-report.js';

function initGitRepo(dir) {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const runGit = (args) => {
    const r = spawnSync('git', args, {cwd: dir, env, encoding: 'utf8'});
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  runGit(['init', '-q']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'test\n');
  runGit(['add', 'README.md']);
  runGit(['commit', '-q', '-m', 'init']);
  return {
    sha: runGit(['rev-parse', 'HEAD']),
    tree: runGit(['rev-parse', 'HEAD^{tree}']),
  };
}

test('consecutive interrupted continuation rounds preserve all previously passed files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-retention-'));
  try {
    const {sha, tree} = initGitRepo(tmp);
    const planned = ['test/a.test.js', 'test/b.test.js', 'test/c.test.js'];
    const dir = retention.retentionDirectory(tmp, sha, planned, {env: {}, prepared: true});
    fs.mkdirSync(dir, {recursive: true});
    // Round 1 interrupted before execution-report.json was written: only sections.ndjson has test/a passed.
    const sections1 = openExecutionSections(path.join(dir, 'sections.ndjson'));
    appendExecutionSection(sections1, {
      kind: SECTION_KIND.START,
      runId: 'run-1',
      checkout: {head: sha, tree, clean: true},
      planned,
    });
    appendExecutionSection(sections1, {
      kind: SECTION_KIND.FILE,
      runId: 'run-1',
      result: {
        file: 'test/a.test.js', ok: true, assertions: 1,
        attempts: [{attempt: 1, ok: true, assertions: 1, reasons: []}],
      },
    });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      sha, tree, label: 'local-corpus', planned, retainedAt: Date.now(),
      envelope: retention.describeEnvelope(tmp, {}, {prepared: true}),
      reportDigest: null,
    }));

    // Round 2 resumes (runs test/b and test/c), completes test/b, then crashes hard before settleRetention.
    let round2Files = null;
    try {
      retention.executeWithContinuation({
        checkoutRoot: tmp,
        reportRoot: tmp,
        reportFile: path.join(tmp, 'report.json'),
        sha,
        prepared: true,
        plan: {changedPaths: []},
        now: () => Date.now(),
        waitForLoad: () => ({skipped: true}),
        log: () => {},
        env: {},
        runCone: (outstanding) => {
          round2Files = outstanding;
          throw new Error('simulated hard thermal crash mid-round-2');
        },
      }, ({sectionsFile}, runUnit) => {
        const s = openExecutionSections(sectionsFile);
        appendExecutionSection(s, {
          kind: SECTION_KIND.START,
          runId: 'run-2',
          checkout: {head: sha, tree, clean: true},
          planned: ['test/b.test.js', 'test/c.test.js'],
        });
        appendExecutionSection(s, {
          kind: SECTION_KIND.FILE,
          runId: 'run-2',
          result: {
            file: 'test/b.test.js', ok: true, assertions: 1,
            attempts: [{attempt: 1, ok: true, assertions: 1, reasons: []}],
          },
        });
        return runUnit({});
      }, {label: 'local-corpus', planned, fullCorpus: true, outputs: tmp, run: () => 1});
    } catch (err) {
      assert.match(err.message, /simulated hard thermal crash/);
    }
    assert.deepEqual(round2Files, ['test/b.test.js', 'test/c.test.js']);

    // Round 3 resumes after Round 2's hard crash: MUST retain BOTH test/a AND test/b and ONLY run test/c!
    let round3Files = null;
    retention.executeWithContinuation({
      checkoutRoot: tmp,
      reportRoot: tmp,
      reportFile: path.join(tmp, 'report.json'),
      sha,
      prepared: true,
      plan: {changedPaths: []},
      now: () => Date.now(),
      waitForLoad: () => ({skipped: true}),
      log: () => {},
      env: {},
      runCone: (outstanding) => {
        round3Files = outstanding;
        return 0;
      },
    }, ({sectionsFile, continued}, runUnit) => {
      const s = openExecutionSections(sectionsFile);
      const status = runUnit({});
      appendExecutionSection(s, {
        kind: SECTION_KIND.START,
        runId: 'run-3',
        checkout: {head: sha, tree, clean: true},
        planned: round3Files,
      });
      for (const f of round3Files) {
        appendExecutionSection(s, {
          kind: SECTION_KIND.FILE,
          runId: 'run-3',
          result: {
            file: f, ok: true, assertions: 1,
            attempts: [{attempt: 1, ok: true, assertions: 1, reasons: []}],
          },
        });
      }
      const runs = readExecutionRuns(s);
      const base = {
        candidate: {sha, tree, clean: true, identity: null},
        producer: {kind: 'test', id: 'p'},
        commands: [{
          label: 'local-corpus', argv: [], exitStatus: status,
          obligation: 'test-execution', runs: runs.map((r) => r.runId),
        }],
        planned,
        runs,
      };
      const composed = continued ? retention.continuedReportInput(base, continued, sha) : base;
      writeExecutionReport(path.join(tmp, 'report.json'), buildExecutionReport(composed));
      return status;
    }, {label: 'local-corpus', planned, fullCorpus: true, outputs: tmp, run: () => 0});

    assert.deepEqual(round3Files, ['test/c.test.js'],
      'Round 3 must retain test/a from Round 1 AND test/b from Round 2 across consecutive crashes');
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('per-host maxLaneJobs ceiling caps remote lane concurrency alongside CPU/RAM discovery', () => {
  const lines = placementLaneCapScriptLines('LAGRANGE_LANE_JOBS_CAP', {maxLaneJobs: 1});
  const joined = lines.join('\n');
  assert.ok(joined.includes('host_cap=1'),
    'placementLaneCapScriptLines must emit and enforce per-host host_cap ceiling');
});

test('readThermalHeadroom reads WSL2 Windows thermal zone telemetry when Linux sysfs/sensors are absent', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-thermal-'));
  try {
    const reading = thermal.readThermalHeadroom({
      sysRoot: tmp,
      sensors: () => null,
      windowsThermal: () => ({
        celsius: 52.05,
        source: 'wsl-windows/ThermalZoneInformation/\\_TZ.TZ01',
      }),
    });
    assert.equal(reading.state, thermal.THERMAL_STATE.OK);
    assert.equal(reading.cpuCelsius, 52.05);
    assert.match(reading.cpuSource, /wsl-windows/);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('runPlacedTestFiles supports dynamic bounded batches, worker-local thermal cooldown, and re-admission', async () => {
  const files = Array.from({length: 6}, (_, i) => `test/f${i}.test.js`);
  const costs = files.map((file) => ({file, ms: 90_000, jobs: 1, lane: 'ordinary'}));
  const sha = 'c'.repeat(40);
  const invocationsByHost = new Map();
  let hotRefusedOnce = false;
  const tmpMetrics = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-thermal-metrics-'));
  const metricsFile = path.join(tmpMetrics, 'metrics.json');
  const lines = [];
  let status;
  try {
    status = await runPlacedTestFiles(files, {
      env: {
        LAGRANGE_DYNAMIC_FLEET_BATCH_MS: '180000',
        LAGRANGE_FLEET_METRICS_FILE: metricsFile,
      },
      write: (line) => lines.push(line),
      planCosts: () => costs,
      commitAt: () => sha,
      checkBase: () => 'd'.repeat(40),
      lastGreen: () => true,
      controllerCapability: {cores: 8, memKiB: 16 * 1024 * 1024, thermal: 'measured'},
      controllerHeadroom: () => ({fit: false, reason: 'delegating to remote workers'}),
      discover: async () => ({
        machines: [
          {name: 'hot-laptop', speed: 1, policy: {maxLaneJobs: 1, cooldownMs: 10}},
          {name: 'steady-box', speed: 1, policy: {maxLaneJobs: 1, cooldownMs: 10}},
        ],
        record: () => {},
      }),
      runLocal: () => 1,
      runRemote: (shard, options) => {
        const name = shard.machine.name;
        const count = (invocationsByHost.get(name) || 0) + 1;
        invocationsByHost.set(name, count);
        if (name === 'hot-laptop' && !hotRefusedOnce) {
          hotRefusedOnce = true;
          const first = shard.files[0];
          return {
            done: Promise.resolve({
              status: 75,
              log: `ok ${first} (1 assertions, 100ms)\nthermal: thermal-headroom-exhausted - CPU package 76C >= 75C\n`,
              errors: '',
            }),
            stop: () => {},
          };
        }
        const okLines = shard.files.map((f) => `ok ${f} (1 assertions, 100ms)`).join('\n');
        const checkoutLine = options?.reuseCheckout ? 'placement-checkout=reused\n' : '';
        return {
          done: new Promise((resolve) => setTimeout(() => resolve({
            status: 0,
            log: `${checkoutLine}placement-setup-ms=50\n${okLines}\n`,
            errors: '',
          }), 30)),
          stop: () => {},
        };
      },
    });
    assert.equal(status, 0);
    assert.ok((invocationsByHost.get('hot-laptop') || 0) >= 2,
      'hot-laptop must be re-admitted for another batch after cooldown instead of banished');
    const metrics = JSON.parse(fs.readFileSync(metricsFile, 'utf8'));
    const hot = metrics.hosts.find((h) => h.name === 'hot-laptop');
    assert.equal(hot.thermalRefusals, 1, 'thermal refusal must increment thermalRefusals, not busyRefusals');
    assert.equal(hot.busyRefusals, 0);
    assert.ok(hot.thermalDowntimeMs > 0, 'thermal cooldown downtime must be recorded');
    assert.ok(hot.readmissions >= 1, 'hot-laptop re-admission must be recorded');
    assert.ok(lines.some((l) => l.includes('hot-laptop: cooling down for')));
    assert.ok(lines.some((l) => l.includes('hot-laptop: re-admitted after cooldown')));
  } finally {
    fs.rmSync(tmpMetrics, {recursive: true, force: true});
  }
});

test('host policy enforces strict validation, remote CPUQuota/affinity, and empirical timing', () => {
  const policy = mergeHostPolicyFlags({}, {
    'max-lane-jobs': '1',
    'cpu-quota': '60',
    'cpu-affinity': '0-3',
    'thermal-hold-c': '70',
    'thermal-resume-c': '63',
    'cooldown-ms': '45000',
  });
  assert.deepEqual(policy, {
    maxLaneJobs: 1,
    cpuQuotaPercent: 60,
    cpuAffinity: '0-3',
    thermalHoldC: 70,
    thermalResumeC: 63,
    cooldownMs: 45000,
  });
  assert.throws(() => normalizeHostPolicy({thermalHoldC: 81}), /Invalid host policy thermalHoldC/u);
  assert.throws(() => normalizeHostPolicy({cpuAffinity: 'bad;rm -rf /'}), /Invalid host policy cpuAffinity/u);
  assert.throws(() => normalizeHostPolicy({maxLaneJobs: 0}), /Invalid host policy maxLaneJobs/u);

  assert.equal(remoteLaneJobsCap(12, 32 * 1024 * 1024, {maxLaneJobs: 1}), 1);
  assert.equal(remoteLaneJobsCap(4, 8 * 1024 * 1024, {maxLaneJobs: 4}), 1);

  const shell = hostPacingShellLines(policy).join('\n');
  assert.match(shell, /taskset -c 0-3/u);
  assert.match(shell, /CPUQuota=60%/u);
  assert.match(shell, /export LAGRANGE_HOST_THERMAL_HOLD_C=70/u);
  assert.match(shell, /export LAGRANGE_HOST_THERMAL_RESUME_C=63/u);

  const launch = classifiedWorkerLaunchLines(true, policy).join('\n');
  assert.match(launch, /\$pace_prefix /u);

  const state = {nodes: {'thin-laptop': {name: 'thin-laptop'}}};
  recordHostTimingSamples(state, 'thin-laptop', 'g1', [
    {file: 'test/a.test.js', actualMs: 6000, expectedMs: 3000},
    {file: 'test/b.test.js', actualMs: 4000, expectedMs: 2000},
  ], 1000);
  const timing = state.nodes['thin-laptop'].placement.timing;
  assert.equal(effectiveHostSpeed(1.0, timing), 2);
  assert.equal(estimateHostFileMs({speed: 2, timing}, {file: 'test/a.test.js', ms: 1000, jobs: 1}), 6000);
  assert.equal(estimateHostFileMs({speed: 2, timing}, {file: 'test/unseen.test.js', ms: 1000, jobs: 1}), 2000);
});

test('WSL2 Windows thermal parser reads live thermal zones and refuses invalid data truthfully', () => {
  const hottest = parseWslWindowsThermalJson(JSON.stringify([
    {Name: '\\_TZ.TZ00', HighPrecisionTemperature: 3152, Temperature: 315},
    {Name: '\\_TZ.TZ01', HighPrecisionTemperature: 3252, Temperature: 325},
  ]));
  assert.equal(hottest.celsius, 52.05);
  assert.equal(hottest.source, 'wsl-windows/ThermalZoneInformation/\\_TZ.TZ01');

  assert.equal(parseWslWindowsThermalJson('not-json'), null);
  assert.equal(parseWslWindowsThermalJson(JSON.stringify({Name: 'x', HighPrecisionTemperature: 0, Temperature: 0})), null);

  const live = readWslWindowsThermal({
    env: {WSL_DISTRO_NAME: 'Ubuntu'},
    exists: (p) => p.includes('powershell.exe'),
    spawn: () => ({
      status: 0,
      stdout: JSON.stringify({Name: '\\_TZ.TZ01', HighPrecisionTemperature: 3222, Temperature: 322}),
    }),
    useCache: false,
  });
  assert.equal(live.celsius, 49.05);

  const nonWsl = readWslWindowsThermal({
    env: {},
    readFile: () => 'Linux version 6.8.0-generic',
    exists: () => true,
    spawn: () => assert.fail('must not invoke powershell outside WSL2'),
    useCache: false,
  });
  assert.equal(nonWsl, null);
});

test('live execution-report relay streams immediately and deduplicates exit flush without losing retries', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-relay-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));
  const sectionsFile = openExecutionSections(path.join(tmp, 'sections.ndjson'));
  const relay = createLiveExecutionReportRelay(sectionsFile);
  const sha = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const startLine = PLACEMENT_EXECUTION_REPORT_PREFIX + JSON.stringify({
    kind: SECTION_KIND.START, runId: 'r1', checkout: {head: sha, tree, clean: true}, planned: ['test/x.test.js'],
  });
  const fileFail = PLACEMENT_EXECUTION_REPORT_PREFIX + JSON.stringify({
    kind: SECTION_KIND.FILE, runId: 'r1',
    result: {file: 'test/x.test.js', ok: false, assertions: 1, attempts: [{attempt: 1, ok: false, assertions: 1, reasons: ['boom']}]},
  });
  const fileRetryPass = PLACEMENT_EXECUTION_REPORT_PREFIX + JSON.stringify({
    kind: SECTION_KIND.FILE, runId: 'r1',
    result: {
      file: 'test/x.test.js', ok: true, assertions: 1,
      attempts: [
        {attempt: 1, ok: false, assertions: 1, reasons: ['boom']},
        {attempt: 2, ok: true, assertions: 1, reasons: []},
      ],
    },
  });
  assert.equal(relay.onLine(startLine), true);
  assert.equal(relay.onLine(fileFail), true);
  assert.equal(relay.onLine(fileRetryPass), true);
  // Duplicate flush at shard exit must be ignored.
  assert.equal(relay.flushLines([startLine, fileFail, fileRetryPass]), 0);
  assert.equal(relay.count(), 3);
  const [run] = readExecutionRuns(sectionsFile);
  assert.equal(run.settled.length, 1);
  assert.equal(run.settled[0].attempts.length, 2);
});

test('worker-local interruption retains completed results, keeps healthy workers running, reuses checkouts, and reports efficiency', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-interrupt-'));
  try {
    const metricsFile = path.join(tmp, 'metrics.json');
    const files = Array.from({length: 8}, (_, i) => `test/w${i}.test.js`);
    const costs = files.map((file) => ({file, ms: 60_000, jobs: 1, lane: 'ordinary'}));
    const sha = 'e'.repeat(40);
    const cleanedSessions = [];
    const seenReuse = new Map();
    const lines = [];
    let workerAInterrupted = false;
    const status = await runPlacedTestFiles(files, {
      env: {
        LAGRANGE_DYNAMIC_FLEET_BATCH_MS: '120000',
        LAGRANGE_FLEET_METRICS_FILE: metricsFile,
      },
      write: (line) => lines.push(line),
      planCosts: () => costs,
      commitAt: () => sha,
      checkBase: () => 'f'.repeat(40),
      lastGreen: () => true,
      controllerCapability: {cores: 8, memKiB: 16 * 1024 * 1024, thermal: 'measured'},
      controllerHeadroom: () => ({fit: false, reason: 'remote-only'}),
      cleanupSession: (machine, sessionId) => cleanedSessions.push({host: machine.name, sessionId}),
      discover: async () => ({
        machines: [
          {name: 'worker-a', speed: 1, policy: {maxLaneJobs: 1, cooldownMs: 15}},
          {name: 'worker-b', speed: 1, policy: {maxLaneJobs: 1, cooldownMs: 15}},
        ],
        record: () => {},
        recordTiming: () => {},
      }),
      runLocal: () => assert.fail('healthy remote workers should drain all files'),
      runRemote: (shard, options) => {
        const host = shard.machine.name;
        if (options.reuseCheckout) seenReuse.set(host, (seenReuse.get(host) || 0) + 1);
        if (host === 'worker-a' && !workerAInterrupted) {
          workerAInterrupted = true;
          const completed = shard.files[0];
          return {
            done: new Promise((resolve) => setTimeout(() => resolve({
              status: 143,
              log: `placement-setup-ms=120\nok ${completed} (1 assertions, 50ms)\n`,
              errors: '',
            }), 10)),
            stop: () => {},
          };
        }
        const okLines = shard.files.map((f) => `ok ${f} (1 assertions, 40ms)`).join('\n');
        const reusedLine = options.reuseCheckout ? 'placement-checkout=reused\n' : '';
        return {
          done: new Promise((resolve) => setTimeout(() => resolve({
            status: 0,
            log: `${reusedLine}placement-setup-ms=${options.reuseCheckout ? 10 : 100}\n${okLines}\n`,
            errors: '',
          }), 25)),
          stop: () => {},
        };
      },
    });
    assert.equal(status, 0);
    assert.ok((seenReuse.get('worker-b') || 0) >= 1, 'healthy worker-b must reuse prepared checkout');
    assert.equal(cleanedSessions.length, 2, 'all touched remote checkout sessions must be cleaned up');
    const metrics = JSON.parse(fs.readFileSync(metricsFile, 'utf8'));
    assert.equal(metrics.verifiedFiles, 8);
    assert.equal(metrics.repeatedFiles, 0, 'completed file before worker-a interruption must not be repeated');
    assert.ok(metrics.checkoutsReused >= 1);
    assert.ok(lines.some((line) => line.startsWith('placement: efficiency ')));
    const formatted = formatFleetEfficiencyLine(computeFleetEfficiencyMetrics({
      wallMs: 60_000,
      hostMetrics: new Map([['a', {
        name: 'a', completedFiles: 10, verifiedWorkMs: 120_000, thermalDowntimeMs: 5000,
        setupMs: 2000, activeMs: 50_000, checkoutsReused: 2,
      }]]),
      repeatedFiles: 0,
      repeatedMs: 0,
      totalFiles: 10,
    }));
    assert.match(formatted, /600 files\/hr/u);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('dynamic fleet exits cleanly when controller-only Docker files remain while controllerHeadroom is false', async () => {
  const files = ['test/remote.test.js', 'test/docker-only.test.js'];
  const costs = [
    {file: 'test/remote.test.js', ms: 240_000, jobs: 1, lane: 'ordinary'},
    {file: 'test/docker-only.test.js', ms: 120_000, jobs: 1, lane: 'ordinary', requires: ['docker']},
  ];
  const localRan = [];
  const status = await runPlacedTestFiles(files, {
    env: {LAGRANGE_DYNAMIC_FLEET_BATCH_MS: '180000'},
    write: () => {},
    planCosts: () => costs,
    commitAt: () => 'a'.repeat(40),
    checkBase: () => 'b'.repeat(40),
    lastGreen: () => true,
    controllerCapability: {cores: 8, memKiB: 16 * 1024 * 1024, dockerReachable: true},
    controllerHeadroom: () => ({fit: false, reason: 'hot'}),
    discover: async () => ({
      machines: [{name: 'ssh-box', speed: 1, sshTarget: 'u@h', policy: {maxLaneJobs: 1}}],
      record: () => {},
    }),
    runLocal: (planned) => {
      localRan.push(...planned);
      return 0;
    },
    runRemote: (shard) => ({
      done: Promise.resolve({
        status: 0,
        log: shard.files.map((f) => `ok ${f} (1 assertions, 50ms)`).join('\n') + '\n',
        errors: '',
      }),
      stop: () => {},
    }),
  });
  assert.equal(status, 0);
  assert.deepEqual(localRan, ['test/docker-only.test.js']);
});

test('placementScript exports host thermal policy before metadata preparation and guards cleanup on lock', () => {
  const script = placementScript(['test/a.test.js'], true, {
    maxLaneJobs: 1,
    thermalHoldC: 70,
    thermalResumeC: 62,
    allowUnmeasuredThermal: true,
  });
  const exportIdx = script.indexOf('export LAGRANGE_HOST_THERMAL_HOLD_C=70');
  const metadataIdx = script.indexOf('placement-worker.js --metadata');
  assert.ok(exportIdx > 0 && metadataIdx > exportIdx,
    'host thermal policy env must be exported before metadata preparation runs');
  assert.match(script, /cleanup\(\) \{ if \[ -n "\$holding" \]; then flush_exec_report;/u);
});

test('worker thermal reader refuses missing NVMe sensor even if windowsThermal returns ok, and fails fast on invalid env', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nvme-no-win-bypass-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const dev = path.join(root, 'devices/nvme/nvme0/nvme0n1');
  fs.mkdirSync(dev, {recursive: true});
  fs.mkdirSync(path.join(root, 'block'), {recursive: true});
  fs.symlinkSync(dev, path.join(root, 'block/nvme0n1'));
  fs.mkdirSync(path.join(root, 'class/hwmon'), {recursive: true});
  fs.mkdirSync(path.join(root, 'class/thermal/thermal_zone0'), {recursive: true});
  fs.writeFileSync(path.join(root, 'class/thermal/thermal_zone0/type'), 'x86_pkg_temp');
  fs.writeFileSync(path.join(root, 'class/thermal/thermal_zone0/temp'), '50000');

  const read = thermal.createWorkerThermalReader({
    sysRoot: root,
    windowsThermal: () => ({celsius: 45, source: 'wsl-windows/ThermalZoneInformation/TZ0'}),
  });
  assert.equal(read().state, thermal.THERMAL_STATE.UNMEASURABLE,
    'missing NVMe sensor must never be bypassed by windowsThermal');

  assert.throws(
    () => readHostThermalPolicyFromEnv({LAGRANGE_HOST_THERMAL_HOLD_C: '95'}),
    /Invalid LAGRANGE_HOST_THERMAL_HOLD_C/u,
  );
  assert.throws(
    () => readHostThermalPolicyFromEnv({LAGRANGE_HOST_THERMAL_HOLD_C: '70abc'}),
    /Invalid LAGRANGE_HOST_THERMAL_HOLD_C/u,
  );

  // Custom cpuResumeC holds cooldown until reading drops <= cpuResumeC.
  let sampleIdx = 0;
  const samples = [
    {state: thermal.THERMAL_STATE.HOLD, cpuCelsius: 72, cpuSource: 'test', nvmeCompositeCelsius: null, nvmeCelsius: null, reason: 'CPU 72C'},
    {state: thermal.THERMAL_STATE.OK, cpuCelsius: 66, cpuSource: 'test', nvmeCompositeCelsius: null, nvmeCelsius: null, reason: 'ok'},
    {state: thermal.THERMAL_STATE.OK, cpuCelsius: 60, cpuSource: 'test', nvmeCompositeCelsius: null, nvmeCelsius: null, reason: 'ok'},
  ];
  const waited = thermal.waitForThermalHeadroom({
    poll: 1,
    attempts: 5,
    sleep: () => {},
    env: {LAGRANGE_HOST_THERMAL_HOLD_C: '70', LAGRANGE_HOST_THERMAL_RESUME_C: '62'},
    read: () => samples[Math.min(sampleIdx++, samples.length - 1)],
  });
  assert.equal(waited.outcome, thermal.HEADROOM.OK);
  assert.equal(sampleIdx, 3, 'must wait past 66C until <= 62C custom cpuResumeC');
});

test('cleanupRemoteSession ignores path-traversal sessionId safely', async () => {
  await cleanupRemoteSession({repoPath: '/nonexistent', sshTarget: null}, '../evil');
  await cleanupRemoteSession({repoPath: '/nonexistent', sshTarget: null}, 'a/b');
});
