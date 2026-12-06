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
  acquireControllerReservation,
  activeForeignReservation,
  formatReservationReason,
  resolveReservationDir,
  waitForControllerReservationClear,
} from '../../scripts/lab/controller-reservation.js';
import {controllerHeadroom, planLabSplit} from '../../scripts/lab/probe.js';
import {waitForLoadHeadroomSync} from '../../scripts/checks/wait-for-load-headroom.js';
import {runClassifiedTestFiles} from '../../scripts/run-classified-test-files.js';
import {publishExactHead} from '../../scripts/publish-head.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {failedExecutionState} from '../../scripts/checks/local-corpus-observation.js';
import {THERMAL_SOURCE} from '../../scripts/checks/wait-for-thermal-headroom.js';
import {isLockStale, isPidAlive} from '../../scripts/solve/landing-lock.js';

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
  const root = path.join(parent, 'repo');
  const remote = path.join(parent, 'remote.git');
  fs.mkdirSync(root);
  git(parent, ['init', '--bare', remote]);
  git(remote, ['config', 'user.email', 'publish@example.com']);
  git(remote, ['config', 'user.name', 'Publish Test']);
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'publish@example.com']);
  git(root, ['config', 'user.name', 'Publish Test']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['config', 'core.hooksPath', '.githooks']);
  fs.mkdirSync(path.join(root, '.githooks'));
  const hook = path.join(root, '.githooks', 'pre-push');
  fs.writeFileSync(hook, `#!/bin/sh\n${hookBody}\n`);
  fs.chmodSync(hook, 0o755);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'one\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'initial']);
  git(root, ['remote', 'add', 'origin', remote]);
  git(root, ['push', '-u', 'origin', 'main']);
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'two\n');
  git(root, ['commit', '-am', 'publish exact head']);
  fs.mkdirSync(path.join(root, 'data'));
  return {parent, root, remote};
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

    // 3. Hook 2: waitForLoadHeadroomSync yields for foreign caller, skips wait for own token.
    const ownSlept = [];
    const ownLoad = waitForLoadHeadroomSync({
      threshold: 6, maxWaitMs: 15000, pollMs: 5000,
      sample: () => 1, sleep: (ms) => ownSlept.push(ms), log: () => {}, env: ownEnv,
    });
    assert.deepEqual(ownLoad, {waitedMs: 0, load: 1, skipped: false});
    assert.deepEqual(ownSlept, []);

    const foreignSlept = [];
    const foreignLogs = [];
    const foreignLoad = waitForLoadHeadroomSync({
      threshold: 6, maxWaitMs: 12000, pollMs: 5000,
      sample: () => 1,
      sleep: (ms) => foreignSlept.push(ms),
      log: (line) => foreignLogs.push(line),
      env: foreignEnv,
    });
    assert.deepEqual(foreignSlept, [5000, 5000, 2000]);
    assert.deepEqual(foreignLoad, {waitedMs: 12000, load: 1, skipped: false});
    assert.match(foreignLogs[0], /waiting while controller reserved by publication: publish abc123456/u);
    assert.match(foreignLogs.at(-1), /controller still reserved by publication: publish abc123456 after 12000 ms/u);

    // Respects existing LAGRANGE_SKIP_LOAD_GATE=1 contract.
    const skipSlept = [];
    assert.deepEqual(waitForLoadHeadroomSync({
      threshold: 6, maxWaitMs: 15000, pollMs: 5000,
      sample: () => 99, sleep: (ms) => skipSlept.push(ms), log: () => {},
      env: {...foreignEnv, LAGRANGE_SKIP_LOAD_GATE: '1'},
    }), {waitedMs: 0, load: null, skipped: true});
    assert.deepEqual(skipSlept, []);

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
    assert.deepEqual(waitForLoadHeadroomSync({
      threshold: 6, maxWaitMs: 10000, pollMs: 5000,
      sample: () => 1, sleep: (ms) => afterSlept.push(ms), log: () => {}, env: foreignEnv,
    }), {waitedMs: 0, load: 1, skipped: false});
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
  });
  assert.deepEqual(slept, [5000]);
  assert.deepEqual(loadResult, {waitedMs: 5000, load: 2, skipped: false});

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
    publishExactHead(root, {}, {queryCi: false, reservationDir});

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
    assert.throws(() => publishExactHead(failing.root, {}, {queryCi: false, reservationDir}),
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
