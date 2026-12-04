import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const installer = fileURLToPath(new URL('../../scripts/lab/install-nightly-controller.sh', import.meta.url));
const checks = fileURLToPath(new URL('../../scripts/lab/nightly-install-checks.js', import.meta.url));
const currentSha = 'a'.repeat(40);
const olderSha = 'b'.repeat(40);
const date = '2026-12-04';
const host = 'nightly-management';
const requestId = '00000000-0000-0000-0000-000000000001';
const generation = '00000000-0000-0000-0000-000000000002';
const workerGeneration = '00000000-0000-0000-0000-000000000003';
const execution = {encoding: 'utf8', timeout: 5000};
const isolatedShell = {PATH: '/usr/bin:/bin', HOME: '/nonexistent'};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'nightly-install-'));
  t.after(() => fs.rmSync(root, {force: true, recursive: true}));
  return root;
}

function record(file, value) {
  fs.writeFileSync(file, JSON.stringify(value) + '\n', {mode: 0o600});
  return file;
}

function passed(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function refused(result, reason) {
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, reason);
}

function check(...args) {
  return spawnSync(process.execPath, [checks, ...args], execution);
}

function shellFunction(name, next) {
  const source = fs.readFileSync(installer, 'utf8');
  const start = source.indexOf(`\n${name}() {\n`);
  const end = source.indexOf(`\n${next}() {\n`, start + 1);
  assert.ok(start >= 0 && end > start, `missing installer operation ${name}`);
  return source.slice(start, end);
}

test('installer rejects unsupported modes or unreviewable source before privileged setup', (t) => {
  const root = fixture(t);
  const staged = path.join(root, 'scripts/lab/install-nightly-controller.sh');
  fs.mkdirSync(path.dirname(staged), {recursive: true});
  fs.copyFileSync(installer, staged);
  const fakeBin = path.join(root, 'bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'sudo'), '#!/bin/sh\nprintf "Unexpected sudo\\n" >&2\nexit 88\n',
    {mode: 0o700});
  const git = (...args) => spawnSync('/usr/bin/git', ['-C', root, ...args], {...execution,
    env: {...isolatedShell, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'}});
  passed(git('init', '-q', '--template='));
  passed(git('add', '.'));
  passed(git('-c', 'user.name=Installer fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', 'Record isolated installer fixture'));
  const invoke = (mode) => spawnSync('/bin/bash', [staged, mode], {...execution,
    env: {...isolatedShell, PATH: fakeBin + path.delimiter + isolatedShell.PATH}, detached: true});
  refused(invoke('unknown'), /Unknown operation/u);
  refused(invoke('controller'), /clean detached Lagrange release checkout/u);
  passed(git('checkout', '--detach', '-q'));
  fs.writeFileSync(path.join(root, 'unreviewed'), '');
  refused(invoke('controller'), /clean detached Lagrange release checkout/u);
  fs.rmSync(path.join(root, 'unreviewed'));
  refused(invoke('controller'), /A local operator terminal is required/u);
});

test('controller preflight distinguishes fresh staging from partial installed assets', (t) => {
  const root = fixture(t);
  const preflight = shellFunction('controller_state', 'latest_admission')
    .replaceAll('/etc/systemd/system/', '$FIXTURE/units/')
    .replaceAll('/var/lib/lagrange-nightly-mirror', '$FIXTURE/mirror')
    .replaceAll('/etc/exports.d/lagrange-nightly.exports', '$FIXTURE/exports')
    .replaceAll('/etc/ssh/ssh_config.d/01-lagrange-nightly.conf', '$FIXTURE/ssh-config');
  const invoke = () => spawnSync('/bin/bash', ['-eu', '-c', `
    die() { printf '%s\\n' "$*" >&2; exit 1; }
    systemctl() { printf 'not-found\\n'; }
    systemd-escape() { printf 'fixture.mount\\n'; }
    prefix="$FIXTURE/runtime"
    conf="$FIXTURE/config"
    timer=lagrange-nightly-admission.timer
    ${preflight}
    controller_state
    printf '%s\\n' "$installation"
  `], {...execution, env: {...isolatedShell, FIXTURE: root}});
  const clean = invoke();
  passed(clean);
  assert.equal(clean.stdout, 'fresh\n');
  fs.mkdirSync(path.join(root, 'runtime'));
  refused(invoke(), /partial installation at .*runtime/u);
  fs.rmdirSync(path.join(root, 'runtime'));
  fs.symlinkSync('missing', path.join(root, 'config'));
  refused(invoke(), /partial installation at .*config/u);
});

test('controller credential preflight refuses absent sudo access and missing or indirect credentials', (t) => {
  const root = fixture(t);
  const secret = path.join(root, 'github-status-token');
  const fakeNode = path.join(root, 'inventory-reader');
  fs.mkdirSync(path.join(root, 'runtime'));
  fs.writeFileSync(fakeNode, '#!/bin/sh\ncat >/dev/null\nprintf "192.0.2.1\\n192.0.2.2\\n"\n', {mode: 0o700});
  const run = (withSudo) => spawnSync('/bin/bash', ['-eu', '-c', `
    die() { printf '%s\\n' "$*" >&2; exit 1; }
    sudo() {
      if [[ "$MOCK_SUDO" == denied || "$1" != test ]]; then return 1; fi
      shift
      test "$@"
    }
    NODE_BINARY="$FIXTURE/inventory-reader"
    stage="$FIXTURE"
    COMMISSION="$FIXTURE"
    PROVISIONED_SECRETS="$FIXTURE"
    ${shellFunction('controller_inputs', 'install_controller')}
    controller_inputs
  `], {...execution, env: {...isolatedShell, FIXTURE: root, MOCK_SUDO: withSudo}});
  refused(run('denied'), /Expected nonempty root-only credential file: github-status-token/u);
  refused(run('simulated'), /Expected nonempty root-only credential file: github-status-token/u);
  fs.writeFileSync(path.join(root, 'target'), 'fixture', {mode: 0o600});
  fs.symlinkSync('target', secret);
  refused(run('simulated'), /Expected nonempty root-only credential file: github-status-token/u);
});

test('native preflight binds the reviewed Harnessd revision and isolated management worker', (t) => {
  const root = fixture(t);
  const state = path.join(root, 'state');
  const entry = path.join(root, 'lab3.py');
  const worker = {ssh: 'nightly-worker@127.0.0.1', entry, config: '/etc/harnessd-nightly/worker.json'};
  const config = path.join(root, 'config.json');
  const valid = {schema: 'lab3-controller/v1', state, workers: {[host]: worker}};
  record(config, valid);
  passed(check('controller', config, state, 'nightly-worker', entry));
  for (const workers of [
    {[host]: {...worker, ssh: 'peter@127.0.0.1'}},
    {[host]: {...worker, ssh: 'nightly-worker@192.0.2.1'}},
    {[host]: {...worker, config: '/etc/harnessd-nightly/different.json'}},
    {[host]: {...worker, entry: '/some/other/worker.py'}},
    {[host]: worker, 'different-worker': worker},
  ]) {
    record(config, {...valid, workers});
    refused(check('controller', config, state, 'nightly-worker', entry), /does not bind/u);
  }
  const fleet = path.join(root, 'fleet.json');
  record(fleet, {generation, hosts: {[host]: {state: 'READY', target: null, generation: workerGeneration}}});
  passed(check('fleet', fleet));
  record(fleet, {generation, hosts: {[host]: {state: 'READY', target: requestId, generation: workerGeneration}}});
  refused(check('fleet', fleet), /exactly one ready/u);
  const status = path.join(root, 'harnessd-status.json');
  record(status, {admission: {mode: 'OPEN', reconciled: true, runningRevision: currentSha}});
  passed(check('harnessd', status, currentSha));
  refused(check('harnessd', status, olderSha), /approved running SHA/u);
  record(status, {admission: {mode: 'OPEN', reconciled: false, runningRevision: currentSha}});
  refused(check('harnessd', status, currentSha), /approved running SHA/u);
});

test('native evidence rejects incomplete, substituted, or writable activation records', (t) => {
  const root = fixture(t);
  const state = path.join(root, 'state');
  const deliveries = path.join(root, 'deliveries');
  for (const dir of [state, deliveries]) fs.mkdirSync(dir, {mode: 0o700});
  const run = () => spawnSync('/usr/bin/unshare', ['-Ur', process.execPath, checks,
    'evidence', state, date, currentSha, '0'], execution);
  const claim = () => spawnSync('/usr/bin/unshare', ['-Ur', process.execPath, checks,
    'claim', deliveries, date, currentSha], execution);
  const delivery = record(path.join(deliveries, date + '.json'), {date, sha: currentSha});
  const intent = {requestId, host, generation};
  record(path.join(state, date + '.intent.json'), {date, sha: currentSha, intent});
  const placement = record(path.join(state, date + '.placement.json'), {requestId, host, workerGeneration});
  const observation = path.join(state, date + '.observation.json');
  const result = {date, sha: currentSha, requestId, host, controllerGeneration: generation,
    workerGeneration, state: 'COMPLETE', exitCode: 0, scopeClosed: true};
  record(observation, result);
  passed(run());
  passed(claim());
  record(delivery, {date, sha: olderSha});
  refused(claim(), /Receiver claim differs/u);
  record(placement, {requestId, host: 'different-worker', workerGeneration});
  refused(run(), /Native placement differs/u);
  record(placement, {requestId, host, workerGeneration});
  for (const change of [
    {scopeClosed: false}, {exitCode: 1}, {state: 'UNCERTAIN'},
    {date: '2026-12-03'}, {sha: olderSha},
    {requestId: workerGeneration}, {host: 'other-worker'},
    {controllerGeneration: requestId}, {workerGeneration: generation},
  ]) {
    record(observation, {...result, ...change});
    const response = run();
    assert.equal(response.status, 1, JSON.stringify(change));
    refused(response, /scope closed|observation differs/u);
  }
  record(observation, result);
  fs.chmodSync(observation, 0o622);
  refused(run(), /Untrusted native dispatch record/u);
  fs.chmodSync(observation, 0o600);
  fs.writeFileSync(observation, ' '.repeat(4097));
  refused(run(), /Untrusted native dispatch record/u);
});

test('site receipt refuses older identity, modified inputs and symlink substitutions', (t) => {
  const root = fixture(t);
  const source = fs.readFileSync(installer, 'utf8');
  const seal = source.match(/<<'SEAL'[^\n]*\n([\s\S]*?)^SEAL$/mu)?.[1];
  assert.ok(seal, 'missing Bash site seal owner');
  const receipt = path.join(root, 'site.sha256');
  const input = path.join(root, 'site-config');
  fs.writeFileSync(input, 'reviewed');
  fs.chmodSync(input, 0o644);
  const run = (operation, binding) => spawnSync('/usr/bin/unshare',
    ['-Ur', '/bin/bash', '-s', '--', operation, receipt, binding, input],
    {...execution, input: seal, env: isolatedShell});
  assert.equal(run('verify', currentSha).status, 1);
  passed(run('create', olderSha));
  const original = fs.readFileSync(receipt);
  assert.equal(fs.statSync(receipt).mode & 0o777, 0o600);
  passed(run('verify', olderSha));
  const inputMode = fs.statSync(input).mode & 0o777;
  fs.chmodSync(input, 0o600);
  assert.notEqual(inputMode, 0o600);
  assert.equal(run('verify', olderSha).status, 1);
  fs.chmodSync(input, inputMode);
  assert.equal(run('verify', currentSha).status, 1);
  assert.equal(run('create', currentSha).status, 1);
  fs.writeFileSync(input, 'tampered');
  assert.equal(run('verify', olderSha).status, 1);
  fs.unlinkSync(input);
  fs.symlinkSync('site.sha256', input);
  assert.equal(run('verify', olderSha).status, 1);
  assert.deepEqual(fs.readFileSync(receipt), original);
});

test('release preflight verifies a complete manifest against the reviewed worker module bytes', (t) => {
  const root = fixture(t);
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(runtime, {mode: 0o755});
  const runtimeFiles = [
    'cluster_contract.py', 'cluster_resource.py', 'cluster_worker.py',
    'controller.py', 'lab3.py', 'physical_fence.py',
  ];
  const hashes = Object.fromEntries(runtimeFiles.map((name) => {
    const bytes = Buffer.from('# fixture: ' + name + '\n');
    fs.writeFileSync(path.join(runtime, name), bytes, {mode: 0o644});
    return [name, createHash('sha256').update(bytes).digest('hex')];
  }));
  const sortedFields = Object.entries(hashes)
    .map(([name, hash]) => JSON.stringify(name) + ': ' + JSON.stringify(hash));
  const identity = createHash('sha256').update('{' + sortedFields.join(', ') + '}').digest('hex');
  fs.writeFileSync(path.join(runtime, 'manifest.json'),
    JSON.stringify({schema: 'lab3-installed-source/v1', identity, hashes}), {mode: 0o644});

  // Simulate deployment ownership on disposable files while exercising actual
  // file type, mode, realpath and digest checks in the installed-checks CLI.
  const ownershipFixture = `
    import fs from 'node:fs';
    import path from 'node:path';
    import {syncBuiltinESMExports} from 'node:module';
    const [program, runtime, ...args] = process.argv.slice(1);
    const stat = fs.lstatSync;
    fs.lstatSync = (file, ...options) => {
      const result = stat(file, ...options);
      if (runtime.startsWith(file + path.sep) || file === path.sep || file === runtime ||
          file.startsWith(runtime + path.sep)) {
        result.uid = 0;
        if (file !== runtime && !file.startsWith(runtime + path.sep)) result.mode &= ~0o022;
      }
      return result;
    };
    syncBuiltinESMExports();
    process.argv = [process.execPath, program, ...args];
    await import(program);
  `;
  const run = (reviewed = identity) => spawnSync(process.execPath, ['--input-type=module',
    '-e', ownershipFixture, checks, runtime, 'release', path.join(runtime, 'controller.py'),
    reviewed], execution);
  passed(run());
  fs.chmodSync(runtime, 0o775);
  refused(run(), /runtime directory is writable/u);
  fs.chmodSync(runtime, 0o755);
  refused(run('0'.repeat(64)), /Wrong Lab release manifest/u);
  const worker = path.join(runtime, 'lab3.py');
  fs.writeFileSync(worker, '# tampered');
  refused(run(), /Lab runtime digest differs for lab3.py/u);
  fs.unlinkSync(worker);
  fs.symlinkSync('controller.py', worker);
  refused(run(), /Unexpected Lab runtime file permissions for lab3.py/u);
});
