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
import {dispatchGateFromEnv, runContinuousQueue} from '../../scripts/test-dispatch-gate.js';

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

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thermal-worker-'));
  t.after(() => fs.rmSync(root, {force: true, recursive: true}));
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
    fs.writeFileSync(path.join(root, file), value);
  };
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
    write(dir + 'temp1_input', '50000');
    return dir;
  };
  write('block/sda/size', '50');
  fs.mkdirSync(path.join(root, 'class/hwmon'), {recursive: true});
  const cpu = 'class/thermal/thermal_zone0/temp';
  write('class/thermal/thermal_zone0/type', 'x86_pkg_temp');
  write(cpu, '55000');
  return {root, write, remove, disk, cpu,
    sources: {sysRoot: root, sensors: () => null},
    reservationOptions: {dir: path.join(root, 'empty')}};
}

test('native inventory tracks the CPU and each NVMe across the run', (t) => {
  const {sources, write, remove, disk, cpu} = fixture(t);
  const read = thermal.createWorkerThermalReader(sources);
  assert.equal(read().state, 'ok', 'CPU-only Linux machine');
  const first = disk(0);
  assert.equal(read().state, 'ok', 'Composite-only device');
  const second = disk(1);
  write(second + 'temp3_label', 'Sensor 2');
  write(second + 'temp3_input', '76000');
  assert.equal(read().state, 'hold');
  write(second + 'temp3_input', '71000');
  assert.equal(read().state, 'ok');
  write(first + 'temp1_input', '65000');
  assert.equal(read().state, 'hold', 'a second device cannot hide a hot one');
  write(first + 'temp1_input', '40000');
  remove(second + 'temp3_input');
  assert.equal(read().state, 'unmeasurable', 'lost auxiliary sensor');
  assert.equal(thermal.createWorkerThermalReader(sources)().state, 'unmeasurable',
    'missing advertised auxiliary input at first admission');
  write(second + 'temp3_input', '53000');
  remove(first);
  assert.equal(read().state, 'unmeasurable', 'lost device while another reads');
  disk(0);
  for (const raw of ['48000junk', 'NaN', '0', '-273150']) {
    write(cpu, raw);
    assert.equal(read().state, 'unmeasurable', raw);
  }
  write(cpu, '43000');
  remove('block');
  assert.equal(read().state, 'unmeasurable');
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

function live(pid) {
  try {
    return fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(' ')[2] !== 'Z';
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function children(pid) {
  return fs.readFileSync('/proc/' + pid + '/task/' + pid + '/children', 'utf8')
    .trim().split(' ').filter(Boolean).map(Number);
}

// A blocked runner and two signal-resistant descendants, one in another
// session. Never signal a PID reported by a test child. The only kill target
// here is the test's own unshare leader while still owned by ChildProcess.
for (const stop of ['hold', 'critical', 'lost', 'interrupted']) {
  test('private worker closes the entire sleeping tree on ' + stop, async (t) => {
    const {root, cpu, write, remove} = fixture(t);
    const ready = path.join(root, 'ready');
    const sleeper = 'process.on("SIGTERM",()=>{});require("node:fs").appendFileSync(' +
      JSON.stringify(ready) + ',"x");setTimeout(()=>{},12000)';
    const runner = 'for(const detached of [true,false])require("node:child_process").spawn(' +
      'process.execPath,["-e",' + JSON.stringify(sleeper) + '],{stdio:"ignore",detached});' +
      'setTimeout(()=>{},12000)';
    const command = 'import {supervisePlacement} from "./scripts/lab/placement-worker.js";' +
      'import {createWorkerThermalReader} from "./scripts/checks/wait-for-thermal-headroom.js";' +
      'supervisePlacement(["-e",' + JSON.stringify(runner) + '],{intervalMs:30,' +
      'read:createWorkerThermalReader({sysRoot:' + JSON.stringify(root) + '})});';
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
    const timeout = setTimeout(kill, 7000);
    t.after(() => {
      clearTimeout(timeout); kill();
    });
    for (let i = 0; i < 200 && child.exitCode === null; i += 1) {
      if (fs.existsSync(ready) && fs.statSync(ready).size === 2) break;
      await delay(20);
    }
    assert.ok(fs.existsSync(ready) && fs.statSync(ready).size === 2, log);
    const [init] = children(child.pid);
    const [parent] = children(init);
    const sleepers = children(parent);
    assert.equal(sleepers.length, 2);
    assert.ok(sleepers.every(live));
    if (stop === 'interrupted') process.kill(-child.pid, 'SIGTERM');
    else if (stop === 'lost') remove(cpu);
    else write(cpu, stop === 'hold' ? '75000' : '88000');
    const [status] = await result;
    assert.equal(status, stop === 'interrupted' ? 143 : thermal.THERMAL_REFUSAL_EXIT, log);
    if (stop !== 'interrupted') assert.match(log.trim(), thermal.THERMAL_REFUSAL_LINE);
    assert.ok([init, parent, ...sleepers].every((pid) => !live(pid)));
  });
}

test('actual generated shell protects graph and runner before invoking their programs', (t) => {
  const {root, cpu, write, remove} = fixture(t);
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
  const sensors = new URL('../../scripts/checks/wait-for-thermal-headroom.js', import.meta.url);
  write('scripts/lab/placement-worker.js', 'import {supervisePlacement} from "' +
    supervisor.href + '";import {createWorkerThermalReader} from "' + sensors.href + '";' +
    'supervisePlacement(process.argv.slice(2),{read:createWorkerThermalReader({sysRoot:"."})});');
  write('scripts/run-classified-test-files.js', 'import fs from "node:fs";' +
    'console.log(fs.readFileSync(0,"utf8"),process.env.LAGRANGE_DISPATCH_GATE_THERMAL);' +
    'process.exitCode=7;');
  write(cpu, '88000');
  const hot = call(preparation);
  assert.equal(hot.status, thermal.THERMAL_REFUSAL_EXIT, hot.stderr);
  assert.match(hot.stdout.trim(), thermal.THERMAL_REFUSAL_LINE);
  assert.equal(fs.existsSync(path.join(root, 'prepared')), false);
  write(cpu, '50000');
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

test('thermal refusal preserves prior outcomes and routes only unfinished files', async () => {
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
  assert.equal(status, 9);
  assert.ok(assigned.length > 2);
  assert.ok(lines.includes('placement: host-thermal-unfit cold'));
  assert.ok(!local.flat().includes(assigned[0]));
  assert.deepEqual(local.slice(1), [[assigned[1]], assigned.slice(2)]);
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
  const {root, sources, cpu, write} = fixture(t);
  const env = {...WORKER, [RETRY_FAILED_ONCE_ENV]: RETRY_FAILED_ONCE_ENABLED,
    LAGRANGE_DISPATCH_REFUSAL_FILE: path.join(root, 'refusal')};
  const lines = [];
  const dispatchGate = dispatchGateFromEnv(env, {thermalSources: sources,
    write: (line) => lines.push(line)});
  const first = {file: 'a', ok: false};
  const second = {file: 'b', ok: false, outputFile: path.join(root, 'red.tap'),
    stderrFile: path.join(root, 'red.tap.stderr')};
  write('red.tap', 'original failure');
  write('red.tap.stderr', 'original stderr');
  const called = [];
  const status = await retryFailedOnce({failed: 2, results: [first, second]}, {dispatchGate}, {
    env, write: (line) => lines.push(line), runFile: async (file) => {
      called.push(file);
      write(cpu, '88000');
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

test('a hot claim invalidates active siblings before they can report a result', async (t) => {
  const {sources, cpu, write} = fixture(t);
  const gate = dispatchGateFromEnv(WORKER, {thermalSources: sources, write() {}});
  const settled = [];
  const started = [];
  const queue = await runContinuousQueue(['a', 'b', 'c'], {
    dispatchGate: gate, jobs: 2, onSettled: (r) => settled.push(r.file),
    runFile: async (file) => {
      started.push(file);
      if (file === 'a') {
        await delay(5);
        write(cpu, '88000');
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
        fs.writeFileSync(${at('class/thermal/thermal_zone0/temp')},'88000');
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
  const child = spawn('/usr/bin/unshare', ['--user', '--map-current-user', '--pid', '--fork',
    '--mount-proc', '--kill-child=KILL', process.execPath, '--input-type=module', '-e', command],
  {detached: true, env: {...process.env, ...WORKER, LAB_LOCK_DIR: root},
    stdio: ['ignore', 'pipe', 'pipe']});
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
  const timeout = setTimeout(kill, 6500);
  t.after(() => {
    clearTimeout(timeout);
    kill();
  });
  for (let i = 0; i < 250 && child.exitCode === null; i += 1) {
    if (fs.existsSync(path.join(root, 'ready'))) break;
    await delay(15);
  }
  assert.ok(fs.existsSync(path.join(root, 'ready')), log);
  const [init] = children(child.pid);
  const [classified] = children(init);
  const [active] = children(classified);
  const [sleeper] = children(active);
  assert.ok(sleeper && live(sleeper), log);
  write('release', 'release');
  const [status] = await result;
  assert.equal(status, thermal.THERMAL_REFUSAL_EXIT, log);
  assert.match(log, /^thermal: thermal-headroom-exhausted - CPU package 88C/mu);
  assert.ok([init, classified, active, sleeper].every((pid) => !live(pid)));
});
