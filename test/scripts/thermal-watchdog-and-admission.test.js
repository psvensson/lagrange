// Witnesses and negative controls for dual-NVMe thermal thresholds, hysteresis
// cooldown, sysfs-first fast polling, continuous 5s thermal watchdog + POSIX
// process-group termination, fail-closed static-audit / solve-land / import-graph
// / retention admission, and re-entrant window-token propagation.

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  CONTROLLER_RESERVATION_KIND,
  CONTROLLER_RESERVATION_REFUSAL_EXIT,
  CONTROLLER_WINDOW_TOKEN_ENV,
  RESERVATION_MAX_WAIT_ENV,
  acquireExclusiveControllerLease,
  resolveReservationDir,
} from '../../scripts/lab/controller-reservation.js';
import {LOAD_HEADROOM_OUTCOME} from '../../scripts/checks/wait-for-load-headroom.js';
import {
  HEADROOM,
  THERMAL_REFUSAL_EXIT,
  THERMAL_SKIP_ENV,
  THERMAL_STATE,
  THERMAL_THRESHOLDS,
  isThermalCooled,
  isThermalCriticalAbort,
  readThermalHeadroom,
  waitForThermalHeadroom,
  waitForThermalHeadroomAsync,
} from '../../scripts/checks/wait-for-thermal-headroom.js';
import {
  WATCHDOG_ABORT_REASON,
  WATCHDOG_STATE,
  resolveThermalConcurrency,
  runSupervisedSync,
  startThermalWatchdog,
  terminateChildProcessGroup,
} from '../../scripts/checks/thermal-watchdog.js';
import {runStaticAudits} from '../../scripts/checks/run-static-audits.js';
import {canonicalImportGraphProblem} from '../../scripts/solve/guards.js';
import {land, note, start} from '../../scripts/solve/commands.js';
import {ENTRY_TYPE} from '../../scripts/solve/schema.js';
import {
  GATED_FILE, QUEST_ID, TEXT, approve, goGreen, refuses, repo, write,
} from '../solve/land-fixture.js';
import {
  describeEnvelope,
  executeWithContinuation,
  retentionDirectory,
} from '../../scripts/test-execution-retention.js';
import {
  REPORT_FILE_A,
  REPORT_FILE_B,
  REPORT_FILE_C,
  redExecutionReport,
} from './execution-report-fixture.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {LANE_JOBS_CAP_ENV} from '../../scripts/checks/test-resource-classification-constants.js';
import {
  ACCEPTANCE_MANIFEST_SCHEMA_VERSION,
  runAcceptanceManifest,
} from '../../scripts/checks/acceptance-proof-manifest-runner.js';
import {runSelectedTlcConfigs, tlcWorkerCount} from '../../scripts/model-tlc.js';
import {publishExactHead} from '../../scripts/publish-head.js';
import {createPublishHeadRepoFixture} from './publish-head-repo-fixture.js';
import {createHash} from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STATIC_AUDITS_SCRIPT = path.join(ROOT, 'scripts/checks/run-static-audits.js');
const UTF8 = 'utf8';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function writeSysTree(t, files) {
  const sysRoot = makeTempDir(t, 'thermal-sys-');
  for (const [relative, value] of Object.entries(files)) {
    const target = path.join(sysRoot, relative);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, `${value}\n`, UTF8);
  }
  return sysRoot;
}

function makeReading({
  cpu = 45,
  composite = 38,
  aux = 50,
  state = null,
} = {}) {
  const reading = readThermalHeadroom({
    sysRoot: '/nonexistent-sys-root-for-unit-test',
    sensors: () => ({
      'coretemp-isa-0000': {'Package id 0': {temp1_input: cpu}},
      'nvme-pci-0200': {
        'Composite': {temp1_input: composite},
        'Sensor 2': {temp3_input: aux},
      },
    }),
  });
  return state ? {...reading, state} : reading;
}

function isPidRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('dual NVMe thresholds (Composite >= 65C and Sensor 2 >= 76C) and preferSysfs zero-fork read',
  (t) => {
    assert.deepEqual(THERMAL_THRESHOLDS, {
      CPU_HOLD_C: 75,
      CPU_RESUME_C: 68,
      CPU_ABORT_C: 85,
      NVME_COMPOSITE_HOLD_C: 65,
      NVME_COMPOSITE_RESUME_C: 57,
      NVME_COMPOSITE_ABORT_C: 72,
      NVME_AUX_HOLD_C: 76,
      NVME_AUX_RESUME_C: 71,
      NVME_AUX_ABORT_C: 82,
    });

    const hotComposite = makeReading({cpu: 45, composite: 65, aux: 55});
    assert.equal(hotComposite.state, THERMAL_STATE.HOLD);
    assert.equal(hotComposite.nvmeCompositeCelsius, 65);
    assert.equal(hotComposite.nvmeCompositeSource, 'nvme/Composite');
    assert.equal(hotComposite.nvmeCelsius, 55);
    assert.match(hotComposite.reason, /NVMe Composite 65C >= 65C/u);

    const hotAux = makeReading({cpu: 45, composite: 40, aux: 76});
    assert.equal(hotAux.state, THERMAL_STATE.HOLD);
    assert.match(hotAux.reason, /NVMe 76C >= 76C/u);

    const sysRoot = writeSysTree(t, {
      'class/thermal/thermal_zone0/type': 'x86_pkg_temp',
      'class/thermal/thermal_zone0/temp': '52000',
      'class/hwmon/hwmon1/name': 'nvme',
      'class/hwmon/hwmon1/temp1_label': 'Composite',
      'class/hwmon/hwmon1/temp1_input': '66000',
      'class/hwmon/hwmon1/temp3_label': 'Sensor 2',
      'class/hwmon/hwmon1/temp3_input': '58000',
    });
    let sensorCalls = 0;
    const fast = readThermalHeadroom({
      sysRoot,
      preferSysfs: true,
      sensors: () => {
        sensorCalls += 1;
        return null;
      },
    });
    assert.equal(sensorCalls, 0, 'preferSysfs reads sysfs without invoking sensors');
    assert.equal(fast.state, THERMAL_STATE.HOLD);
    assert.equal(fast.cpuCelsius, 52);
    assert.equal(fast.nvmeCompositeCelsius, 66);
    assert.equal(fast.nvmeCelsius, 58);

    const emptySys = makeTempDir(t, 'thermal-empty-sys-');
    const unmeasurable = readThermalHeadroom({
      sysRoot: emptySys,
      preferSysfs: true,
      sensors: () => null,
    });
    assert.equal(unmeasurable.state, THERMAL_STATE.UNMEASURABLE);
    assert.equal(isThermalCooled(unmeasurable), true);
    assert.equal(isThermalCriticalAbort(unmeasurable), false);
  },
);

test('waitForThermalHeadroom enforces hysteresis cooldown on CPU, NVMe Composite, and Sensor 2',
  async () => {
    const queue = [
      makeReading({cpu: 76, composite: 40, aux: 50}),
      makeReading({cpu: 74, composite: 40, aux: 50}),
      makeReading({cpu: 69, composite: 40, aux: 50}),
      makeReading({cpu: 68, composite: 40, aux: 50}),
    ];
    let index = 0;
    const logs = [];
    const slept = [];
    const syncResult = waitForThermalHeadroom({
      poll: 1000,
      attempts: 10,
      env: {},
      sleep: (ms) => slept.push(ms),
      log: (line) => logs.push(line),
      read: () => queue[Math.min(index++, queue.length - 1)],
    });
    assert.equal(syncResult.outcome, HEADROOM.OK);
    assert.equal(syncResult.reading.cpuCelsius, 68);
    assert.equal(slept.length, 3, 'held at 76C, 74C, and 69C until <= 68C resume');
    assert.match(logs[1], /CPU package 74C > 68C resume/u);

    // Exhausts if attempt budget runs out while still in hysteresis band (Composite 60C > 57C).
    const compositeBand = [
      makeReading({cpu: 45, composite: 66, aux: 50}),
      makeReading({cpu: 45, composite: 60, aux: 50}),
    ];
    let cIdx = 0;
    const exhausted = await waitForThermalHeadroomAsync({
      poll: 10,
      attempts: 2,
      env: {},
      sleep: async () => {},
      read: () => compositeBand[Math.min(cIdx++, compositeBand.length - 1)],
    });
    assert.equal(exhausted.outcome, HEADROOM.EXHAUSTED);
    assert.match(exhausted.reading.reason, /NVMe Composite 60C > 57C resume/u);

    // Sensor 2 hysteresis: enters hold at 77C, stays held at 72C, resumes at 71C.
    const auxBand = [
      makeReading({cpu: 45, composite: 40, aux: 77}),
      makeReading({cpu: 45, composite: 40, aux: 72}),
      makeReading({cpu: 45, composite: 40, aux: 71}),
    ];
    let aIdx = 0;
    const auxCooled = await waitForThermalHeadroomAsync({
      poll: 10,
      attempts: 5,
      env: {},
      sleep: async () => {},
      read: () => auxBand[Math.min(aIdx++, auxBand.length - 1)],
    });
    assert.equal(auxCooled.outcome, HEADROOM.OK);
    assert.equal(auxCooled.reading.nvmeCelsius, 71);

    // Initial reading below hold threshold (even above resume) proceeds immediately.
    const immediate = waitForThermalHeadroom({
      poll: 1000,
      attempts: 5,
      env: {},
      sleep: () => assert.fail('must not sleep when never entered HOLD'),
      read: () => makeReading({cpu: 72, composite: 60, aux: 73}),
    });
    assert.equal(immediate.outcome, HEADROOM.OK);
  },
);

test('startThermalWatchdog enforces hysteresis, concurrency cap, unmeasurable pass, and abort kills process group',
  async (t) => {
    assert.equal(resolveThermalConcurrency({
      reading: makeReading({cpu: 50}), defaultMax: 8, measuredMax: 4,
    }), 4, 'measured host caps concurrency');
    assert.equal(resolveThermalConcurrency({
      reading: {state: THERMAL_STATE.UNMEASURABLE}, defaultMax: 8, measuredMax: 4,
    }), 8, 'unmeasurable CI host keeps full concurrency');

    // 1. Watchdog HOLD -> hysteresis -> READY -> waitUntilReady unblocks -> critical abort.
    let currentReading = makeReading({cpu: 50, composite: 40, aux: 50});
    let clockMs = 1000;
    const events = [];
    const logs = [];
    const watchdog = startThermalWatchdog({
      intervalMs: 60_000,
      maxHoldMs: 30_000,
      env: {},
      now: () => clockMs,
      read: () => currentReading,
      log: (line) => logs.push(line),
      onHold: (r) => events.push(`hold:${r.cpuCelsius}`),
      onCool: (r) => events.push(`cool:${r.cpuCelsius}`),
      onAbort: (r, reason) => events.push(`abort:${reason}:${r.nvmeCompositeCelsius}`),
    });
    t.after(() => watchdog.stop());

    watchdog.pollOnce();
    assert.equal(watchdog.state(), WATCHDOG_STATE.READY);

    currentReading = makeReading({cpu: 76, composite: 40, aux: 50});
    watchdog.pollOnce();
    assert.equal(watchdog.state(), WATCHDOG_STATE.HOLD);
    let readyResolved = false;
    const waiting = watchdog.waitUntilReady().then(() => {
      readyResolved = true;
    });
    await Promise.resolve();
    assert.equal(readyResolved, false, 'waitUntilReady blocks during HOLD');

    currentReading = makeReading({cpu: 72, composite: 40, aux: 50});
    clockMs += 5000;
    watchdog.pollOnce();
    assert.equal(watchdog.state(), WATCHDOG_STATE.HOLD, 'stays HOLD in hysteresis band');
    await Promise.resolve();
    assert.equal(readyResolved, false);

    currentReading = makeReading({cpu: 68, composite: 40, aux: 50});
    clockMs += 5000;
    watchdog.pollOnce();
    assert.equal(watchdog.state(), WATCHDOG_STATE.READY);
    await waiting;
    assert.equal(readyResolved, true, 'waitUntilReady resolves once cooled');

    // Critical NVMe Composite abort (>= 72C).
    currentReading = makeReading({cpu: 50, composite: 72, aux: 50});
    watchdog.pollOnce();
    assert.equal(watchdog.state(), WATCHDOG_STATE.ABORTED);
    assert.deepEqual(events, ['hold:76', 'cool:68', 'abort:critical-temperature:72']);
    assert.match(logs.at(-1), /^thermal: thermal-headroom-exhausted - watchdog abort/u);

    // 2. Sustained HOLD exceeding maxHoldMs triggers MAX_HOLD_EXCEEDED abort.
    let holdClock = 0;
    const holdAborts = [];
    const holdDog = startThermalWatchdog({
      intervalMs: 60_000,
      maxHoldMs: 10_000,
      env: {},
      now: () => holdClock,
      read: () => makeReading({cpu: 76, composite: 40, aux: 50}),
      onAbort: (_r, reason) => holdAborts.push(reason),
    });
    t.after(() => holdDog.stop());
    holdDog.pollOnce();
    assert.equal(holdDog.state(), WATCHDOG_STATE.HOLD);
    holdClock = 10_000;
    holdDog.pollOnce();
    assert.equal(holdDog.state(), WATCHDOG_STATE.ABORTED);
    assert.deepEqual(holdAborts, [WATCHDOG_ABORT_REASON.MAX_HOLD_EXCEEDED]);

    // 3. Real detached child + grandchild process group killed cleanly on critical abort.
    const pidFile = path.join(makeTempDir(t, 'watchdog-pgid-'), 'grandchild.pid');
    const child = spawn('sh', ['-c', `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`], {
      detached: true,
      stdio: 'ignore',
    });
    t.after(() => terminateChildProcessGroup(child, {graceMs: 100}));
    let grandchildPid = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (fs.existsSync(pidFile)) {
        const parsed = Number.parseInt(fs.readFileSync(pidFile, UTF8).trim(), 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          grandchildPid = parsed;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(grandchildPid, 'grandchild pid recorded');
    assert.equal(isPidRunning(grandchildPid), true);
    await terminateChildProcessGroup(child, {graceMs: 500});
    assert.equal(isPidRunning(child.pid), false, 'detached parent terminated');
    for (let attempt = 0; attempt < 25 && isPidRunning(grandchildPid); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(isPidRunning(grandchildPid), false, 'grandchild in process group terminated');

    // 4. End-to-end runSupervisedSync aborts live child with exit 75 when sysRoot hits abort temp.
    const hotSys = writeSysTree(t, {
      'class/thermal/thermal_zone0/type': 'x86_pkg_temp',
      'class/thermal/thermal_zone0/temp': '86000',
    });
    const cleanEnv = {...process.env};
    delete cleanEnv[THERMAL_SKIP_ENV];
    const supervised = runSupervisedSync(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000);'],
      {env: cleanEnv, encoding: UTF8, timeout: 10_000},
      {intervalMs: 40, maxHoldMs: 5000, sysRoot: hotSys},
    );
    assert.equal(supervised.status, THERMAL_REFUSAL_EXIT,
      `expected exit 75, got ${supervised.status}; stderr: ${supervised.stderr}`);
    assert.match(supervised.stderr, /thermal-headroom-exhausted/u);
  },
);

test('run-static-audits refuses foreign reservation and thermal exhaustion, admits re-entrant token, and caps concurrency',
  async (t) => {
    const labLockDir = makeTempDir(t, 'static-audits-res-');
    const foreignEnv = {
      ...process.env,
      LAB_LOCK_DIR: labLockDir,
      [RESERVATION_MAX_WAIT_ENV]: '0',
      [THERMAL_SKIP_ENV]: '1',
    };
    delete foreignEnv[CONTROLLER_WINDOW_TOKEN_ENV];

    const holder = acquireExclusiveControllerLease({
      kind: CONTROLLER_RESERVATION_KIND.PUBLICATION,
      purpose: 'publish active-window',
      env: {LAB_LOCK_DIR: labLockDir},
      maxWaitMs: 0,
      registerSignalHandlers: false,
    });
    t.after(() => holder.release());

    // 1. CLI subprocess refuses foreign caller with exit 75.
    const markerFile = path.join(makeTempDir(t, 'static-audits-pkg-'), 'ran.txt');
    const pkgDir = path.dirname(markerFile);
    fs.writeFileSync(path.join(pkgDir, 'noop.mjs'),
      'import fs from "node:fs";\n' +
      `fs.writeFileSync(${JSON.stringify(markerFile)}, ` +
      `process.env.${CONTROLLER_WINDOW_TOKEN_ENV} || "missing");\n`, UTF8);
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
      name: 'static-audits-fixture',
      scripts: {'audit:noop': 'node noop.mjs'},
    }));
    const refusedCli = spawnSync(process.execPath, [
      STATIC_AUDITS_SCRIPT, '--chain', 'npm run audit:noop',
    ], {cwd: pkgDir, env: foreignEnv, encoding: UTF8, timeout: 15_000});
    assert.equal(refusedCli.status, CONTROLLER_RESERVATION_REFUSAL_EXIT);
    assert.match(refusedCli.stderr, /controller-reservation-active/u);
    assert.equal(fs.existsSync(markerFile), false, 'refused invocation ran no leaf audit');

    // 2. CLI subprocess with matching LAGRANGE_CONTROLLER_WINDOW_TOKEN runs re-entrantly.
    const reentrantCli = spawnSync(process.execPath, [
      STATIC_AUDITS_SCRIPT, '--chain', 'npm run audit:noop',
    ], {
      cwd: pkgDir,
      env: {...foreignEnv, ...holder.env},
      encoding: UTF8,
      timeout: 15_000,
    });
    assert.equal(reentrantCli.status, 0, reentrantCli.stderr + reentrantCli.stdout);
    assert.equal(fs.readFileSync(markerFile, UTF8), holder.token,
      'leaf audit inherited controller window token');
    assert.equal(fs.existsSync(holder.leasePath), true,
      're-entrant static-audits run preserved parent lease');

    holder.release();

    // 3. runStaticAudits refuses with exit 75 on thermal exhaustion without spawning audits.
    let spawnedHot = 0;
    const hotLogs = [];
    const hotExit = await runStaticAudits({
      argv: ['node', STATIC_AUDITS_SCRIPT, '--chain', 'npm run audit:a'],
      root: pkgDir,
      env: {LAB_LOCK_DIR: labLockDir},
      log: (line) => hotLogs.push(line),
      reservationOptions: {maxWaitMs: 0, registerSignalHandlers: false},
      thermalOptions: {
        poll: 1, attempts: 1, sleep: async () => {},
        read: () => makeReading({cpu: 80}),
      },
      runLeaf: async () => {
        spawnedHot += 1;
        return {exitCode: 0, output: '', scriptName: 'audit:a'};
      },
    });
    assert.equal(hotExit, THERMAL_REFUSAL_EXIT);
    assert.equal(spawnedHot, 0);
    assert.match(hotLogs.join('\n'), /thermal-headroom-exhausted/u);
    assert.deepEqual(fs.readdirSync(resolveReservationDir({env: {LAB_LOCK_DIR: labLockDir}})), [],
      'lease released in finally after thermal refusal');

    // 4. Measured host caps parallel workers to 2 (1 heavy + 1 regular, instead of 8).
    let active = 0;
    let peakActive = 0;
    const chain = Array.from({length: 6}, (_, i) => `npm run audit:t${i}`).join(' && ');
    const capExit = await runStaticAudits({
      argv: ['node', STATIC_AUDITS_SCRIPT, '--chain', chain],
      root: pkgDir,
      env: {LAB_LOCK_DIR: labLockDir},
      log: () => {},
      reservationOptions: {maxWaitMs: 0, registerSignalHandlers: false},
      thermalOptions: {
        poll: 1, attempts: 1, sleep: async () => {},
        read: () => makeReading({cpu: 50, composite: 40, aux: 50}),
      },
      watchdogOptions: {intervalMs: 60_000, read: () => makeReading({cpu: 50})},
      runLeaf: async (scriptName) => {
        active += 1;
        if (active > peakActive) peakActive = active;
        await new Promise((resolve) => setTimeout(resolve, 25));
        active -= 1;
        return {exitCode: 0, output: '', scriptName};
      },
    });
    assert.equal(capExit, 0);
    assert.equal(peakActive, 2, 'measured thermal host caps parallel audits to 2');

    // 5. Watchdog critical abort kills active detached child and exits 75, releasing lease.
    let killedChild = null;
    const abortExit = await runStaticAudits({
      argv: ['node', STATIC_AUDITS_SCRIPT, '--chain', 'npm run audit:hang'],
      root: pkgDir,
      env: {LAB_LOCK_DIR: labLockDir},
      log: () => {},
      reservationOptions: {maxWaitMs: 0, registerSignalHandlers: false},
      thermalOptions: {
        poll: 1, attempts: 1, sleep: async () => {},
        read: () => makeReading({cpu: 50, composite: 40, aux: 50}),
      },
      watchdogOptions: {
        intervalMs: 30,
        read: () => makeReading({cpu: 86, composite: 40, aux: 50}),
      },
      runLeaf: (scriptName, _extra, runContext) => new Promise((resolve) => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
          detached: true,
          stdio: 'ignore',
        });
        killedChild = child;
        runContext.activeChildren.add(child);
        child.on('close', (code) => {
          runContext.activeChildren.delete(child);
          resolve({exitCode: code ?? 1, output: '', scriptName});
        });
      }),
    });
    assert.equal(abortExit, THERMAL_REFUSAL_EXIT);
    assert.ok(killedChild?.pid);
    assert.equal(isPidRunning(killedChild.pid), false, 'aborted audit child terminated');
    assert.deepEqual(fs.readdirSync(resolveReservationDir({env: {LAB_LOCK_DIR: labLockDir}})), [],
      'lease released in finally after watchdog abort');

    // 6. Standalone process awaiting waitUntilReady() during HOLD with zero active children
    // MUST keep the event loop alive until cooled (regression for unref'd watchdog timer).
    const holdDir = makeTempDir(t, 'static-audits-hold-');
    const holdSys = writeSysTree(t, {
      'class/thermal/thermal_zone0/type': 'x86_pkg_temp',
      'class/thermal/thermal_zone0/temp': '50000',
    });
    const tempFile = path.join(holdSys, 'class/thermal/thermal_zone0/temp');
    const markerA = path.join(holdDir, 'a.txt');
    const markerB = path.join(holdDir, 'b.txt');
    fs.writeFileSync(path.join(holdDir, 'a.mjs'),
      'import fs from "node:fs";\n' +
      `fs.writeFileSync(${JSON.stringify(tempFile)}, "78000\\n");\n` +
      `fs.writeFileSync(${JSON.stringify(markerA)}, "done");\n` +
      'setTimeout(() => {}, 120);\n', UTF8);
    fs.writeFileSync(path.join(holdDir, 'b.mjs'),
      'import fs from "node:fs";\n' +
      `fs.writeFileSync(${JSON.stringify(markerB)}, "done");\n`, UTF8);
    fs.writeFileSync(path.join(holdDir, 'package.json'), JSON.stringify({
      name: 'hold-loop-fixture',
      scripts: {'audit:a': 'node a.mjs', 'audit:b': 'node b.mjs'},
    }));
    const holdRunner = path.join(holdDir, 'runner.mjs');
    const thermalModule = path.join(ROOT, 'scripts/checks/wait-for-thermal-headroom.js');
    fs.writeFileSync(holdRunner, [
      `import {runStaticAudits} from ${JSON.stringify(STATIC_AUDITS_SCRIPT)};`,
      `import {readThermalHeadroom} from ${JSON.stringify(thermalModule)};`,
      'const read = () => readThermalHeadroom({',
      `  sysRoot: ${JSON.stringify(holdSys)}, preferSysfs: true, sensors: () => null,`,
      '});',
      'const code = await runStaticAudits({',
      '  argv: [\'node\', \'run-static-audits.js\', \'--fast-fail\', \'--chain\',',
      '    \'npm run audit:a && npm run audit:b\'],',
      `  root: ${JSON.stringify(holdDir)},`,
      `  env: {...process.env, LAB_LOCK_DIR: ${JSON.stringify(labLockDir)}},`,
      '  reservationOptions: {maxWaitMs: 0, registerSignalHandlers: false},',
      '  thermalOptions: {poll: 10, attempts: 5, read},',
      '  watchdogOptions: {intervalMs: 25, maxHoldMs: 5000, read},',
      '});',
      'process.exitCode = code;',
    ].join('\n'), UTF8);
    const cleanHoldEnv = {...process.env};
    delete cleanHoldEnv[THERMAL_SKIP_ENV];
    delete cleanHoldEnv[CONTROLLER_WINDOW_TOKEN_ENV];
    const holdProc = spawn(process.execPath, [holdRunner], {
      cwd: holdDir,
      env: cleanHoldEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let holdStdout = '';
    let holdStderr = '';
    let cooledTriggered = false;
    holdProc.stdout.on('data', (chunk) => {
      holdStdout += chunk.toString(UTF8);
    });
    holdProc.stderr.on('data', (chunk) => {
      holdStderr += chunk.toString(UTF8);
      if (!cooledTriggered && holdStderr.includes('thermal: watchdog hold')) {
        cooledTriggered = true;
        setTimeout(() => fs.writeFileSync(tempFile, '65000\n', UTF8), 220);
      }
    });
    const holdResult = await new Promise((resolve) => {
      holdProc.once('close', (code, signal) => resolve({code, signal}));
    });
    assert.equal(holdResult.code, 0, `stdout=${holdStdout}\nstderr=${holdStderr}`);
    assert.equal(cooledTriggered, true, 'observed watchdog hold before cooling');
    assert.match(holdStderr, /thermal: watchdog cooled - resuming/u);
    assert.match(holdStdout, /static-audits: all 2 audits passed/u);
    assert.equal(fs.existsSync(markerA), true);
    assert.equal(fs.existsSync(markerB), true);
    assert.deepEqual(fs.readdirSync(resolveReservationDir({env: {LAB_LOCK_DIR: labLockDir}})), [],
      'lease released cleanly after hold-and-resume');
  },
);

test('canonicalImportGraphProblem, solve land, and test-execution-retention fail closed on reservation and thermal refusal',
  (t) => {
    // 1. canonicalImportGraphProblem refuses without spawning producer.
    const graphRoot = makeTempDir(t, 'import-graph-refusal-');
    for (const rel of [
      'scripts/generate-global-owner-debt-inventory.js',
      'test-output/analysis/global-owner-debt-import-graph.json',
      'test/shards/impact-graph-seal.json',
    ]) {
      const target = path.join(graphRoot, rel);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, '{}', UTF8);
    }
    let spawnCount = 0;
    const spySpawn = () => {
      spawnCount += 1;
      return {status: 0, stdout: '{}'};
    };
    const resProblem = canonicalImportGraphProblem(graphRoot, 1000, spySpawn, () => ({
      outcome: LOAD_HEADROOM_OUTCOME.RESERVATION_REFUSED,
      reserved: true,
      reservation: {kind: 'publication', purpose: 'publish deadbeef'},
      thermal: null,
      waitedMs: 1000,
      load: null,
      skipped: false,
    }));
    assert.match(resProblem, /controller admission refused \(reserved by publication: publish deadbeef\)/u);
    assert.equal(spawnCount, 0);

    const thermProblem = canonicalImportGraphProblem(graphRoot, 1000, spySpawn, () => ({
      outcome: LOAD_HEADROOM_OUTCOME.THERMAL_REFUSED,
      reserved: false,
      reservation: null,
      thermal: {outcome: HEADROOM.EXHAUSTED, reading: {reason: 'NVMe Composite 68C >= 65C'}},
      waitedMs: 0,
      load: null,
      skipped: false,
    }));
    assert.match(thermProblem, /thermal headroom refused \(NVMe Composite 68C >= 65C\)/u);
    assert.equal(spawnCount, 0);

    // 2. solve land refuses on foreign reservation and on thermal exhaustion, and propagates token.
    const root = repo(t, {legacy: true});
    const observedTokenFile = path.join(makeTempDir(t, 'land-token-'), 'token.txt');
    write(root, '.githooks/pre-commit',
      `#!/bin/sh\nprintf '%s' "$LAGRANGE_CONTROLLER_WINDOW_TOKEN" > ${JSON.stringify(observedTokenFile)}\nexit 0\n`);
    fs.chmodSync(path.join(root, '.githooks/pre-commit'), 0o755);
    execGit(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], {cwd: root});
    execGit(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'add hook'],
      {cwd: root});
    start(root, {id: QUEST_ID});
    goGreen(root);
    write(root, GATED_FILE, TEXT);
    note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
    approve(root);

    const sharedLab = process.env.LAB_LOCK_DIR;
    const blocker = acquireExclusiveControllerLease({
      kind: CONTROLLER_RESERVATION_KIND.BENCHMARK,
      purpose: 'bench blocking land',
      env: {LAB_LOCK_DIR: sharedLab},
      maxWaitMs: 0,
      registerSignalHandlers: false,
    });
    t.after(() => blocker.release());
    refuses(() => land(root, {
      id: QUEST_ID,
      reservationOptions: {maxWaitMs: 0},
    }), /controller-reservation-active/u);
    blocker.release();

    refuses(() => land(root, {
      id: QUEST_ID,
      reservationOptions: {maxWaitMs: 0},
      thermalOptions: {
        env: {},
        poll: 1,
        attempts: 1,
        sleep: () => {},
        read: () => makeReading({cpu: 79}),
      },
    }), /thermal-headroom-exhausted/u);
    assert.deepEqual(fs.readdirSync(resolveReservationDir({env: {LAB_LOCK_DIR: sharedLab}})), [],
      'landing lease released in finally after thermal refusal');

    const landed = land(root, {id: QUEST_ID, reservationOptions: {maxWaitMs: 0}});
    assert.match(landed.commit, /^[0-9a-f]{40}$/u);
    assert.match(fs.readFileSync(observedTokenFile, UTF8), /^[0-9a-f]{24}$/u,
      'pre-commit hook received LAGRANGE_CONTROLLER_WINDOW_TOKEN');
    assert.deepEqual(fs.readdirSync(resolveReservationDir({env: {LAB_LOCK_DIR: sharedLab}})), [],
      'landing lease released in finally after commit');

    // 3. test-execution-retention treats RESERVATION_REFUSED (even with load: 0) as loaded.
    const retRepo = makeTempDir(t, 'retention-refusal-');
    execGit(['init', '-q', '-b', 'main'], {cwd: retRepo});
    const planned = [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C];
    fs.mkdirSync(path.join(retRepo, 'test'), {recursive: true});
    for (const file of planned) fs.writeFileSync(path.join(retRepo, file), '', UTF8);
    execGit(['add', '.'], {cwd: retRepo});
    execGit(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'seed'],
      {cwd: retRepo});
    const sha = execGit(['rev-parse', 'HEAD'], {cwd: retRepo, encoding: UTF8}).trim();
    const tree = execGit(['rev-parse', 'HEAD^{tree}'], {cwd: retRepo, encoding: UTF8}).trim();
    const env = {LAGRANGE_TEST_ENV: 'unit'};
    const envelope = describeEnvelope(retRepo, env, {prepared: false});
    const dir = retentionDirectory(retRepo, sha, planned, {env, prepared: false});
    fs.mkdirSync(path.join(dir, 'outputs', 'test'), {recursive: true});
    const report = redExecutionReport({sha, tree, files: planned, red: [REPORT_FILE_B]});
    for (const run of report.runs) run.envelope = envelope;
    const reportText = `${JSON.stringify(report, null, 2)}\n`;
    fs.writeFileSync(path.join(dir, 'execution-report.json'), reportText, UTF8);
    const reportDigest = createHash('sha256').update(reportText).digest('hex');
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      sha,
      tree,
      label: 'unit',
      planned,
      retainedAt: 1000,
      envelope,
      reportDigest,
    }));
    const reportRoot = makeTempDir(t, 'retention-report-');
    const logs = [];
    let coneCalls = 0;
    for (const outcome of [
      LOAD_HEADROOM_OUTCOME.RESERVATION_REFUSED,
      LOAD_HEADROOM_OUTCOME.THERMAL_REFUSED,
    ]) {
      const deferred = executeWithContinuation({
        checkoutRoot: retRepo,
        reportRoot,
        plan: {changedPaths: ['src/example.js']},
        sha,
        env,
        now: () => 2000,
        log: (line) => logs.push(line),
        waitForLoad: () => ({
          outcome,
          reserved: outcome === LOAD_HEADROOM_OUTCOME.RESERVATION_REFUSED,
          reservation: null,
          thermal: null,
          waitedMs: 1000,
          load: 0,
          skipped: false,
        }),
        runCone: () => {
          coneCalls += 1;
          return 0;
        },
      }, () => assert.fail('must not run reportedRun when controller is reserved or hot'), {
        label: 'unit', planned, fullCorpus: false, outputs: null, run: () => 0,
      });
      assert.equal(deferred, 1, `continuation defers on ${outcome} even when CPU load is 0`);
    }
    assert.equal(coneCalls, 0);
    assert.match(logs.join(''), /continuation-host-loaded/u);
  },
);

test('tlcWorkerCount and runSelectedTlcConfigs enforce measured thermal concurrency cap and fail closed on exhaustion',
  async () => {
    const measuredReading = makeReading({cpu: 52, composite: 40, aux: 50});
    const unmeasurableReading = {state: THERMAL_STATE.UNMEASURABLE};
    assert.equal(tlcWorkerCount(4, {env: {}, reading: measuredReading}), 1,
      'measured host caps TLC to 1 concurrent JVM');
    assert.equal(
      tlcWorkerCount(4, {env: {}, reading: measuredReading, availableParallelism: 8}),
      1,
    );
    assert.equal(
      tlcWorkerCount(4, {env: {}, reading: unmeasurableReading, availableParallelism: 8}),
      4,
      'unmeasurable CI host preserves up to 4 parallel TLC JVMs',
    );
    assert.equal(
      tlcWorkerCount(4, {env: {}, reading: unmeasurableReading}),
      Math.min(os.availableParallelism(), 4),
    );
    assert.equal(
      tlcWorkerCount(4, {env: {[THERMAL_SKIP_ENV]: '1'}, availableParallelism: 8}),
      4,
      'LAGRANGE_SKIP_THERMAL_GATE=1 preserves parallel TLC workers',
    );
    assert.equal(
      tlcWorkerCount(4, {
        env: {MODEL_TLC_INVOCATION_LOG: '/tmp/tlc-log.ndjson'},
        reading: unmeasurableReading,
        availableParallelism: 8,
      }),
      1,
      'invocation log keeps TLC serial',
    );
    assert.equal(
      tlcWorkerCount(1, {env: {}, reading: unmeasurableReading, availableParallelism: 8}),
      1,
    );

    const configs = [
      {id: 'a', mode: 'a', module: '/tmp/tlc-dir-a/A.tla', cfg: '/tmp/tlc-dir-a/A.cfg'},
      {id: 'b', mode: 'b', module: '/tmp/tlc-dir-b/B.tla', cfg: '/tmp/tlc-dir-b/B.cfg'},
    ];
    for (const reading of [measuredReading, unmeasurableReading]) {
      let spawned = 0;
      let cleaned = 0;
      await assert.rejects(
        () => runSelectedTlcConfigs(configs, {
          env: {},
          reading,
          log: () => {},
          waitForThermal: async () => ({
            outcome: HEADROOM.EXHAUSTED,
            reading: makeReading({cpu: 81}),
            attempts: 2,
            poll: 30_000,
          }),
          runConfig: async () => {
            spawned += 1;
            return {exitCode: 0, output: ''};
          },
          cleanTrace: () => {
            cleaned += 1;
          },
        }),
        (error) => error.exitCode === THERMAL_REFUSAL_EXIT &&
          /^thermal: thermal-headroom-exhausted\b/u.test(error.message),
      );
      assert.equal(spawned, 0, 'thermal exhaustion spawns zero TLC JVMs');
      assert.equal(cleaned, 0);
    }

    let thermalChecks = 0;
    const ranModes = [];
    const cleanedModules = [];
    const runs = await runSelectedTlcConfigs(configs, {
      env: {},
      reading: measuredReading,
      log: () => {},
      waitForThermal: async () => {
        thermalChecks += 1;
        return {outcome: HEADROOM.OK, reading: measuredReading, attempts: 1, poll: 1000};
      },
      runConfig: async (config) => {
        ranModes.push(config.mode);
        return {exitCode: 0, output: 'No error has been found'};
      },
      cleanTrace: (modulePath) => cleanedModules.push(modulePath),
    });
    assert.equal(runs.length, 2);
    assert.equal(thermalChecks, 2, 'thermal headroom is gated before every TLC config');
    assert.deepEqual(ranModes, ['a', 'b']);
    assert.deepEqual(cleanedModules, ['/tmp/tlc-dir-a/A.tla', '/tmp/tlc-dir-b/B.tla']);
  },
);

test('runAcceptanceManifest gates thermal headroom before every command and fails closed on exhaustion',
  (t) => {
    const makeCommand = (id) => ({
      id,
      executable: 'node',
      argv: ['-e', 'process.exit(0)'],
      timeoutMs: 1000,
      acceptableExitCodes: [0],
      requiredArtifact: {mode: 'captured-output', path: `artifacts/${id}.json`},
    });
    const makeFixture = (ids) => {
      const root = makeTempDir(t, 'acceptance-thermal-');
      const manifestPath = 'proof-manifest.json';
      fs.writeFileSync(path.join(root, manifestPath), JSON.stringify({
        schemaVersion: ACCEPTANCE_MANIFEST_SCHEMA_VERSION,
        id: 'thermal-gate-test-manifest',
        environment: {inherit: false, set: {PROOF_TEST: '1'}},
        commands: ids.map(makeCommand),
      }, null, 2), UTF8);
      return {root, manifestPath};
    };

    const exhaustedResult = {
      outcome: HEADROOM.EXHAUSTED,
      reading: makeReading({cpu: 79, composite: 40, aux: 50}),
      attempts: 2,
      poll: 30_000,
    };
    const okResult = {
      outcome: HEADROOM.OK,
      reading: makeReading({cpu: 50, composite: 40, aux: 50}),
      attempts: 1,
      poll: 30_000,
    };

    // 1. Exhausted before first command: zero execute calls, exitCode 75, remaining NOT_RUN.
    const firstFixture = makeFixture(['first', 'second']);
    let executeCalls = 0;
    const observedChecks = [];
    const firstReport = runAcceptanceManifest({
      ...firstFixture,
      waitForThermal: (cmdEnv, command) => {
        observedChecks.push({id: command.id, proofTest: cmdEnv.PROOF_TEST});
        return exhaustedResult;
      },
      execute: () => {
        executeCalls += 1;
        return {status: 0, signal: null, stdout: 'ok\n', stderr: '', error: null};
      },
    });
    assert.equal(executeCalls, 0, 'exhausted thermal headroom executes zero commands');
    assert.deepEqual(observedChecks, [{id: 'first', proofTest: '1'}]);
    assert.equal(firstReport.passed, false);
    assert.deepEqual(firstReport.summary, {total: 2, passed: 0, failed: 1, notRun: 1});
    assert.equal(firstReport.commands[0].status, 'FAIL');
    assert.equal(firstReport.commands[0].exitCode, THERMAL_REFUSAL_EXIT);
    assert.equal(firstReport.commands[0].artifactIdentity, null);
    assert.equal(firstReport.commands[0].reasons.length, 1);
    assert.match(firstReport.commands[0].reasons[0], /^thermal: thermal-headroom-exhausted\b/u);
    assert.equal(firstReport.commands[1].status, 'NOT_RUN');
    assert.equal(firstReport.commands[1].artifactIdentity, null);

    // 2. First command passes, exhausted before second: stops before second and skips third.
    const midFixture = makeFixture(['first', 'second', 'third']);
    const ranIds = [];
    const checkedIds = [];
    const midReport = runAcceptanceManifest({
      ...midFixture,
      waitForThermal: (_cmdEnv, command) => {
        checkedIds.push(command.id);
        return command.id === 'second' ? exhaustedResult : okResult;
      },
      execute: (command) => {
        ranIds.push(command.id);
        return {status: 0, signal: null, stdout: 'ok\n', stderr: '', error: null};
      },
    });
    assert.deepEqual(checkedIds, ['first', 'second'],
      'stops thermal polling after refusal without probing NOT_RUN commands');
    assert.deepEqual(ranIds, ['first']);
    assert.equal(midReport.passed, false);
    assert.deepEqual(midReport.summary, {total: 3, passed: 1, failed: 1, notRun: 1});
    assert.equal(midReport.commands[0].status, 'PASS');
    assert.equal(midReport.commands[1].status, 'FAIL');
    assert.equal(midReport.commands[1].exitCode, THERMAL_REFUSAL_EXIT);
    assert.equal(midReport.commands[1].artifactIdentity, null);
    assert.match(midReport.commands[1].reasons[0], /^thermal: thermal-headroom-exhausted\b/u);
    assert.equal(midReport.commands[2].status, 'NOT_RUN');
  },
);

test('publishExactHead injects LAGRANGE_LANE_JOBS_CAP=2 on measured hosts, preserves caller override, and omits when unmeasured or skipped',
  (t) => {
    const unmeasurableReading = {
      state: THERMAL_STATE.UNMEASURABLE,
      cpuCelsius: null,
      cpuSource: 'unmeasured',
      nvmeCompositeCelsius: null,
      nvmeCompositeSource: 'unmeasured',
      nvmeCelsius: null,
      nvmeSource: 'unmeasured',
      reason: 'no sensors',
    };
    const captureGateEnv = ({thermalOptions, presetCap}) => {
      const priorCap = process.env[LANE_JOBS_CAP_ENV];
      if (presetCap === undefined) delete process.env[LANE_JOBS_CAP_ENV];
      else process.env[LANE_JOBS_CAP_ENV] = presetCap;
      try {
        const parent = makeTempDir(t, 'publish-lane-cap-');
        const {root} = createPublishHeadRepoFixture({parent});
        const labLockDir = makeTempDir(t, 'publish-lane-lock-');
        const reservationDir = resolveReservationDir({env: {LAB_LOCK_DIR: labLockDir}});
        let observedEnv = null;
        publishExactHead(root, {}, {
          queryCi: false,
          log: () => {},
          write: () => {},
          reservationDir,
          reservationOptions: {maxWaitMs: 0, env: {LAB_LOCK_DIR: labLockDir}},
          thermalOptions,
          run: (_command, args, opts) => {
            if (args[0] === '.githooks/pre-push') observedEnv = opts.env;
            return {status: 0, stdout: '', stderr: ''};
          },
        });
        assert.ok(observedEnv, 'captured gate child environment');
        return observedEnv;
      } finally {
        if (priorCap === undefined) delete process.env[LANE_JOBS_CAP_ENV];
        else process.env[LANE_JOBS_CAP_ENV] = priorCap;
      }
    };

    const measuredEnv = captureGateEnv({
      presetCap: undefined,
      thermalOptions: {
        env: {},
        poll: 1,
        attempts: 1,
        sleep: () => {},
        read: () => makeReading({cpu: 50, composite: 40, aux: 50}),
      },
    });
    assert.equal(measuredEnv[LANE_JOBS_CAP_ENV], '2',
      'measured host injects LAGRANGE_LANE_JOBS_CAP=2 when unset');

    const preservedEnv = captureGateEnv({
      presetCap: '3',
      thermalOptions: {
        env: {},
        poll: 1,
        attempts: 1,
        sleep: () => {},
        read: () => makeReading({cpu: 50, composite: 40, aux: 50}),
      },
    });
    assert.equal(preservedEnv[LANE_JOBS_CAP_ENV], '3',
      'explicit caller LAGRANGE_LANE_JOBS_CAP is preserved');

    const unmeasurableEnv = captureGateEnv({
      presetCap: undefined,
      thermalOptions: {
        env: {},
        poll: 1,
        attempts: 1,
        sleep: () => {},
        read: () => unmeasurableReading,
      },
    });
    assert.equal(unmeasurableEnv[LANE_JOBS_CAP_ENV], undefined,
      'unmeasurable host omits LAGRANGE_LANE_JOBS_CAP');

    const skippedEnv = captureGateEnv({
      presetCap: undefined,
      thermalOptions: {env: {[THERMAL_SKIP_ENV]: '1'}},
    });
    assert.equal(skippedEnv[LANE_JOBS_CAP_ENV], undefined,
      'skipped thermal gate omits LAGRANGE_LANE_JOBS_CAP');
  },
);
