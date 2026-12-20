import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import * as thermal from '../../scripts/checks/wait-for-thermal-headroom.js';
import {placeTestFiles, placementScript, runPlacedTestFiles} from '../../scripts/lab/probe.js';
import * as reservations from '../../scripts/lab/controller-reservation.js';
import {
  retryFailedOnce, RETRY_FAILED_ONCE_ENABLED, RETRY_FAILED_ONCE_ENV,
} from '../../scripts/run-test-files.js';
import {runClassifiedTestFiles} from '../../scripts/run-classified-test-files.js';
import {
  dispatchGateFromEnv, runContinuousQueue, WORKER_THERMAL_MODE, WORKER_THERMAL_MODE_ENV,
} from '../../scripts/test-dispatch-gate.js';

const {
  acquireControllerReservation, acquireExclusiveControllerLease, activeForeignReservation,
  CONTROLLER_RESERVATION_KIND, workerReservationEnvironment,
} = reservations;

const FILE = 'test/address/address-manager.test.js';
const WORKER = {
  LAGRANGE_PLACEMENT: 'local',
  LAGRANGE_SKIP_THERMAL_GATE: '1',
  LAGRANGE_DISPATCH_GATE_THERMAL: 'worker-native',
  LAGRANGE_DISPATCH_GATE_INTERVAL_MS: '60000',
};

let sensorUpdateSequence = 0;

function resolveSensorTarget(filePath) {
  let target = filePath;
  let existingMode = null;
  try {
    const linkStat = fs.lstatSync(target);
    if (linkStat.isSymbolicLink()) {
      try {
        target = fs.realpathSync(target);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        target = path.resolve(path.dirname(target), fs.readlinkSync(target));
      }
    }
    existingMode = fs.statSync(target).mode & 0o777;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return {target, existingMode};
}

function writeSensorFileAtomically(filePath, value) {
  const {target, existingMode} = resolveSensorTarget(filePath);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, {recursive: true});
  sensorUpdateSequence += 1;
  const tmp = path.join(dir, `.sensor-update-${process.pid}-${sensorUpdateSequence}.tmp`);
  try {
    fs.writeFileSync(tmp, value);
    if (existingMode !== null) fs.chmodSync(tmp, existingMode);
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, {force: true});
    throw error;
  }
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thermal-worker-'));
  t.after(() => fs.rmSync(root, {force: true, recursive: true}));
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
    fs.writeFileSync(path.join(root, file), value);
  };
  const writeSensor = (file, value) => writeSensorFileAtomically(path.join(root, file), value);
  const remove = (file) => fs.rmSync(path.join(root, file), {recursive: true, force: true});
  const disk = (index) => {
    const dir = 'class/hwmon/hwmon' + index + '/';
    const name = 'nvme' + index;
    const controller = path.join(root, 'devices', 'nvme', name);
    const block = path.join(controller, name + 'n1');
    fs.mkdirSync(block, {recursive: true});
    const link = path.join(root, 'block', name + 'n1');
    if (!fs.existsSync(link)) fs.symlinkSync(block, link);
    write(dir + 'name', 'nvme');
    fs.symlinkSync(controller, path.join(root, dir, 'device'));
    write(dir + 'temp1_label', 'Composite');
    writeSensor(dir + 'temp1_input', '50000');
    return dir;
  };
  write('block/sda/size', '50');
  fs.mkdirSync(path.join(root, 'class/hwmon'), {recursive: true});
  const cpu = 'class/thermal/thermal_zone0/temp';
  write('class/thermal/thermal_zone0/type', 'x86_pkg_temp');
  writeSensor(cpu, '55000');
  return {root, write, writeSensor, remove, disk, cpu,
    sources: {sysRoot: root, sensors: () => null},
    reservationOptions: {dir: path.join(root, 'empty')}};
}

test('native inventory tracks the CPU and each NVMe across the run', (t) => {
  const {sources, write, writeSensor, remove, disk, cpu} = fixture(t);
  const read = thermal.createWorkerThermalReader(sources);
  assert.equal(read().state, 'ok', 'CPU-only Linux machine');
  const first = disk(0);
  assert.equal(read().state, 'ok', 'Composite-only device');
  const second = disk(1);
  write(second + 'temp3_label', 'Sensor 2');
  writeSensor(second + 'temp3_input', '76000');
  assert.equal(read().state, 'hold');
  writeSensor(second + 'temp3_input', '71000');
  assert.equal(read().state, 'ok');
  writeSensor(first + 'temp1_input', '65000');
  assert.equal(read().state, 'hold', 'a second device cannot hide a hot one');
  writeSensor(first + 'temp1_input', '40000');
  remove(second + 'temp3_input');
  assert.equal(read().state, 'unmeasurable', 'lost auxiliary sensor');
  assert.equal(thermal.createWorkerThermalReader(sources)().state, 'unmeasurable',
    'missing advertised auxiliary input at first admission');
  writeSensor(second + 'temp3_input', '53000');
  remove(first);
  assert.equal(read().state, 'unmeasurable', 'lost device while another reads');
  disk(0);
  for (const raw of ['', '48000junk', 'NaN', '0', '-273150']) {
    writeSensor(cpu, raw);
    assert.equal(read().state, 'unmeasurable', raw || '<empty>');
  }
  writeSensor(cpu, '43000');
  remove('block');
  assert.equal(read().state, 'unmeasurable');
});

test('atomic synthetic sensor updates preserve permissions, symlinks, cleanup, and empty-sensor refusal',
  (t) => {
    const {root, sources, writeSensor, cpu, remove} = fixture(t);
    const cpuPath = path.join(root, cpu);
    fs.chmodSync(cpuPath, 0o640);
    writeSensor(cpu, '62000');
    assert.equal(fs.statSync(cpuPath).mode & 0o777, 0o640);
    assert.equal(fs.readFileSync(cpuPath, 'utf8'), '62000');
    assert.deepEqual(
      fs.readdirSync(path.dirname(cpuPath)).filter((name) => name.startsWith('.sensor-update-')),
      [],
    );

    const backing = path.join(root, 'backing-temp');
    fs.writeFileSync(backing, '51000', {mode: 0o600});
    fs.chmodSync(backing, 0o600);
    const linked = 'class/thermal/thermal_zone0/linked_temp';
    const linkedPath = path.join(root, linked);
    fs.symlinkSync(backing, linkedPath);
    writeSensor(linked, '69000');
    assert.equal(fs.lstatSync(linkedPath).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(backing, 'utf8'), '69000');
    assert.equal(fs.statSync(backing).mode & 0o777, 0o600);
    assert.deepEqual(
      fs.readdirSync(root).filter((name) => name.startsWith('.sensor-update-')),
      [],
    );

    const read = thermal.createWorkerThermalReader(sources);
    assert.equal(read().state, 'ok');
    writeSensor(cpu, '');
    assert.equal(read().state, 'unmeasurable', 'intentional empty sensor must still fail closed');
    remove(cpu);
    assert.equal(read().state, 'unmeasurable', 'intentional missing sensor must still fail closed');

    const blockedDir = path.join(root, 'blocked-target');
    fs.mkdirSync(blockedDir, {recursive: true});
    assert.throws(() => writeSensorFileAtomically(blockedDir, '60000'));
    assert.deepEqual(
      fs.readdirSync(root).filter((name) => name.startsWith('.sensor-update-')),
      [],
      'failed atomic rename must clean up its temporary file',
    );
  });

test('classified gate refuses empty or partial native telemetry even with nested skip', (t) => {
  const {sources, reservationOptions, remove, cpu, disk} = fixture(t);
  const calls = [];
  const lines = [];
  const run = (env) => runClassifiedTestFiles([FILE], {
    env, reservationOptions, thermalSources: sources, write: (line) => lines.push(line),
    spawn: (bin, argv, options) => {
      calls.push(options.env);
      return {status: 0};
    },
  });
  assert.equal(run(WORKER), 0);
  assert.equal(calls[0].LAGRANGE_DISPATCH_GATE_THERMAL, 'worker-native');
  remove(cpu);
  assert.equal(run(WORKER), thermal.THERMAL_REFUSAL_EXIT);
  disk(0);
  assert.equal(run(WORKER), thermal.THERMAL_REFUSAL_EXIT);
  assert.equal(calls.length, 1);
  assert.ok(lines.some((line) => thermal.THERMAL_REFUSAL_LINE.test(line)));
  remove('class/hwmon');
  assert.equal(run({}), 0, 'unmeasurable nonworker');
  assert.equal(calls.length, 2);
});

test('each worker claim checks native sensors inside the periodic interval', async (t) => {
  const {sources, cpu, remove, reservationOptions} = fixture(t);
  const gate = dispatchGateFromEnv(WORKER, {thermalSources: sources,
    reservationOptions, write() {}, now: () => 1});
  const calls = [];
  const result = await runContinuousQueue(['a', 'b', 'c'], {
    jobs: 1, dispatchGate: gate, runFile: async (file) => {
      calls.push(file);
      remove(cpu);
      return {file, status: 1};
    },
  });
  assert.deepEqual(calls, ['a']);
  assert.deepEqual(result.results, [{file: 'a', status: 1}]);
  assert.deepEqual(result.notRun, ['b', 'c']);
  assert.equal(result.refusal.status, thermal.THERMAL_REFUSAL_EXIT);
});

test('SSH launch guards both graph production and worker and cannot place Docker', () => {
  const script = placementScript([FILE]);
  const launches = script.split('\n').filter((s) => s.includes('setsid nice'));
  assert.equal(launches.length, 4);
  for (const line of launches) {
    assert.match(line, /--pid --fork --mount-proc --kill-child=KILL node .*placement-worker/u);
    assert.match(line, /8>&- 9>&-/u);
  }
  assert.equal(launches.filter((line) => line.includes('--metadata')).length, 2);
  assert.match(script, /thermal: thermal-headroom-exhausted - worker containment unavailable/u);
  const costs = [{file: FILE, requires: ['docker'], ms: 1000, jobs: 1}];
  const capability = {dockerReachable: true};
  const hosts = [{name: 'controller', speed: 10, controller: true, capability},
    {name: 'spare', speed: 1, sshTarget: 'unused', capability}];
  const placed = placeTestFiles(costs, hosts, {setupMs: 0});
  assert.equal(placed.find((s) => s.files.includes(FILE)).machine.name, 'controller');
});

test('a supervisor without a private PID namespace refuses before launching', () => {
  const result = spawnSync(process.execPath, ['scripts/lab/placement-worker.js',
    '-e', 'throw Error("uncontained command")'], {encoding: 'utf8'});
  assert.equal(result.status, thermal.THERMAL_REFUSAL_EXIT);
  assert.match(result.stdout.trim(), thermal.THERMAL_REFUSAL_LINE);
});

function procState(pid) {
  try {
    return fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(' ')[2];
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function live(pid) {
  const state = procState(pid);
  return state !== null && state !== 'Z';
}

function children(pid) {
  return fs.readFileSync('/proc/' + pid + '/task/' + pid + '/children', 'utf8')
    .trim().split(' ').filter(Boolean).map(Number);
}

function triggerStopCase(stop, child, cpu, writeSensor, remove) {
  if (stop === 'interrupted') process.kill(-child.pid, 'SIGTERM');
  else if (stop === 'lost') remove(cpu);
  else writeSensor(cpu, stop === 'hold-timeout' ? '75000' : '88000');
}

function assertStopCaseOutcome(stop, status, log) {
  assert.equal(status, stop === 'interrupted' ? 143 : thermal.THERMAL_REFUSAL_EXIT, log);
  if (stop !== 'interrupted') {
    assert.ok(log.split('\n').some((line) => thermal.THERMAL_REFUSAL_LINE.test(line)), log);
  }
  if (stop === 'hold-timeout') {
    assert.match(log, /thermal: watchdog hold - CPU package 75C >= 75C \(pausing until <= 68C\)/u);
    assert.match(log, /max thermal hold exceeded/u);
  }
}

function buildSuperviseCommand(runner, root, options) {
  return 'import {supervisePlacement} from "./scripts/lab/placement-worker.js";' +
    'import {createWorkerThermalReader} from "./scripts/checks/wait-for-thermal-headroom.js";' +
    'supervisePlacement(["-e",' + JSON.stringify(runner) + '],{' + options +
    ',read:createWorkerThermalReader({sysRoot:' + JSON.stringify(root) + '})});';
}

function spawnPrivateWorker(t, root, command, timeoutMs = 7000) {
  const child = spawn('/usr/bin/unshare', ['--user', '--map-current-user', '--pid', '--fork',
    '--mount-proc', '--kill-child=KILL', process.execPath, '--input-type=module', '-e', command],
  {detached: true, env: {...process.env, ...WORKER, LAB_LOCK_DIR: root}, stdio: ['ignore', 'pipe', 'pipe']});
  const result = once(child, 'close');
  let log = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (data) => {
      log += data;
    });
  }
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  const timeout = setTimeout(kill, timeoutMs);
  t.after(() => {
    clearTimeout(timeout);
    kill();
  });
  return {child, result, getLog: () => log};
}

async function waitForReadyFile(child, ready, expectedSize, pollMs) {
  for (let i = 0; i < 200 && child.exitCode === null; i += 1) {
    if (fs.existsSync(ready) && fs.statSync(ready).size === expectedSize) break;
    await delay(pollMs);
  }
}

// A blocked runner and two signal-resistant descendants, one in another
// session. Never signal a PID reported by a test child. The only kill target
// here is the test's own unshare leader while still owned by ChildProcess.
for (const stop of ['hold-timeout', 'critical', 'lost', 'interrupted']) {
  test('private worker closes the entire sleeping tree on ' + stop, async (t) => {
    const {root, cpu, writeSensor, remove} = fixture(t);
    const ready = path.join(root, 'ready');
    const sleeper = 'process.on("SIGTERM",()=>{});require("node:fs").appendFileSync(' +
      JSON.stringify(ready) + ',"x");setTimeout(()=>{},12000)';
    const runner = 'for(const detached of [true,false])require("node:child_process").spawn(' +
      'process.execPath,["-e",' + JSON.stringify(sleeper) + '],{stdio:"ignore",detached});' +
      'setTimeout(()=>{},12000)';
    const maxHoldOption = stop === 'hold-timeout' ? ',maxHoldMs:120' : '';
    const command = buildSuperviseCommand(runner, root, 'intervalMs:30' + maxHoldOption);
    const {child, result, getLog} = spawnPrivateWorker(t, root, command);
    await waitForReadyFile(child, ready, 2, 20);
    assert.ok(fs.existsSync(ready) && fs.statSync(ready).size === 2, getLog());
    const [init] = children(child.pid);
    const [reaper] = children(init);
    const [parent] = children(reaper);
    const sleepers = children(parent);
    assert.equal(sleepers.length, 2);
    assert.ok(sleepers.every(live));
    triggerStopCase(stop, child, cpu, writeSensor, remove);
    const [status] = await result;
    assertStopCaseOutcome(stop, status, getLog());
    assert.ok([init, reaper, parent, ...sleepers].every((pid) => !live(pid)));
  });
}

test('private worker pauses namespace descendants on 75C hold, respects 68C hysteresis, and resumes cleanly',
  async (t) => {
    const {root, cpu, write, writeSensor} = fixture(t);
    const ready = path.join(root, 'ready');
    const proceed = path.join(root, 'proceed');
    const done = path.join(root, 'done');
    const sleeper = 'require("node:fs").appendFileSync(' + JSON.stringify(ready) + ',"x");' +
      'const wait=()=>{if(require("node:fs").existsSync(' + JSON.stringify(proceed) +
      ')){require("node:fs").appendFileSync(' + JSON.stringify(done) + ',"d");process.exit(0);}' +
      'setTimeout(wait,15);};wait();';
    const runner = 'const cp=require("node:child_process");' +
      'const kids=[true,false].map(detached=>cp.spawn(process.execPath,["-e",' +
      JSON.stringify(sleeper) + '],{stdio:"ignore",detached}));' +
      'let left=kids.length;for(const k of kids)k.on("close",()=>{if(--left===0)process.exit(0);});';
    const command = buildSuperviseCommand(runner, root, 'intervalMs:25,maxHoldMs:5000');
    const {child, result, getLog} = spawnPrivateWorker(t, root, command);
    await waitForReadyFile(child, ready, 2, 15);
    assert.ok(fs.existsSync(ready) && fs.statSync(ready).size === 2, getLog());
    const [init] = children(child.pid);
    const [reaper] = children(init);
    const [parent] = children(reaper);
    const sleepers = children(parent);
    assert.equal(sleepers.length, 2);
    const sampleStopped = () => [reaper, parent, ...sleepers]
      .map((pid) => ({pid, state: procState(pid)}));
    const formatStopDiagnostic = (label, sampled) => {
      const states = sampled.map(({pid, state}) => `${pid}:${String(state)}`).join(',');
      const childStatus = `exitCode=${String(child.exitCode)} signalCode=${String(child.signalCode)}`;
      return `${label} (states=[${states}] child=[${childStatus}] log=${JSON.stringify(getLog())})`;
    };
    writeSensor(cpu, '75000');
    for (let i = 0; i < 100; i += 1) {
      if (sampleStopped().every(({state}) => state === 'T')) break;
      await delay(15);
    }
    const sampled75 = sampleStopped();
    assert.ok(sampled75.every(({state}) => state === 'T'),
      formatStopDiagnostic('75C hold must SIGSTOP subreaper, parent and detached descendants', sampled75));
    assert.match(getLog(), /thermal: watchdog hold - CPU package 75C >= 75C \(pausing until <= 68C\)/u);
    writeSensor(cpu, '70000');
    await delay(80);
    const sampled70 = sampleStopped();
    assert.ok(sampled70.every(({state}) => state === 'T'),
      formatStopDiagnostic('70C stays paused above the 68C hysteresis resume threshold', sampled70));
    write('proceed', 'go');
    writeSensor(cpu, '68000');
    const [status] = await result;
    assert.equal(status, 0, getLog());
    assert.match(getLog(), /thermal: watchdog cooled - resuming/u);
    assert.equal(fs.readFileSync(done, 'utf8'), 'dd');
  });

test('private worker waits out an initial 75C hold before spawning child, then launches once cooled',
  async (t) => {
    const {root, cpu, writeSensor} = fixture(t);
    const started = path.join(root, 'started');
    writeSensor(cpu, '76000');
    const runner = 'require("node:fs").writeFileSync(' + JSON.stringify(started) + ',"yes");';
    const command = buildSuperviseCommand(runner, root, 'intervalMs:25,maxHoldMs:5000');
    const {result, getLog} = spawnPrivateWorker(t, root, command, 5000);
    for (let i = 0; i < 100 && !getLog().includes('watchdog hold'); i += 1) await delay(15);
    assert.match(getLog(), /thermal: watchdog hold - CPU package 76C >= 75C/u);
    assert.equal(fs.existsSync(started), false, 'child must not spawn while hot');
    writeSensor(cpu, '67000');
    const [status] = await result;
    assert.equal(status, 0, getLog());
    assert.match(getLog(), /thermal: watchdog cooled - resuming/u);
    assert.equal(fs.readFileSync(started, 'utf8'), 'yes');
  });

test('explicit paced-unmeasurable mode admits sensorless WSL2 hosts while strict-native and critical heat still fail closed',
  async (t) => {
    const {root, cpu, writeSensor, remove} = fixture(t);
    remove(cpu);
    const ran = path.join(root, 'ran');
    const runner = 'require("node:fs").writeFileSync(' + JSON.stringify(ran) + ',"ok");';
    const command = buildSuperviseCommand(runner, root, 'intervalMs:25');
    const invoke = (extraEnv = {}) => spawnSync('/usr/bin/unshare', [
      '--user', '--map-current-user', '--pid', '--fork', '--mount-proc', '--kill-child=KILL',
      process.execPath, '--input-type=module', '-e', command,
    ], {
      env: {...process.env, ...WORKER, LAB_LOCK_DIR: root, ...extraEnv},
      encoding: 'utf8',
      timeout: 5000,
    });
    const strictRefusal = invoke();
    assert.equal(strictRefusal.status, thermal.THERMAL_REFUSAL_EXIT, strictRefusal.stderr);
    assert.match(strictRefusal.stdout.trim(), thermal.THERMAL_REFUSAL_LINE);
    assert.equal(fs.existsSync(ran), false, 'strict-native must refuse sensorless hosts');

    const invalidMode = invoke({[WORKER_THERMAL_MODE_ENV]: 'unsafe-fallback'});
    assert.equal(invalidMode.status, thermal.THERMAL_REFUSAL_EXIT, invalidMode.stderr);
    assert.match(invalidMode.stdout, /invalid LAGRANGE_WORKER_THERMAL_MODE/u);
    assert.equal(fs.existsSync(ran), false, 'invalid mode must fail closed');

    const paced = invoke({[WORKER_THERMAL_MODE_ENV]: WORKER_THERMAL_MODE.PACED_UNMEASURABLE});
    assert.equal(paced.status, 0, paced.stdout + paced.stderr);
    assert.equal(fs.readFileSync(ran, 'utf8'), 'ok');

    // If native sensors DO answer on a paced-unmeasurable host, critical heat still aborts.
    fs.unlinkSync(ran);
    writeSensor(cpu, '88000');
    const hotPaced = invoke({[WORKER_THERMAL_MODE_ENV]: WORKER_THERMAL_MODE.PACED_UNMEASURABLE});
    assert.equal(hotPaced.status, thermal.THERMAL_REFUSAL_EXIT, hotPaced.stderr);
    assert.match(hotPaced.stdout, /thermal: thermal-headroom-exhausted - CPU package 88C/u);
    assert.equal(fs.existsSync(ran), false);
  });

test('between-claim worker admission cools out 75C hold to <=68C and still fails closed on timeout or strict unmeasurable',
  async (t) => {
    const {sources, cpu, writeSensor, remove, reservationOptions} = fixture(t);
    const lines = [];
    let polls = 0;
    const gate = dispatchGateFromEnv(WORKER, {
      thermalSources: sources,
      reservationOptions,
      write: (line) => lines.push(line),
      workerPollMs: 10,
      workerMaxHoldMs: 5000,
      thermalSleep: async () => {
        polls += 1;
        if (polls === 1) writeSensor(cpu, '70000');
        else writeSensor(cpu, '68000');
      },
    });
    const ran = [];
    const cooled = await runContinuousQueue(['a', 'b', 'c'], {
      jobs: 1,
      dispatchGate: gate,
      runFile: async (file) => {
        ran.push(file);
        if (file === 'a') writeSensor(cpu, '75000');
        return {file, ok: true};
      },
    });
    assert.deepEqual(ran, ['a', 'b', 'c']);
    assert.equal(cooled.refusal, null);
    assert.equal(polls, 2, 'must stay held at 70C until <= 68C hysteresis');
    assert.ok(lines.some((line) => line.includes('thermal: watchdog hold - CPU package 75C')));
    assert.ok(lines.some((line) => line.includes('thermal: watchdog cooled - resuming')));

    // Bounded cooldown expiry fails closed with exit 75.
    writeSensor(cpu, '76000');
    let clock = 1000;
    const expiredGate = dispatchGateFromEnv(WORKER, {
      thermalSources: sources,
      reservationOptions,
      write() {},
      now: () => clock,
      workerPollMs: 50,
      workerMaxHoldMs: 100,
      thermalSleep: async (ms) => {
        clock += ms;
      },
    });
    const timedOut = await runContinuousQueue(['a', 'b'], {
      jobs: 1,
      dispatchGate: expiredGate,
      runFile: async (file) => ({file, ok: true}),
    });
    assert.equal(timedOut.refusal.status, thermal.THERMAL_REFUSAL_EXIT);
    assert.deepEqual(timedOut.notRun, ['a', 'b']);

    // Explicit paced-unmeasurable admits sensorless claims; strict-native refuses.
    remove(cpu);
    const pacedGate = dispatchGateFromEnv({
      ...WORKER,
      [WORKER_THERMAL_MODE_ENV]: WORKER_THERMAL_MODE.PACED_UNMEASURABLE,
    }, {thermalSources: sources, reservationOptions, write() {}});
    const pacedResult = await runContinuousQueue(['a', 'b'], {
      jobs: 1,
      dispatchGate: pacedGate,
      runFile: async (file) => ({file, ok: true}),
    });
    assert.equal(pacedResult.refusal, null);
    assert.equal(pacedResult.results.length, 2);

    // Placement script forwards paced-unmeasurable mode and cap=1 only when declared.
    const script = placementScript([FILE]);
    assert.match(script, /thermal_mode="\$\{15:-\}"/u);
    assert.match(script, /if \[ "\$thermal_mode" = "paced-unmeasurable" \]; then export LAGRANGE_WORKER_THERMAL_MODE="\$thermal_mode"; else unset LAGRANGE_WORKER_THERMAL_MODE; fi/u);
    assert.match(script, /if \[ "\$thermal_mode" = "paced-unmeasurable" \]; then export LAGRANGE_LANE_JOBS_CAP=1; fi/u);
    const costs = Array.from({length: 20}, (_, index) => ({
      file: `test/u${index}.test.js`, ms: 20000, jobs: 4,
    }));
    const placed = placeTestFiles(costs, [
      {name: 'measured', speed: 1, cores: 12, memKiB: 16 * 1024 * 1024,
        capability: {thermal: thermal.THERMAL_SOURCE.MEASURED}},
      {name: 'wsl', speed: 1, cores: 12, memKiB: 16 * 1024 * 1024,
        capability: {thermal: thermal.THERMAL_SOURCE.UNMEASURABLE}},
    ], {setupMs: 0});
    const measuredCount = placed.find((s) => s.machine.name === 'measured').files.length;
    const wslCount = placed.find((s) => s.machine.name === 'wsl').files.length;
    assert.ok(measuredCount > wslCount && wslCount > 0,
      `measured (cap 2) should take more than paced unmeasurable (cap 1): ${measuredCount} vs ${wslCount}`);
  });

test('actual generated shell protects graph and runner before invoking their programs', (t) => {
  const {root, cpu, write, writeSensor, remove} = fixture(t);
  const script = placementScript([FILE]);
  const start = script.indexOf('if [ ! -r scripts/lab/placement-worker.js');
  const end = script.indexOf('  stale="', start);
  assert.ok(start >= 0 && end > start);
  const preparation = script.slice(start, end) + 'fi\n';
  const launch = script.slice(script.lastIndexOf('if command -v ionice'),
    script.lastIndexOf('wait "$pid"; status=$?')) + 'wait "$pid"\n';
  const call = (shell) => spawnSync('sh', ['-c', 'list=files\n' + shell],
    {cwd: root, env: {...process.env, ...WORKER, LAB_LOCK_DIR: root}, encoding: 'utf8', timeout: 5000});
  write('files', FILE);
  write('package.json', '{"type":"module"}');
  const producer = 'scripts/generate-global-owner-debt-inventory.js';
  write(producer, 'import fs from "node:fs";fs.writeFileSync("prepared","yes");');
  assert.equal(call(preparation).status, thermal.THERMAL_REFUSAL_EXIT, 'no supervisor');
  const supervisor = new URL('../../scripts/lab/placement-worker.js', import.meta.url);
  const subreaper = new URL('../../scripts/lab/placement-subreaper.py', import.meta.url);
  const sensors = new URL('../../scripts/checks/wait-for-thermal-headroom.js', import.meta.url);
  write('scripts/lab/placement-worker.js', 'import {supervisePlacement} from "' +
    supervisor.href + '";import {createWorkerThermalReader} from "' + sensors.href + '";' +
    'supervisePlacement(process.argv.slice(2),{read:createWorkerThermalReader({sysRoot:"."})});');
  const noSubreaper = call(preparation);
  assert.equal(noSubreaper.status, thermal.THERMAL_REFUSAL_EXIT, 'no subreaper');
  assert.match(noSubreaper.stdout.trim(), /worker containment unavailable/u);
  write('scripts/lab/placement-subreaper.py', fs.readFileSync(subreaper, 'utf8'));
  write('scripts/run-classified-test-files.js', 'import fs from "node:fs";' +
    'console.log(fs.readFileSync(0,"utf8"),process.env.LAGRANGE_DISPATCH_GATE_THERMAL);' +
    'process.exitCode=7;');
  writeSensor(cpu, '88000');
  const hot = call(preparation);
  assert.equal(hot.status, thermal.THERMAL_REFUSAL_EXIT, hot.stderr);
  assert.match(hot.stdout.trim(), thermal.THERMAL_REFUSAL_LINE);
  assert.match(hot.stdout.trim(), /88C/u);
  assert.equal(fs.existsSync(path.join(root, 'prepared')), false);
  writeSensor(cpu, '50000');
  assert.equal(call(preparation).status, 0);
  assert.equal(fs.existsSync(path.join(root, 'prepared')), true);
  const red = call(launch);
  assert.equal(red.status, 7, red.stderr);
  assert.ok(red.stdout.includes(FILE + ' worker-native'));
  const holder = acquireExclusiveControllerLease({
    env: {LAB_LOCK_DIR: root}, kind: CONTROLLER_RESERVATION_KIND.LOCAL_TESTS,
    purpose: 'host fixture', registerSignalHandlers: false, maxWaitMs: 0,
  });
  try {
    const blocked = call(launch);
    assert.equal(blocked.status, 75);
    assert.match(blocked.stdout, /controller-reservation-active/u);
    assert.ok(fs.existsSync(holder.leasePath) && fs.existsSync(holder.lockPath));
  } finally {
    holder.release();
  }
  remove(cpu);
  const lost = call(launch);
  assert.equal(lost.status, thermal.THERMAL_REFUSAL_EXIT, lost.stderr);
  assert.match(lost.stdout, /thermal: thermal-headroom-exhausted/u);
  assert.ok(!lost.stdout.includes(FILE));
});

test('sensor loss keeps the red verdict and blocks uncertain transfers', async () => {
  const files = Array.from({length: 12}, (_, i) => 'test/f' + i + '.test.js');
  let assigned;
  const local = [];
  const lines = [];
  const status = await runPlacedTestFiles(files, {
    env: {}, write: (line) => lines.push(line),
    planCosts: () => files.map((file) => ({file, ms: 120000, jobs: 1, lane: 'ordinary'})),
    commitAt: () => 'a'.repeat(40), checkBase: () => null, lastGreen: () => false,
    discover: async () => ({machines: [{name: 'cold', speed: 1}]}),
    runRemote: ({files: placed}) => {
      assigned = placed;
      const log = 'ok ' + placed[0] + ' (1 assertions, 5ms)\nnot ok ' +
        placed[1] + ' (1 assertions, 5ms)\nthermal: thermal-headroom-exhausted - lost CPU\n';
      return {done: Promise.resolve({status: 75, log})};
    },
    runLocal: (planned) => {
      local.push(planned);
      return planned.includes(assigned[1]) ? 9 : 0;
    },
  });
  assert.equal(status, 1, 'the remote failure is final');
  assert.ok(assigned.length > 2);
  assert.ok(!lines.includes('placement: host-thermal-unfit cold'), 'sensor loss is not heat');
  assert.ok(!local.flat().includes(assigned[0]));
  assert.deepEqual(local.slice(1), []);
});

test('the actual SSH stop trap interrupts namespace init before handlers exist', async (t) => {
  const {root, write} = fixture(t);
  const script = placementScript([FILE]);
  const stop = script.slice(script.indexOf('stop() {'), script.indexOf('trap stop HUP INT TERM'));
  const launch = script.slice(script.lastIndexOf('cancelled=""; trap "cancelled=1"'),
    script.lastIndexOf('wait "$pid"; status=$?'));
  assert.ok(stop.includes('kill -s KILL') && launch.includes('pid=$!; trap stop'));
  write('files', FILE);
  write('scripts/lab/placement-worker.js',
    'const fs=require("node:fs");fs.writeFileSync("ready","yes");' +
    'setTimeout(()=>fs.writeFileSync("ran","yes"),800);');
  const shell = spawn('sh', ['-c', stop + '\ncontained=1; list=files\n' +
    launch + 'wait "$pid"\n'], {cwd: root, stdio: 'ignore'});
  const done = once(shell, 'close');
  t.after(() => shell.kill('SIGTERM'));
  for (let i = 0; i < 250 && !fs.existsSync(path.join(root, 'ready')); i += 1) {
    await delay(10);
  }
  assert.ok(fs.existsSync(path.join(root, 'ready')));
  shell.kill('SIGTERM');
  const [status] = await done;
  assert.equal(status, 143);
  assert.ok(!fs.existsSync(path.join(root, 'ran')));
});


test('a late host reservation is read-only from private worker PIDs', (t) => {
  const {root} = fixture(t);
  const host = {env: {LAB_LOCK_DIR: root}, kind: CONTROLLER_RESERVATION_KIND.LOCAL_TESTS,
    purpose: 'host owner', maxWaitMs: 0, registerSignalHandlers: false};
  fs.symlinkSync(root, path.join(root, 'alias'));
  const worker = {...host, env: workerReservationEnvironment(host.env),
    dir: path.join(root, 'alias', 'controller-reservations'),
    inspectPid: () => ({alive: false})};
  assert.equal(activeForeignReservation(worker), null);
  assert.throws(() => acquireControllerReservation(worker), /outside worker PID namespace/u);
  const holder = acquireExclusiveControllerLease(host);
  t.after(() => holder.release());
  fs.symlinkSync(path.dirname(holder.leasePath), path.join(root, 'direct'));
  assert.ok(activeForeignReservation({...worker, dir: path.join(root, 'direct')}));
  assert.ok(activeForeignReservation(worker));
  assert.equal(acquireExclusiveControllerLease(worker).outcome, 'reservation-refused');
  assert.throws(() => acquireControllerReservation(worker), /outside worker PID namespace/u);
  assert.ok(fs.existsSync(holder.leasePath) && fs.existsSync(holder.lockPath));
  assert.equal(activeForeignReservation(host).purpose, host.purpose);
});

test('each block controller needs its own stable native sensor association', (t) => {
  const {root, disk, sources, write} = fixture(t);
  const first = disk(0);
  const second = disk(1);
  const bind = (sensor, controller) => {
    const target = path.join(root, sensor, 'device');
    fs.unlinkSync(target);
    fs.symlinkSync(path.join(root, 'devices', 'nvme', controller), target);
  };
  const read = thermal.createWorkerThermalReader(sources);
  assert.equal(read().state, 'ok');
  bind(first, 'nvme1');
  assert.equal(thermal.createWorkerThermalReader(sources)().state, 'unmeasurable',
    'two sensors on controller 1 cannot cover controller 0');
  bind(second, 'nvme0');
  assert.equal(read().state, 'unmeasurable', 'same controller set with reassigned channels');
  write('devices/nvme/nvme2/nvme2n1/size', '40');
  fs.symlinkSync(path.join(root, 'devices/nvme/nvme2/nvme2n1'), path.join(root, 'block/nvme2n1'));
  assert.equal(thermal.createWorkerThermalReader(sources)().state, 'unmeasurable');
});

test('each retry requires fresh admission before it moves the retained failure', async (t) => {
  const {root, sources, cpu, write, writeSensor} = fixture(t);
  const env = {...WORKER, [RETRY_FAILED_ONCE_ENV]: RETRY_FAILED_ONCE_ENABLED,
    LAGRANGE_DISPATCH_REFUSAL_FILE: path.join(root, 'refusal')};
  const lines = [];
  const dispatchGate = dispatchGateFromEnv(env, {thermalSources: sources,
    write: (line) => lines.push(line)});
  const first = {file: 'a', ok: false, signal: 'SIGTERM', reasons: ['ended by SIGTERM']};
  const second = {file: 'b', ok: false, signal: 'SIGTERM', reasons: ['ended by SIGTERM'],
    outputFile: path.join(root, 'red.tap'), stderrFile: path.join(root, 'red.tap.stderr')};
  write('red.tap', 'original failure');
  write('red.tap.stderr', 'original stderr');
  const called = [];
  const status = await retryFailedOnce({failed: 2, results: [first, second]}, {dispatchGate}, {
    env, write: (line) => lines.push(line), runFile: async (file) => {
      called.push(file);
      writeSensor(cpu, '88000');
      return {file, ok: true};
    },
  });
  assert.equal(status, thermal.THERMAL_REFUSAL_EXIT);
  assert.deepEqual(called, ['a']);
  assert.ok(lines.includes('# retried-once pass a\n'));
  assert.ok(!lines.includes('# retried-once pass b\n'));
  assert.equal(fs.readFileSync(second.outputFile, 'utf8'), 'original failure');
  assert.equal(fs.readFileSync(second.stderrFile, 'utf8'), 'original stderr');
  assert.equal(fs.readFileSync(env.LAGRANGE_DISPATCH_REFUSAL_FILE, 'utf8').trim(),
    thermal.THERMAL_REFUSAL);
});

test('two workers awaiting native admission cannot claim past the last file', async (t) => {
  const {sources} = fixture(t);
  const gate = dispatchGateFromEnv(WORKER, {thermalSources: sources, write() {}});
  const files = ['a', 'b', 'c'];
  const started = [];
  const settled = [];
  const queue = await runContinuousQueue(files, {
    jobs: 2, dispatchGate: gate, onSettled: (result) => settled.push(result.file),
    runFile: async (file) => {
      started.push(file);
      return {file, ok: true};
    },
  });
  assert.deepEqual(started, files);
  assert.deepEqual(settled, files);
  assert.deepEqual(queue.results, files.map((file) => ({file, ok: true})));
  assert.deepEqual(queue.notRun, []);
  assert.equal(queue.refusal, null);
});

test('a hot claim invalidates active siblings before they can report a result', async (t) => {
  const {sources, cpu, writeSensor} = fixture(t);
  const gate = dispatchGateFromEnv(WORKER, {thermalSources: sources, write() {}});
  const settled = [];
  const started = [];
  const queue = await runContinuousQueue(['a', 'b', 'c'], {
    dispatchGate: gate, jobs: 2, onSettled: (r) => settled.push(r.file),
    runFile: async (file) => {
      started.push(file);
      if (file === 'a') {
        await delay(5);
        writeSensor(cpu, '88000');
      } else await delay(70);
      return {file, ok: true};
    },
  });
  assert.deepEqual(started, ['a', 'b']);
  assert.deepEqual(queue.results, [{file: 'a', ok: true}]);
  assert.deepEqual(queue.notRun, ['b', 'c']);
  assert.equal(queue.refusal.status, 75);
  await delay(100);
  assert.deepEqual(settled, ['a'], 'no late green from a cancelled sibling');
});

// Keep the sampled stage cool. Only a file claim sees the transient heat.
// Namespace init must receive that fact while the classified parent is
// blocked in spawnSync and an independently detached sibling is asleep.
test('a hot claim stops the namespace without waiting for a watchdog tick', async (t) => {
  const {root, write} = fixture(t);
  const source = (name) => JSON.stringify(new URL('../../scripts/' + name + '.js',
    import.meta.url).href);
  const at = (name) => JSON.stringify(path.join(root, name));
  const lane = `
    import {spawn} from 'node:child_process';
    import fs from 'node:fs';
    import {setTimeout as delay} from 'node:timers/promises';
    import {dispatchGateFromEnv,runContinuousQueue} from ${source('test-dispatch-gate')};
    const dispatchGate=dispatchGateFromEnv(process.env,{thermalSources:{sysRoot:${at('')}}});
    await runContinuousQueue(['a','b','c'],{jobs:2,dispatchGate,runFile:async file=>{
      if(file==='a'){
        while(!fs.existsSync(${at('release')})) await delay(10);
        const tmp=${at('class/thermal/thermal_zone0/.sensor-update-lane.tmp')};
        try {
          fs.writeFileSync(tmp,'88000');
          fs.renameSync(tmp,${at('class/thermal/thermal_zone0/temp')});
        } catch (error) {
          fs.rmSync(tmp,{force:true});
          throw error;
        }
        return {file,ok:true};
      }
      spawn(process.execPath,['-e',${JSON.stringify(
    'require("node:fs").writeFileSync(' + at('ready') + ',"ready");setTimeout(()=>{},12000)')}],
        {detached:true,stdio:'ignore'});
      await delay(12000);
      return {file,ok:true};
    }});
    await delay(12000);
  `;
  write('lane.mjs', lane);
  const runner = `
    import {spawnSync} from 'node:child_process';
    import {runClassifiedTestFiles} from ${source('run-classified-test-files')};
    process.exitCode=runClassifiedTestFiles([${JSON.stringify(FILE)}],{
      thermalSources:{sysRoot:${at('')}},
      spawn:(node,argv,options)=>spawnSync(node,[${at('lane.mjs')}],options)});
  `;
  write('runner.mjs', runner);
  const command = `
    import {supervisePlacement} from ${source('lab/placement-worker')};
    supervisePlacement([${at('runner.mjs')}],{
      intervalMs:60000,read:()=>({state:'ok',cpuCelsius:52})});
  `;
  const {child, result, getLog} = spawnPrivateWorker(t, root, command, 6500);
  for (let i = 0; i < 250 && child.exitCode === null; i += 1) {
    if (fs.existsSync(path.join(root, 'ready'))) break;
    await delay(15);
  }
  assert.ok(fs.existsSync(path.join(root, 'ready')), getLog());
  const [init] = children(child.pid);
  const [reaper] = children(init);
  const [classified] = children(reaper);
  const [active] = children(classified);
  const [sleeper] = children(active);
  assert.ok(sleeper && live(sleeper), getLog());
  write('release', 'release');
  const [status] = await result;
  assert.equal(status, thermal.THERMAL_REFUSAL_EXIT, getLog());
  assert.match(getLog(), /^thermal: thermal-headroom-exhausted - CPU package 88C/mu);
  assert.ok([init, reaper, classified, active, sleeper].every((pid) => !live(pid)));
});

test('private worker PID-2 subreaper reaps orphaned detached grandchildren so process-group probes reach ESRCH',
  async (t) => {
    const {root} = fixture(t);
    const orphanPidFile = path.join(root, 'orphan.pid');
    const verifiedFile = path.join(root, 'reaped.txt');
    const runner = `
      const cp = require('node:child_process');
      const fs = require('node:fs');
      const middle = cp.spawn(process.execPath, ['-e', ${JSON.stringify(`
        const cp = require('node:child_process');
        const fs = require('node:fs');
        const orphan = cp.spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 60)'], {
          detached: true, stdio: 'ignore',
        });
        fs.writeFileSync(${JSON.stringify(orphanPidFile)}, String(orphan.pid));
        orphan.unref();
        process.exit(0);
      `)}], {stdio: 'ignore'});
      middle.on('close', () => {
        const deadline = Date.now() + 3000;
        const poll = () => {
          if (!fs.existsSync(${JSON.stringify(orphanPidFile)})) return setTimeout(poll, 20);
          const pid = Number(fs.readFileSync(${JSON.stringify(orphanPidFile)}, 'utf8').trim());
          try {
            process.kill(-pid, 0);
            if (Date.now() > deadline) process.exit(2);
            setTimeout(poll, 20);
          } catch (error) {
            if (error.code === 'ESRCH') {
              fs.writeFileSync(${JSON.stringify(verifiedFile)}, 'reaped');
              process.exit(0);
            }
            process.exit(3);
          }
        };
        setTimeout(poll, 90);
      });
    `;
    const command = buildSuperviseCommand(runner, root, 'intervalMs:100,maxHoldMs:5000');
    const {result, getLog} = spawnPrivateWorker(t, root, command, 6000);
    const [status] = await result;
    assert.equal(status, 0, 'orphaned grandchild must be reaped to ESRCH, not left as zombie: ' + getLog());
    assert.equal(fs.readFileSync(verifiedFile, 'utf8'), 'reaped');
  });

test('private worker PID-2 subreaper preserves fatal SIGKILL as exit 137 rather than crashing with OSError',
  async (t) => {
    const {root} = fixture(t);
    const runner = 'process.kill(process.pid, "SIGKILL");';
    const command = buildSuperviseCommand(runner, root, 'intervalMs:100,maxHoldMs:5000');
    const {result, getLog} = spawnPrivateWorker(t, root, command, 5000);
    const [status] = await result;
    assert.equal(status, 137, `SIGKILL primary child must surface as 137 (128+9): ${getLog()}`);
  });
