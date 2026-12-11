// Controller heavy-job priority & reservation admission:
// protects publication and benchmark windows on the controller via PID-scoped
// leases under `${LAB_LOCK_DIR:-$HOME/.lab}/controller-reservations/`,
// auto-pruning stale/dead leases via `isLockStale`, propagating holder identity
// via `LAGRANGE_CONTROLLER_WINDOW_TOKEN`, and admitting/demoting/waiting across
// `controllerHeadroom`, `waitForLoadHeadroomSync`, and `runClassifiedTestFiles`.

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  CONTROLLER_RESERVATION_KIND,
  CONTROLLER_RESERVATION_OUTCOME,
  CONTROLLER_RESERVATION_REFUSAL,
  CONTROLLER_RESERVATION_REFUSAL_EXIT,
  CONTROLLER_WINDOW_TOKEN_ENV,
  EXCLUSIVE_LOCK_FILENAME,
  acquireControllerReservation,
  acquireExclusiveControllerLease,
  acquireExclusiveControllerLeaseAsync,
  activeForeignReservation,
  formatReservationReason,
  resolveReservationDir,
  waitForControllerReservationClear,
} from '../../scripts/lab/controller-reservation.js';
import {controllerHeadroom, planLabSplit} from '../../scripts/lab/probe.js';
import {
  LOAD_HEADROOM_OUTCOME,
  waitForLoadHeadroomSync,
} from '../../scripts/checks/wait-for-load-headroom.js';
import {runClassifiedTestFiles} from '../../scripts/run-classified-test-files.js';
import {publishExactHead} from '../../scripts/publish-head.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {failedExecutionState} from '../../scripts/checks/local-corpus-observation.js';
import {THERMAL_SOURCE} from '../../scripts/checks/wait-for-thermal-headroom.js';
import {isLockStale, isPidAlive} from '../../scripts/solve/landing-lock.js';
import {createPublishHeadRepoFixture} from './publish-head-repo-fixture.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ORDINARY_TEST = 'test/address/address-manager.test.js';
const UTF8 = 'utf8';
const BENCH_RUNNER = path.join(ROOT, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function coolThermalSources() {
  return {
    sensors: () => ({
      'coretemp-isa-0000': {'Package id 0': {temp1_input: 40}},
      'nvme-pci-0200': {'Sensor 2': {temp3_input: 50}},
    }),
  };
}

function okThermalHeadroom() {
  return {outcome: 'headroom-ok', reading: {reason: 'under the hold thresholds'}};
}

function git(cwd, args) {
  return execGit(args, {cwd, encoding: UTF8}).trim();
}

function createPublishRepo(t, hookBody) {
  const parent = makeTempDir(t, 'ctrl-res-pub-');
  return createPublishHeadRepoFixture({parent, hookBody});
}

test('acquire -> own token admitted -> foreign blocked/demoted across all 3 hooks -> release admits immediately',
  (t) => {
    const labLockDir = makeTempDir(t, 'ctrl-res-flow-');
    const foreignEnv = {LAB_LOCK_DIR: labLockDir};
    const lease = acquireControllerReservation({
      kind: CONTROLLER_RESERVATION_KIND.PUBLICATION,
      purpose: 'publish abc123456',
      sha: 'a'.repeat(40),
      expectedMinutes: 15,
      env: foreignEnv,
      registerSignalHandlers: false,
    });
    t.after(() => lease.release());

    const ownEnv = {...foreignEnv, [CONTROLLER_WINDOW_TOKEN_ENV]: lease.token};
    assert.equal(lease.record.kind, 'publication');
    assert.equal(lease.record.priority, 'high');
    assert.equal(lease.record.pid, process.pid);
    assert.equal(lease.record.sha, 'a'.repeat(40));
    assert.equal(lease.record.expectedMinutes, 15);
    assert.equal(fs.existsSync(lease.leasePath), true);
    assert.equal(path.dirname(lease.leasePath), resolveReservationDir({env: foreignEnv}));

    // 1. Direct owner query: own token never self-blocks; foreign sees active lease.
    assert.equal(activeForeignReservation({env: ownEnv}), null);
    const seen = activeForeignReservation({env: foreignEnv});
    assert.equal(seen?.token, lease.token);
    assert.equal(formatReservationReason(seen), 'reserved by publication: publish abc123456');

    // 2. Hook 1: probe.js controllerHeadroom + planLabSplit demotion to HOT.
    assert.deepEqual(
      controllerHeadroom({env: ownEnv, thermal: okThermalHeadroom, load: 1, cores: 20}),
      {fit: true, reason: null},
      'holder child with matching token keeps controller headroom',
    );
    const foreignHeadroom = controllerHeadroom({
      env: foreignEnv, thermal: okThermalHeadroom, load: 1, cores: 20,
    });
    assert.deepEqual(foreignHeadroom, {
      fit: false,
      reason: 'reserved by publication: publish abc123456',
    });
    const split = planLabSplit(
      [{resourceClass: 'ordinary', files: ['test/a.test.js', 'test/b.test.js'], jobs: 4}],
      [{name: 'tv-dator', speed: 1.4, cores: 12, memKiB: 16 * 1024 * 1024,
        avoid: [], fits: () => true}],
      {
        costs: [
          {file: 'test/a.test.js', ms: 10000, jobs: 4, lane: 'ordinary'},
          {file: 'test/b.test.js', ms: 10000, jobs: 4, lane: 'ordinary'},
        ],
        controllerHeadroom: foreignHeadroom,
      },
    );
    assert.equal(split.controller.reserve, true);
    assert.equal(split.controller.reason, 'reserved by publication: publish abc123456');
    assert.equal(
      split.assignments.filter(({machine}) => machine.controller).length,
      0,
      'reserved controller takes no lab-fittable files (demoted to HOT)',
    );

    // 3. Hook 2: waitForLoadHeadroomSync admits own token, fails closed for foreign caller.
    const ownSlept = [];
    const ownLoad = waitForLoadHeadroomSync({
      threshold: 6, maxWaitMs: 15000, pollMs: 5000,
      sample: () => 1, sleep: (ms) => ownSlept.push(ms), log: () => {}, env: ownEnv,
      checkThermal: okThermalHeadroom,
    });
    assert.equal(ownLoad.outcome, LOAD_HEADROOM_OUTCOME.CLEAR);
    assert.equal(ownLoad.reserved, false);
    assert.equal(ownLoad.waitedMs, 0);
    assert.equal(ownLoad.load, 1);
    assert.equal(ownLoad.skipped, false);
    assert.deepEqual(ownSlept, []);

    const foreignSlept = [];
    const foreignLogs = [];
    const foreignLoad = waitForLoadHeadroomSync({
      threshold: 6, maxWaitMs: 12000, pollMs: 5000,
      sample: () => 1,
      sleep: (ms) => foreignSlept.push(ms),
      log: (line) => foreignLogs.push(line),
      env: foreignEnv,
      checkThermal: okThermalHeadroom,
    });
    assert.deepEqual(foreignSlept, [5000, 5000, 2000]);
    assert.equal(foreignLoad.outcome, LOAD_HEADROOM_OUTCOME.RESERVATION_REFUSED);
    assert.equal(foreignLoad.reserved, true);
    assert.equal(foreignLoad.reservation?.token, lease.token);
    assert.equal(foreignLoad.waitedMs, 12000);
    assert.equal(foreignLoad.skipped, false);
    assert.match(foreignLogs[0],
      /waiting while controller reserved by publication: publish abc123456/u);
    assert.match(foreignLogs.at(-1),
      /controller-reservation: controller-reservation-active - still reserved by publication: publish abc123456 after 12000 ms/u);

    // LAGRANGE_SKIP_LOAD_GATE=1 never bypasses an active foreign reservation.
    const skipSlept = [];
    const skippedForeign = waitForLoadHeadroomSync({
      threshold: 6, maxWaitMs: 5000, pollMs: 5000,
      sample: () => 99, sleep: (ms) => skipSlept.push(ms), log: () => {},
      env: {...foreignEnv, LAGRANGE_SKIP_LOAD_GATE: '1'},
      checkThermal: okThermalHeadroom,
    });
    assert.equal(skippedForeign.outcome, LOAD_HEADROOM_OUTCOME.RESERVATION_REFUSED);
    assert.equal(skippedForeign.reserved, true);
    assert.deepEqual(skipSlept, [5000]);

    // 4. Hook 3: runClassifiedTestFiles admits own token, refuses foreign caller cleanly after bound.
    const ownSpawns = [];
    const ownStatus = runClassifiedTestFiles([ORDINARY_TEST], {
      root: ROOT,
      env: ownEnv,
      thermalSources: coolThermalSources(),
      write: () => {},
      spawn: (_cmd, args) => {
        ownSpawns.push(args.at(-1));
        return {status: 0};
      },
    });
    assert.equal(ownStatus, 0);
    assert.deepEqual(ownSpawns, [ORDINARY_TEST]);

    const foreignSpawns = [];
    const runnerLines = [];
    const runnerSlept = [];
    const foreignStatus = runClassifiedTestFiles([ORDINARY_TEST], {
      root: ROOT,
      env: foreignEnv,
      thermalSources: coolThermalSources(),
      reservationOptions: {maxWaitMs: 10000, pollMs: 5000, sleep: (ms) => runnerSlept.push(ms)},
      write: (text) => runnerLines.push(text),
      spawn: (_cmd, args) => {
        foreignSpawns.push(args.at(-1));
        return {status: 0};
      },
    });
    assert.equal(foreignStatus, CONTROLLER_RESERVATION_REFUSAL_EXIT);
    assert.equal(CONTROLLER_RESERVATION_REFUSAL_EXIT, 75);
    assert.deepEqual(foreignSpawns, [], 'refused batch spawns nothing');
    assert.deepEqual(runnerSlept, [5000, 5000]);
    const runnerOut = runnerLines.join('');
    assert.match(runnerOut, new RegExp(
      `controller-reservation: ${CONTROLLER_RESERVATION_REFUSAL} - still reserved by publication: publish abc123456 after 10000 ms`, 'u',
    ));
    assert.match(runnerOut, new RegExp(
      `^# ${CONTROLLER_RESERVATION_REFUSAL}: 1 file\\(s\\) not run: ${ORDINARY_TEST}$`, 'mu',
    ));

    // 5. Release -> foreign caller immediately admitted everywhere.
    lease.release();
    assert.equal(fs.existsSync(lease.leasePath), false);
    assert.equal(activeForeignReservation({env: foreignEnv}), null);
    assert.deepEqual(
      controllerHeadroom({env: foreignEnv, thermal: okThermalHeadroom, load: 1, cores: 20}),
      {fit: true, reason: null},
    );
    const afterSlept = [];
    const afterLoad = waitForLoadHeadroomSync({
      threshold: 6, maxWaitMs: 10000, pollMs: 5000,
      sample: () => 1, sleep: (ms) => afterSlept.push(ms), log: () => {}, env: foreignEnv,
      checkThermal: okThermalHeadroom,
    });
    assert.equal(afterLoad.outcome, LOAD_HEADROOM_OUTCOME.CLEAR);
    assert.equal(afterLoad.reserved, false);
    assert.equal(afterLoad.waitedMs, 0);
    assert.equal(afterLoad.load, 1);
    assert.equal(afterLoad.skipped, false);
    assert.deepEqual(afterSlept, []);
    const afterSpawns = [];
    const afterStatus = runClassifiedTestFiles([ORDINARY_TEST], {
      root: ROOT,
      env: foreignEnv,
      thermalSources: coolThermalSources(),
      write: () => {},
      spawn: (_cmd, args) => {
        afterSpawns.push(args.at(-1));
        return {status: 0};
      },
    });
    assert.equal(afterStatus, 0);
    assert.deepEqual(afterSpawns, [ORDINARY_TEST]);
  },
);

test('foreign callers proceed immediately when reservation clears mid-wait', (t) => {
  const labLockDir = makeTempDir(t, 'ctrl-res-midwait-');
  const foreignEnv = {LAB_LOCK_DIR: labLockDir};
  const lease = acquireControllerReservation({
    kind: CONTROLLER_RESERVATION_KIND.BENCHMARK,
    purpose: 'benchmark bench-midwait',
    env: foreignEnv,
    registerSignalHandlers: false,
  });
  t.after(() => lease.release());

  let polls = 0;
  const slept = [];
  const loadResult = waitForLoadHeadroomSync({
    threshold: 6, maxWaitMs: 20000, pollMs: 5000,
    sample: () => 2,
    sleep: (ms) => {
      slept.push(ms);
      polls += 1;
      if (polls === 1) lease.release();
    },
    log: () => {},
    env: foreignEnv,
    checkThermal: okThermalHeadroom,
  });
  assert.deepEqual(slept, [5000]);
  assert.equal(loadResult.outcome, LOAD_HEADROOM_OUTCOME.CLEAR);
  assert.equal(loadResult.reserved, false);
  assert.equal(loadResult.waitedMs, 5000);
  assert.equal(loadResult.load, 2);
  assert.equal(loadResult.skipped, false);

  const lease2 = acquireControllerReservation({
    kind: CONTROLLER_RESERVATION_KIND.BENCHMARK,
    purpose: 'benchmark bench-midwait-runner',
    env: foreignEnv,
    registerSignalHandlers: false,
  });
  t.after(() => lease2.release());

  const spawned = [];
  const runnerSlept = [];
  const status = runClassifiedTestFiles([ORDINARY_TEST], {
    root: ROOT,
    env: foreignEnv,
    thermalSources: coolThermalSources(),
    reservationOptions: {
      maxWaitMs: 20000,
      pollMs: 5000,
      sleep: (ms) => {
        runnerSlept.push(ms);
        lease2.release();
      },
    },
    write: () => {},
    spawn: (_cmd, args) => {
      spawned.push(args.at(-1));
      return {status: 0};
    },
  });
  assert.equal(status, 0);
  assert.deepEqual(runnerSlept, [5000]);
  assert.deepEqual(spawned, [ORDINARY_TEST]);
});

test('stale, recycled-PID, namespace-mismatched, kernel-thread and corrupt leases auto-prune via isLockStale',
  (t) => {
    const labLockDir = makeTempDir(t, 'ctrl-res-stale-');
    const leaseDir = resolveReservationDir({env: {LAB_LOCK_DIR: labLockDir}});
    fs.mkdirSync(leaseDir, {recursive: true});

    const deadPath = path.join(leaseDir, 'pid-99999999-dead.json');
    fs.writeFileSync(deadPath, JSON.stringify({
      token: 'tok-dead', kind: 'publication', priority: 'high', pid: 99999999,
      pidStartTime: '1', pidNamespace: 'pid:[1]', purpose: 'publish dead',
      startedAt: new Date().toISOString(), createdAt: Date.now(), expectedMinutes: 10,
    }));
    const corruptPath = path.join(leaseDir, 'pid-1-corrupt.json');
    fs.writeFileSync(corruptPath, '{not-json');

    assert.equal(activeForeignReservation({env: {LAB_LOCK_DIR: labLockDir}}), null);
    assert.equal(fs.existsSync(deadPath), false, 'dead PID lease pruned from disk');
    assert.equal(fs.existsSync(corruptPath), false, 'corrupt lease pruned from disk');

    // Recycled pidStartTime, mismatched pidNamespace, and kernel-thread PID all prune via isLockStale.
    const recycledPath = path.join(leaseDir, 'pid-4242-recycled.json');
    fs.writeFileSync(recycledPath, JSON.stringify({
      token: 'tok-recycled', kind: 'benchmark', priority: 'high', pid: 4242,
      pidStartTime: 'old-start', pidNamespace: 'pid:[100]', purpose: 'benchmark recycled',
      startedAt: new Date().toISOString(), createdAt: Date.now(), expectedMinutes: 5,
    }));
    assert.equal(activeForeignReservation({
      env: {LAB_LOCK_DIR: labLockDir},
      inspectPid: () => ({
        alive: true, pidStartTime: 'new-start', pidNamespace: 'pid:[100]', isKernelThread: false,
      }),
    }), null);
    assert.equal(fs.existsSync(recycledPath), false, 'recycled startTime lease pruned');

    const nsPath = path.join(leaseDir, 'pid-4242-ns.json');
    fs.writeFileSync(nsPath, JSON.stringify({
      token: 'tok-ns', kind: 'benchmark', priority: 'high', pid: 4242,
      pidStartTime: 'same', pidNamespace: 'pid:[100]', purpose: 'benchmark ns',
      startedAt: new Date().toISOString(), createdAt: Date.now(), expectedMinutes: 5,
    }));
    assert.equal(activeForeignReservation({
      env: {LAB_LOCK_DIR: labLockDir},
      inspectPid: () => ({
        alive: true, pidStartTime: 'same', pidNamespace: 'pid:[200]', isKernelThread: false,
      }),
    }), null);
    assert.equal(fs.existsSync(nsPath), false, 'namespace mismatch lease pruned');

    const kthreadPath = path.join(leaseDir, 'pid-2-kthread.json');
    fs.writeFileSync(kthreadPath, JSON.stringify({
      token: 'tok-kthread', kind: 'publication', priority: 'high', pid: 2,
      pidStartTime: null, pidNamespace: null, purpose: 'publish kthread',
      startedAt: new Date().toISOString(), createdAt: Date.now(), expectedMinutes: 5,
    }));
    assert.equal(activeForeignReservation({
      env: {LAB_LOCK_DIR: labLockDir},
      inspectPid: () => ({
        alive: true, pidStartTime: null, pidNamespace: null, isKernelThread: true,
      }),
    }), null);
    assert.equal(fs.existsSync(kthreadPath), false, 'kernel-thread lease pruned');
  },
);

test('SIGKILL never leaves a stuck reservation and SIGTERM releases cleanly', async (t) => {
  const labLockDir = makeTempDir(t, 'ctrl-res-sig-');
  const helperScript = `
    import {acquireControllerReservation} from './scripts/lab/controller-reservation.js';
    const lease = acquireControllerReservation({
      kind: 'publication',
      purpose: 'publish signal-test',
    });
    process.stdout.write(JSON.stringify({leasePath: lease.leasePath, token: lease.token}) + '\\n');
    setInterval(() => {}, 60000);
  `;

  const spawnHolder = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', helperScript], {
      cwd: ROOT,
      env: {...process.env, LAB_LOCK_DIR: labLockDir},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.setEncoding(UTF8);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('\n')) {
        resolve({child, info: JSON.parse(stdout.trim())});
      }
    });
    child.on('error', reject);
  });

  // 1. SIGKILL leaves lease on disk until next read, which prunes it immediately.
  const killed = await spawnHolder();
  assert.equal(fs.existsSync(killed.info.leasePath), true);
  assert.equal(activeForeignReservation({env: {LAB_LOCK_DIR: labLockDir}})?.token,
    killed.info.token);
  const killDone = new Promise((resolve) => killed.child.once('exit', resolve));
  killed.child.kill('SIGKILL');
  await killDone;
  assert.equal(fs.existsSync(killed.info.leasePath), true,
    'SIGKILL cannot run cleanup handlers, so lease remains until read');
  assert.equal(activeForeignReservation({env: {LAB_LOCK_DIR: labLockDir}}), null,
    'dead-PID lease is ignored and pruned on first read');
  assert.equal(fs.existsSync(killed.info.leasePath), false, 'SIGKILL lease auto-pruned');

  // 2. SIGTERM runs signal-safe release handler before process terminates.
  const termed = await spawnHolder();
  assert.equal(fs.existsSync(termed.info.leasePath), true);
  const termDone = new Promise((resolve) => termed.child.once('exit', (code, signal) =>
    resolve({code, signal})));
  termed.child.kill('SIGTERM');
  const termExit = await termDone;
  assert.equal(termExit.signal, 'SIGTERM');
  assert.equal(fs.existsSync(termed.info.leasePath), false,
    'SIGTERM handler unlinked lease before exiting');
});

test('validation rejects unknown reservation kind and empty purpose', (t) => {
  const labLockDir = makeTempDir(t, 'ctrl-res-val-');
  assert.throws(() => acquireControllerReservation({
    kind: 'other', purpose: 'bad', env: {LAB_LOCK_DIR: labLockDir},
  }), /invalid kind/u);
  assert.throws(() => acquireControllerReservation({
    kind: CONTROLLER_RESERVATION_KIND.PUBLICATION, purpose: '', env: {LAB_LOCK_DIR: labLockDir},
  }), /purpose must be a non-empty string/u);
  const clear = waitForControllerReservationClear({
    env: {LAB_LOCK_DIR: labLockDir}, maxWaitMs: 0,
  });
  assert.equal(clear.outcome, CONTROLLER_RESERVATION_OUTCOME.CLEAR);
});

test('publishExactHead acquires publication reservation, propagates token to gate, and releases in finally',
  (t) => {
    const reservationDir = makeTempDir(t, 'ctrl-res-pubdir-');
    const observedPath = path.join(makeTempDir(t, 'ctrl-res-pubobs-'), 'observed.json');
    const hookBody = [
      'cat >/dev/null',
      'if [ -z "${LAGRANGE_PUSH_SKIP_TESTS:-}" ]; then',
      `  "${process.execPath}" --input-type=module -e '`,
      '    import fs from "node:fs";',
      '    import path from "node:path";',
      `    const dir = ${JSON.stringify(reservationDir)};`,
      '    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));',
      '    const leases = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));',
      `    fs.writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({`,
      '      tokenEnv: process.env.LAGRANGE_CONTROLLER_WINDOW_TOKEN || null, leases,',
      '    }));',
      '  \'',
      'fi',
      'exit 0',
    ].join('\n');

    const {root} = createPublishRepo(t, hookBody);
    const head = git(root, ['rev-parse', 'HEAD']);
    const skipThermal = {env: {LAGRANGE_SKIP_THERMAL_GATE: '1'}};
    publishExactHead(root, {}, {queryCi: false, reservationDir, thermalOptions: skipThermal});

    const observed = JSON.parse(fs.readFileSync(observedPath, UTF8));
    assert.equal(observed.leases.length, 1, 'one active publication lease during gate');
    assert.equal(observed.leases[0].kind, CONTROLLER_RESERVATION_KIND.PUBLICATION);
    assert.equal(observed.leases[0].priority, 'high');
    assert.equal(observed.leases[0].sha, head);
    assert.equal(observed.tokenEnv, observed.leases[0].token,
      'gate child receives LAGRANGE_CONTROLLER_WINDOW_TOKEN matching the active lease');
    assert.deepEqual(fs.readdirSync(reservationDir), [],
      'publication lease is released in finally after publish succeeds');

    // Failing gate must also release the publication lease in finally.
    const failing = createPublishRepo(t, 'cat >/dev/null\ngrep -q two tracked.txt && exit 1\nexit 0');
    assert.throws(
      () => publishExactHead(failing.root, {}, {
        queryCi: false, reservationDir, thermalOptions: skipThermal,
      }),
      /pre-push failed/u);
    assert.deepEqual(fs.readdirSync(reservationDir), [],
      'publication lease is released in finally even when gate fails');
  },
);

test('run-comparative-benchmarks.mjs runLabCampaign acquires benchmark reservation, propagates token, and releases in finally',
  (t) => {
    const labHome = makeTempDir(t, 'ctrl-res-bench-home-');
    const labLockDir = makeTempDir(t, 'ctrl-res-bench-lock-');
    const binDir = makeTempDir(t, 'ctrl-res-bench-bin-');
    const observedPath = path.join(labLockDir, 'bench-observed.json');

    const nodes = {};
    for (const [name, ip] of [['alpha', '192.168.1.11'], ['bravo', '192.168.1.12'],
      ['delta', '192.168.1.14'], ['foxtrot', '192.168.1.16']]) {
      nodes[name] = {
        name, ip, ssh: `bench@${ip}`, os: 'linux', roles: ['harness'],
        testCapability: {
          bootId: `boot-${name}`, dockerReachable: true, repoPath: '/home/bench/lagrange',
          nodePath: '/usr/bin/node', nodeVersion: 'v22.23.2', thermal: THERMAL_SOURCE.MEASURED,
          dockerRootFreeBytes: 100 * 2 ** 30, repoFreeBytes: 100 * 2 ** 30,
          machineLock: {state: 'free', holder: null},
        },
      };
    }
    fs.writeFileSync(path.join(labHome, 'inventory.json'), JSON.stringify({version: 1, nodes}));

    // Fake ssh answers discovery probes cleanly, and during holdLabBenchmarkHosts
    // records the active controller benchmark reservation + propagated token, then
    // returns BUSY (98) so the campaign exits cleanly without remote docker/SSH.
    const fakeSsh = `#!/bin/sh
case "$*" in
  *bench:bench-res-e2e*)
    "${process.execPath}" --input-type=module -e '
      import fs from "node:fs";
      import path from "node:path";
      const dir = path.join(process.env.LAB_LOCK_DIR, "controller-reservations");
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
      const leases = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
      fs.writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({
        tokenEnv: process.env.LAGRANGE_CONTROLLER_WINDOW_TOKEN || null, leases,
      }));
    '
    printf 'LAGRANGE_LAB_BUSY={"agent":"test-fixture","startedAt":"2026-12-06T00:00:00Z"}\\n'
    exit 98
    ;;
  *)
    cat >/dev/null
    target=""
    for arg in "$@"; do
      case "$arg" in *@*) target="$arg";; esac
    done
    printf 'repo_path=/home/bench/lagrange\\n'
    printf 'repo_present=yes\\n'
    printf 'boot_id=boot-%s\\n' "$target"
    printf 'cores=8\\n'
    printf 'mem_kib=16777216\\n'
    printf 'thermal=measured\\n'
    printf 'node_path=/usr/bin/node\\n'
    printf 'node_version=v22.23.2\\n'
    printf 'docker_reachable=yes\\n'
    printf 'docker_root_free_bytes=107374182400\\n'
    printf 'repo_free_bytes=107374182400\\n'
    printf 'machine_lock=free\\n'
    exit 0
    ;;
esac
`;
    const fakeSshPath = path.join(binDir, 'ssh');
    fs.writeFileSync(fakeSshPath, fakeSsh, {mode: 0o755});

    const cleanEnv = {...process.env};
    delete cleanEnv.HOSTS;
    delete cleanEnv.SSH_HOSTS;
    delete cleanEnv.EXECUTION_TARGET;
    delete cleanEnv[CONTROLLER_WINDOW_TOKEN_ENV];
    const result = spawnSync(process.execPath, [
      BENCH_RUNNER,
      '--execution-target', 'lab',
      '--campaign-id', 'bench-res-e2e',
      '--lock-wait-minutes', '1',
      '--raw-observations', path.join(labLockDir, 'raw.ndjson'),
      '--output', path.join(labLockDir, 'summary.json'),
    ], {
      cwd: ROOT,
      encoding: UTF8,
      timeout: 30000,
      env: {
        ...cleanEnv,
        LAGRANGE_LAB_HOME: labHome,
        LAB_LOCK_DIR: labLockDir,
        PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
      },
    });
    assert.notEqual(result.status, 0, 'busy lab host stops campaign before deploy');
    assert.equal(fs.existsSync(observedPath), true,
      `holdLabBenchmarkHosts must have invoked fake ssh; stderr:\n${result.stderr}`);

    const observed = JSON.parse(fs.readFileSync(observedPath, UTF8));
    assert.equal(observed.leases.length, 1, 'benchmark reservation active during holdLabBenchmarkHosts');
    assert.equal(observed.leases[0].kind, CONTROLLER_RESERVATION_KIND.BENCHMARK);
    assert.equal(observed.leases[0].priority, 'high');
    assert.equal(observed.leases[0].purpose, 'benchmark bench-res-e2e');
    assert.equal(observed.tokenEnv, observed.leases[0].token,
      'runLabCampaign propagates LAGRANGE_CONTROLLER_WINDOW_TOKEN to child processes');

    const resDir = resolveReservationDir({env: {LAB_LOCK_DIR: labLockDir}});
    assert.deepEqual(fs.readdirSync(resDir), [],
      'benchmark controller reservation released in finally even when host hold fails');
  },
);

test('corrupt leases with non-positive/non-integer pid or missing/non-finite createdAt auto-prune and never stick',
  (t) => {
    assert.equal(isPidAlive(-1), false, 'pid -1 must never call kill(-1, 0) as alive');
    assert.equal(isPidAlive(0), false, 'pid 0 must never be treated as alive');
    assert.equal(isPidAlive(1.5), false);
    assert.equal(isLockStale({pid: -1}), true);
    assert.equal(isLockStale({pid: 0}), true);

    const labLockDir = makeTempDir(t, 'ctrl-res-corrupt-pid-');
    const leaseDir = resolveReservationDir({env: {LAB_LOCK_DIR: labLockDir}});
    fs.mkdirSync(leaseDir, {recursive: true});

    const cases = [
      ['pid-neg1.json', {token: 'tok-neg1', kind: 'publication', pid: -1, purpose: 'bad neg pid'}],
      ['pid-zero.json', {token: 'tok-zero', kind: 'benchmark', pid: 0, createdAt: Date.now(),
        purpose: 'bad zero pid'}],
      ['pid-float.json', {token: 'tok-float', kind: 'publication', pid: 12.5,
        createdAt: Date.now(), purpose: 'bad float pid'}],
      ['no-createdAt.json', {token: 'tok-nocreate', kind: 'publication', pid: process.pid,
        purpose: 'missing createdAt'}],
      ['bad-createdAt.json', {token: 'tok-badcreate', kind: 'benchmark', pid: process.pid,
        createdAt: 'not-a-timestamp', purpose: 'non-finite createdAt'}],
    ];
    for (const [name, payload] of cases) {
      fs.writeFileSync(path.join(leaseDir, name), JSON.stringify(payload));
    }
    assert.equal(activeForeignReservation({env: {LAB_LOCK_DIR: labLockDir}}), null);
    assert.deepEqual(fs.readdirSync(leaseDir), [],
      'all invalid pid/createdAt lease files were auto-pruned');
  },
);

test('multi-reservation holder releases all leases and terminates cleanly on SIGTERM', async (t) => {
  const labLockDir = makeTempDir(t, 'ctrl-res-multi-sig-');
  const script = `
    import {acquireControllerReservation} from './scripts/lab/controller-reservation.js';
    const first = acquireControllerReservation({kind: 'publication', purpose: 'publish one'});
    const second = acquireControllerReservation({kind: 'benchmark', purpose: 'benchmark two'});
    process.stdout.write(JSON.stringify({paths: [first.leasePath, second.leasePath]}) + '\\n');
    setInterval(() => {}, 60000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: {...process.env, LAB_LOCK_DIR: labLockDir},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const info = await new Promise((resolve, reject) => {
    let stdout = '';
    child.stdout.setEncoding(UTF8);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('\n')) resolve(JSON.parse(stdout.trim()));
    });
    child.on('error', reject);
  });
  assert.equal(info.paths.length, 2);
  for (const leasePath of info.paths) assert.equal(fs.existsSync(leasePath), true);

  const exited = new Promise((resolve) => child.once('exit', (code, signal) =>
    resolve({code, signal})));
  child.kill('SIGTERM');
  const result = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(() =>
      reject(new Error('multi-reservation child swallowed SIGTERM')), 5000)),
  ]);
  assert.equal(result.signal, 'SIGTERM', 'shared handler re-raises SIGTERM when no external listener exists');
  for (const leasePath of info.paths) {
    assert.equal(fs.existsSync(leasePath), false, `lease ${leasePath} cleaned up on SIGTERM`);
  }
});

test('local-corpus failedExecutionState distinguishes exit 75 controller reservation from thermal exhaustion',
  (t) => {
    const dir = makeTempDir(t, 'ctrl-res-lco-');
    const logPath = path.join(dir, 'run.log');
    fs.writeFileSync(logPath,
      'controller-reservation: controller-reservation-active - still reserved by benchmark: bench-1\n' +
      '# controller-reservation-active: 2 file(s) not run: test/a.test.js test/b.test.js\n');
    const fromLog = failedExecutionState(
      {status: CONTROLLER_RESERVATION_REFUSAL_EXIT}, null, logPath);
    assert.deepEqual(fromLog, {
      state: 'lost',
      reason: 'the controller was reserved by a higher-priority job (controller-reservation-active)',
    });
    const fromStdout = failedExecutionState({
      status: CONTROLLER_RESERVATION_REFUSAL_EXIT,
      stdout: `# ${CONTROLLER_RESERVATION_REFUSAL}: 1 file(s) not run: test/a.test.js\n`,
    }, null);
    assert.equal(fromStdout.reason,
      'the controller was reserved by a higher-priority job (controller-reservation-active)');
    const thermal = failedExecutionState({
      status: CONTROLLER_RESERVATION_REFUSAL_EXIT,
      stdout: 'thermal: thermal-headroom-exhausted - CPU package 80C >= 75C\n',
    }, null);
    assert.equal(thermal.reason, 'the machine stayed too hot to run it (thermal-headroom-exhausted)');
  },
);

test('acquireExclusiveControllerLease enforces atomic single-owner mutex, re-entrancy, and stale lock reaping',
  async (t) => {
    const labLockDir = makeTempDir(t, 'ctrl-res-excl-');
    const baseEnv = {LAB_LOCK_DIR: labLockDir};
    const leaseDir = resolveReservationDir({env: baseEnv});

    // 1. All 5 kinds are valid; acquire writes both exclusive.lock and PID-scoped .json lease.
    for (const kind of [
      CONTROLLER_RESERVATION_KIND.PUBLICATION,
      CONTROLLER_RESERVATION_KIND.BENCHMARK,
      CONTROLLER_RESERVATION_KIND.LANDING,
      CONTROLLER_RESERVATION_KIND.STATIC_AUDITS,
      CONTROLLER_RESERVATION_KIND.LOCAL_TESTS,
    ]) {
      const lease = acquireExclusiveControllerLease({
        kind, purpose: `verify ${kind}`, env: baseEnv, maxWaitMs: 0, registerSignalHandlers: false,
      });
      assert.equal(lease.outcome, CONTROLLER_RESERVATION_OUTCOME.CLEAR);
      assert.equal(lease.inherited, false);
      assert.equal(fs.existsSync(lease.leasePath), true);
      assert.equal(fs.existsSync(path.join(leaseDir, EXCLUSIVE_LOCK_FILENAME)), true);
      lease.release();
      assert.deepEqual(fs.readdirSync(leaseDir), []);
    }

    // 2. Re-entrant child inherits matching live lease without stealing or releasing parent lock.
    const parent = acquireExclusiveControllerLease({
      kind: CONTROLLER_RESERVATION_KIND.PUBLICATION,
      purpose: 'publish parent',
      env: baseEnv,
      maxWaitMs: 0,
      registerSignalHandlers: false,
    });
    t.after(() => parent.release());

    const reentrant = await acquireExclusiveControllerLeaseAsync({
      kind: CONTROLLER_RESERVATION_KIND.STATIC_AUDITS,
      purpose: 'test:static child',
      env: {...baseEnv, ...parent.env},
      maxWaitMs: 0,
      registerSignalHandlers: false,
    });
    assert.equal(reentrant.outcome, CONTROLLER_RESERVATION_OUTCOME.CLEAR);
    assert.equal(reentrant.inherited, true);
    assert.equal(reentrant.token, parent.token);
    assert.equal(reentrant.leasePath, null);
    reentrant.release();
    assert.equal(fs.existsSync(parent.leasePath), true, 're-entrant release preserves parent');
    assert.equal(fs.existsSync(parent.lockPath), true);

    // 3. Contender without matching token (or with forged token) is refused cleanly without stealing.
    for (const contenderEnv of [baseEnv, {...baseEnv, [CONTROLLER_WINDOW_TOKEN_ENV]: 'forged'}]) {
      const logs = [];
      const slept = [];
      const refused = acquireExclusiveControllerLease({
        kind: CONTROLLER_RESERVATION_KIND.LANDING,
        purpose: 'land contender',
        env: contenderEnv,
        maxWaitMs: 100,
        pollMs: 50,
        sleep: (ms) => slept.push(ms),
        log: (line) => logs.push(line),
        registerSignalHandlers: false,
      });
      assert.equal(refused.outcome, CONTROLLER_RESERVATION_OUTCOME.REFUSED);
      assert.equal(refused.inherited, false);
      assert.equal(refused.reservation?.token, parent.token);
      assert.deepEqual(slept, [50, 50]);
      assert.match(logs.at(-1), /controller-reservation: controller-reservation-active /u);
    }

    // 4. publishExactHead refuses with exitCode 75 while foreign exclusive lease is held.
    const repo = createPublishRepo(t, 'cat >/dev/null\nexit 0');
    assert.throws(() => publishExactHead(repo.root, {}, {
      queryCi: false,
      reservationDir: leaseDir,
      reservationOptions: {maxWaitMs: 0, env: baseEnv},
      thermalOptions: {env: {LAGRANGE_SKIP_THERMAL_GATE: '1'}},
    }), (error) => error.exitCode === CONTROLLER_RESERVATION_REFUSAL_EXIT &&
      /controller-reservation-active/u.test(error.message));

    parent.release();
    assert.deepEqual(fs.readdirSync(leaseDir), []);

    // 5. Stale/dead-PID exclusive.lock is automatically reaped and acquired cleanly.
    fs.writeFileSync(path.join(leaseDir, EXCLUSIVE_LOCK_FILENAME), JSON.stringify({
      token: 'dead-lock-tok', kind: 'static-audits', priority: 'high', pid: 99999999,
      pidStartTime: '1', pidNamespace: 'pid:[1]', purpose: 'dead holder',
      startedAt: new Date().toISOString(), createdAt: Date.now(), expectedMinutes: null,
    }));
    const reaped = acquireExclusiveControllerLease({
      kind: CONTROLLER_RESERVATION_KIND.LANDING,
      purpose: 'land after reap',
      env: baseEnv,
      maxWaitMs: 0,
      registerSignalHandlers: false,
    });
    assert.equal(reaped.outcome, CONTROLLER_RESERVATION_OUTCOME.CLEAR);
    assert.equal(reaped.inherited, false);
    reaped.release();
    assert.deepEqual(fs.readdirSync(leaseDir), []);

    // 6. Real concurrent race across two child processes: strictly one acquires, one refuses.
    // Winner holds the lock until parent closes stdin after both children report their outcome,
    // eliminating startup-jitter flakiness on slower lab hosts.
    const racerScript = `
      import {acquireExclusiveControllerLease} from './scripts/lab/controller-reservation.js';
      const lease = acquireExclusiveControllerLease({
        kind: 'static-audits',
        purpose: 'race-' + process.pid,
        maxWaitMs: 0,
      });
      process.stdout.write(JSON.stringify({outcome: lease.outcome, token: lease.token}) + '\\n');
      if (lease.outcome === 'reservation-clear') {
        process.stdin.resume();
        process.stdin.once('end', () => {
          lease.release();
          process.exit(0);
        });
      }
    `;
    const racerEnv = {...process.env, LAB_LOCK_DIR: labLockDir};
    delete racerEnv[CONTROLLER_WINDOW_TOKEN_ENV];
    const startRacer = () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', racerScript], {
        cwd: ROOT,
        env: racerEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.setEncoding(UTF8);
      const outcomePromise = new Promise((resolve, reject) => {
        child.stdout.on('data', (chunk) => {
          out += chunk;
          const nl = out.indexOf('\n');
          if (nl >= 0) resolve(JSON.parse(out.slice(0, nl)));
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (!out.includes('\n')) {
            reject(new Error(`racer exited ${code} without JSON output: ${out}`));
          }
        });
      });
      const exitPromise = new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => resolve(code));
      });
      return {child, outcomePromise, exitPromise};
    };
    const r1 = startRacer();
    const r2 = startRacer();
    t.after(() => {
      r1.child.kill('SIGKILL');
      r2.child.kill('SIGKILL');
    });
    const [first, second] = await Promise.all([r1.outcomePromise, r2.outcomePromise]);
    r1.child.stdin.end();
    r2.child.stdin.end();
    await Promise.all([r1.exitPromise, r2.exitPromise]);
    const outcomes = [first.outcome, second.outcome].sort();
    assert.deepEqual(outcomes, [
      CONTROLLER_RESERVATION_OUTCOME.CLEAR,
      CONTROLLER_RESERVATION_OUTCOME.REFUSED,
    ], 'atomic exclusive.lock admits strictly one concurrent process');
    assert.deepEqual(fs.readdirSync(leaseDir), [], 'winning child cleaned up exclusive.lock');
  },
);
