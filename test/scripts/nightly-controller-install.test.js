import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {nightlyCommissioningInventory} from '../../scripts/lab/nightly-worker-config.js';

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
  fs.writeFileSync(fakeNode, '#!/bin/sh\ncat >/dev/null\nprintf "workers 192.0.2.1\\nguests 192.0.2.2\\n"\n', {mode: 0o700});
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
    ${shellFunction('controller_inputs', 'formation_ssh_config')}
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

const repository = fileURLToPath(new URL('../..', import.meta.url));
const fleetWorker = (number, roles) => ({name: `lab-${number}`, address: `192.168.1.${number}`,
  roles, ...(roles.includes('physical') ? {guestAddress: `192.168.1.${number + 100}`} : {})});
const fiveMachines = [1, 2, 3, 4, 5].map((number) => fleetWorker(number, number === 1 ?
  ['corpus', 'static', 'models', 'physical'] : ['physical']));

test('commissioning needs one worker and no particular count or role', () => {
  const inventory = (workers) => nightlyCommissioningInventory(JSON.stringify({workers}));
  const addresses = ({workerAddresses, guestAddresses}) => ({workerAddresses, guestAddresses});
  assert.throws(() => inventory([]), /at least one worker/u);
  assert.deepEqual(addresses(inventory([fleetWorker(1, ['static'])])),
    {workerAddresses: ['192.168.1.1'], guestAddresses: []});
  assert.deepEqual(addresses(inventory([fleetWorker(1, ['physical'])])),
    {workerAddresses: ['192.168.1.1'], guestAddresses: ['192.168.1.101']});
  assert.equal(inventory([fleetWorker(1, ['static'])]).workers.length, 1);
  assert.deepEqual(inventory(fiveMachines.slice(0, 4)).guestAddresses,
    ['192.168.1.101', '192.168.1.102', '192.168.1.103', '192.168.1.104']);
  const full = inventory(fiveMachines);
  assert.equal(full.workerAddresses.length, 5);
  assert.equal(full.guestAddresses.length, 5);
  assert.throws(() => inventory([fleetWorker(1, ['static']), fleetWorker(1, ['models'])]));
});

test('controller inputs refuse an empty fleet and carry an empty guest list without shifting it', (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'runtime'));
  fs.symlinkSync(path.join(repository, 'scripts'), path.join(root, 'runtime/scripts'));
  const run = (workers) => {
    fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({workers}));
    return spawnSync('/bin/bash', ['-eu', '-c', `
      die() { printf 'workers=[%s] guests=[%s] %s\\n' "$COMMISSIONED_WORKER_IPS" "$FORMATION_GUEST_IPS" "$*" >&2; exit 1; }
      sudo() { return 1; }
      NODE_BINARY="${process.execPath}"
      stage="$FIXTURE"
      COMMISSION="$FIXTURE"
      PROVISIONED_SECRETS="$FIXTURE"
      ${shellFunction('controller_inputs', 'formation_ssh_config')}
      controller_inputs
    `], {...execution, env: {...isolatedShell, FIXTURE: root}});
  };
  const credentialStop = 'Expected nonempty root-only credential file: github-status-token';
  refused(run([]), /Commissioning requires at least one worker/u);
  refused(run([fleetWorker(1, ['static'])]),
    new RegExp(`workers=\\[192\\.168\\.1\\.1\\] guests=\\[\\] ${credentialStop}`, 'u'));
  refused(run([fleetWorker(1, ['physical'])]),
    new RegExp(`workers=\\[192\\.168\\.1\\.1\\] guests=\\[192\\.168\\.1\\.101\\] ${credentialStop}`, 'u'));
  refused(run(fiveMachines), /workers=\[192\.168\.1\.1 192\.168\.1\.2 192\.168\.1\.3 192\.168\.1\.4 192\.168\.1\.5\] guests=\[192\.168\.1\.101 192\.168\.1\.102 192\.168\.1\.103 192\.168\.1\.104 192\.168\.1\.105\] Expected nonempty/u);
});

test('the formation SSH pin names its guests and is never an empty Match block', (t) => {
  const root = fixture(t);
  const render = (guests) => {
    const result = spawnSync('/bin/bash', ['-eu', '-c', `
      FORMATION_GUEST_IPS="$GUESTS"
      ${shellFunction('formation_ssh_config', 'install_formation_inputs')}
      formation_ssh_config
    `], {...execution, cwd: root, env: {...isolatedShell, GUESTS: guests}});
    passed(result);
    return result.stdout;
  };
  const none = render('');
  assert.doesNotMatch(none, /^(?:Match|Host)\b/mu);
  assert.match(none, /^# No formation guests/u);
  const some = render('192.168.1.101 192.168.1.102');
  assert.match(some, /^Match host 192\.168\.1\.101,192\.168\.1\.102 user lagrange-formation$/mu);
  assert.match(some, /^Match all$/mu);
});

test('formation credentials are required only when the fleet has a formation guest', (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'runtime'));
  fs.symlinkSync(path.join(repository, 'scripts'), path.join(root, 'runtime/scripts'));
  const provision = (workers, files) => {
    fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({workers}));
    for (const name of ['github-status-token', 'github-proof-token', 'github-evidence-token',
      'worker-identity', 'formation-identity', 'guest-known_hosts']) {
      fs.rmSync(path.join(root, name), {force: true});
    }
    for (const name of files) fs.writeFileSync(path.join(root, name), 'fixture', {mode: 0o600});
  };
  const common = ['github-status-token', 'github-proof-token', 'github-evidence-token', 'worker-identity'];
  const run = () => spawnSync('/bin/bash', ['-eu', '-c', `
    die() { printf '%s\\n' "$*" >&2; exit 1; }
    sudo() {
      case "$1" in
        test) shift; test "$@" ;;
        stat) printf '0:600\\n' ;;
        *) return 1 ;;
      esac
    }
    NODE_BINARY="${process.execPath}"
    stage="$FIXTURE"
    COMMISSION="$FIXTURE"
    PROVISIONED_SECRETS="$FIXTURE"
    ${shellFunction('controller_inputs', 'formation_ssh_config')}
    controller_inputs
  `], {...execution, env: {...isolatedShell, FIXTURE: root}});
  // Past every credential check the next refusal is the first host key.
  const reachedHostKeys = /Missing verified host key for 192\.168\.1\.1/u;
  provision([fleetWorker(1, ['static'])], common);
  refused(run(), reachedHostKeys);
  const guest = [fleetWorker(1, ['physical'])];
  provision(guest, common);
  refused(run(), /Expected nonempty root-only credential file: formation-identity/u);
  provision(guest, [...common, 'formation-identity']);
  refused(run(), /Provision the reviewed worker configuration at \S+\/guest-known_hosts/u);
  provision(guest, [...common, 'formation-identity', 'guest-known_hosts']);
  refused(run(), reachedHostKeys);
});

const corpusOnlyInputs = ['workers.json', 'known_hosts', 'gitconfig', 'worker-identity',
  'github-status-token', 'github-proof-token', 'github-evidence-token'];
const guestInputs = [...corpusOnlyInputs, 'guest-known_hosts', 'formation-identity'];

// An installed runtime and configuration as the later installer modes see them.
function installedLayout(root, workers) {
  const prefix = path.join(root, 'prefix');
  const conf = path.join(root, 'conf');
  fs.mkdirSync(path.join(prefix, 'runtime'), {recursive: true});
  fs.mkdirSync(conf, {recursive: true});
  for (const [name, target] of [['runtime/scripts', path.join(repository, 'scripts')],
    ['node', process.execPath]]) {
    if (!fs.existsSync(path.join(prefix, name))) fs.symlinkSync(target, path.join(prefix, name));
  }
  fs.rmSync(path.join(conf, 'workers.json'), {force: true});
  if (workers !== null) {
    fs.writeFileSync(path.join(conf, 'workers.json'),
      typeof workers === 'string' ? workers : JSON.stringify({workers}));
  }
  return {prefix, conf};
}

const dieFunction = 'die() { printf "%s\\n" "$*" >&2; exit 1; }';

test('installed formation inputs follow the installed fleet through the inventory owner', (t) => {
  const root = fixture(t);
  const list = (workers) => {
    const {prefix, conf} = installedLayout(root, workers);
    return spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', `
      ${dieFunction}
      prefix="$PREFIX"
      conf="$CONF"
      ${shellFunction('installed_controller_inputs', 'controller_state')}
      installed_controller_inputs
      printf '%s\\n' "\${installed_inputs[@]}"
    `], {...execution, env: {...isolatedShell, PREFIX: prefix, CONF: conf}});
  };
  const listed = (workers) => {
    const result = list(workers);
    passed(result);
    return result.stdout.trim().split('\n');
  };
  assert.deepEqual(listed([fleetWorker(1, ['corpus'])]), corpusOnlyInputs);
  assert.deepEqual(listed([fleetWorker(1, ['physical'])]), guestInputs);
  const unreadable = /Inspect the installed nightly worker inventory\./u;
  refused(list('not json'), unreadable);
  refused(list({workers: []}), unreadable);
  refused(list('{"workers":[{"name":"a","address":"10.0.0.1","roles":"physical"}]}'), unreadable);
  refused(list(null), unreadable);
});

test('a formation guest installs its identity and host keys, and no guest installs neither', (t) => {
  const root = fixture(t);
  const log = path.join(root, 'sudo-log');
  const run = (guests) => spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', `
    sudo() { printf '%s\\n' "$*" >> "$FIXTURE/sudo-log"; }
    PROVISIONED_SECRETS=/p
    COMMISSION=/c
    conf=/etc/lagrange-nightly
    FORMATION_GUEST_IPS="$GUESTS"
    ${shellFunction('install_formation_inputs', 'install_controller')}
    install_formation_inputs
  `], {...execution, env: {...isolatedShell, FIXTURE: root, GUESTS: guests}});
  passed(run(''));
  assert.equal(fs.existsSync(log), false);
  passed(run('192.168.1.101'));
  assert.equal(fs.readFileSync(log, 'utf8'),
    'install -o root -g lagrange-observer -m 0440 /p/formation-identity /etc/lagrange-nightly/formation-identity\n' +
    'install -o root -g root -m 0644 /c/guest-known_hosts /etc/lagrange-nightly/guest-known_hosts\n');
});

test('an installed controller checks exactly the inputs its fleet installed', (t) => {
  const root = fixture(t);
  const units = path.join(root, 'units');
  fs.mkdirSync(units);
  for (const unit of ['lagrange-nightly-admission.timer', 'lagrange-nightly-admission.service',
    'lagrange-nightly-dispatch.service', 'lagrange-nightly-evidence@.service',
    'lagrange-nightly-observe@.service', 'lagrange-nightly-proof@.service',
    'lagrange-nightly-report@.service']) {
    fs.copyFileSync(path.join(repository, 'scripts/lab/systemd', unit), path.join(units, unit));
  }
  fs.writeFileSync(path.join(units, 'fixture.mount'), 'fixture');
  for (const file of ['exports', 'ssh-config']) fs.writeFileSync(path.join(root, file), 'fixture');
  const state = shellFunction('controller_state', 'latest_admission')
    .replaceAll('/etc/systemd/system/', '$FIXTURE/units/')
    .replaceAll('/var/lib/lagrange-nightly-mirror', '$FIXTURE/mirror')
    .replaceAll('/etc/exports.d/lagrange-nightly.exports', '$FIXTURE/exports')
    .replaceAll('/etc/ssh/ssh_config.d/01-lagrange-nightly.conf', '$FIXTURE/ssh-config');
  const run = (workers, files) => {
    const {prefix, conf} = installedLayout(root, workers);
    fs.writeFileSync(path.join(prefix, 'gh'), 'fixture', {mode: 0o755});
    for (const file of fs.readdirSync(conf)) fs.rmSync(path.join(conf, file));
    fs.writeFileSync(path.join(conf, 'workers.json'),
      typeof workers === 'string' ? workers : JSON.stringify({workers}));
    for (const file of files.filter((name) => name !== 'workers.json')) {
      fs.writeFileSync(path.join(conf, file), 'fixture');
    }
    return spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', `
      ${dieFunction}
      systemctl() {
        case "$*" in
          "show -p LoadState --value "*) printf 'loaded\\n' ;;
          "show -p DropInPaths --value "*) printf '\\n' ;;
          "show -p FragmentPath --value "*) q=\${*:5}; printf '%s\\n' "$FIXTURE/units/\${q/@2000-01-01.service/@.service}" ;;
          "show -p NeedDaemonReload --value "*) printf 'no\\n' ;;
          "show -p ActiveState --value "*) printf 'inactive\\n' ;;
          "is-enabled "*) printf 'disabled\\n' ;;
        esac
      }
      systemd-escape() { printf 'fixture.mount\\n'; }
      trusted_runtime() { :; }
      verify_private_nfs() { :; }
      clean_git() { printf '%s\\n' "$CONTROLLER_SHA"; }
      stat() { printf '0:755\\n'; }
      mountpoint() { :; }
      findmnt() { :; }
      sudo() {
        case "$1" in
          test) shift; test "$@" ;;
          /usr/bin/stat) printf '1:1\\n' ;;
          *) return 1 ;;
        esac
      }
      prefix="$PREFIX"
      conf="$CONF"
      timer=lagrange-nightly-admission.timer
      CONTROLLER_SHA=${'a'.repeat(40)}
      ${shellFunction('installed_controller_inputs', 'controller_state')}
      ${state}
      controller_state
      printf '%s\\n' "$installation"
    `], {...execution, env: {...isolatedShell, FIXTURE: root, PREFIX: prefix, CONF: conf}});
  };
  const installed = run([fleetWorker(1, ['corpus'])], corpusOnlyInputs);
  passed(installed);
  assert.equal(installed.stdout, 'installed\n');
  refused(run([fleetWorker(1, ['physical'])], corpusOnlyInputs),
    /Inspect the installed controller input guest-known_hosts\./u);
  const withGuests = run([fleetWorker(1, ['physical'])], guestInputs);
  passed(withGuests);
  assert.equal(withGuests.stdout, 'installed\n');
  refused(run('not json', corpusOnlyInputs), /Inspect the installed nightly worker inventory\./u);
});

test('the site seal covers exactly the installed inputs and their modes', (t) => {
  const root = fixture(t);
  const run = (workers, badMode = '') => {
    const {prefix, conf} = installedLayout(root, workers);
    fs.rmSync(path.join(root, 'seal-args'), {force: true});
    fs.mkdirSync(path.join(root, 'scratch'), {recursive: true});
    fs.writeFileSync(path.join(root, 'controller.json'), JSON.stringify({workers: {'nightly-management': {
      ssh: 'lagrange-nightly-management@127.0.0.1', config: '/etc/harnessd-nightly/worker.json'}}}));
    fs.writeFileSync(path.join(root, 'scratch/hosts'), JSON.stringify({generation: 'g1',
      hosts: {'nightly-management': {generation: 'g2'}}}));
    const result = spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', `
      ${dieFunction}
      management_ready() { :; }
      management_ssh_policy() { :; }
      id() { if [[ "$1" == -u ]]; then printf '1001\\n'; else printf '1002\\n'; fi; }
      getent() { printf 'lagrange-nightly-management:x:1001:1002::/var/lib/lagrange-nightly-management:/usr/sbin/nologin\\n'; }
      mode_of() {
        local name=\${1##*/}
        if [[ "$name" == "$BAD_MODE" ]]; then printf '0:0:666\\n'; return; fi
        case "$name" in
          worker-identity|formation-identity) printf '0:1002:440\\n' ;;
          github-*-token) printf '0:0:400\\n' ;;
          management_authorized_keys) printf '0:0:644\\n' ;;
          *) printf '1001:1002:600\\n' ;;
        esac
      }
      sudo() {
        case "$1" in
          -u) shift 2; if [[ "$1" == /usr/bin/jq ]]; then "$@"; else return 0; fi ;;
          test) return 0 ;;
          stat) mode_of "$5" ;;
          /usr/bin/env)
            while [[ "$1" != -- ]]; do shift; done
            shift
            printf '%s\\n' "$@" > "$FIXTURE/seal-args"
            cat > /dev/null ;;
          *) return 1 ;;
        esac
      }
      prefix="$PREFIX"
      conf="$CONF"
      management=lagrange-nightly-management
      lab_config="$FIXTURE/controller.json"
      harnessd_state="$FIXTURE/state"
      delivery_state="$FIXTURE/deliveries"
      night=2026-12-04
      scratch="$FIXTURE/scratch"
      sudoers="$FIXTURE/sudoers"
      delivery="$FIXTURE/deliver"
      CONTROLLER_SHA=${'b'.repeat(40)}
      HARNESSD_SHA=${'c'.repeat(40)}
      LAB_RELEASE=release
      ${shellFunction('require_file_mode', 'management_ssh_policy')}
      ${shellFunction('installed_controller_inputs', 'controller_state')}
      ${shellFunction('site_seal', 'wait_for_evidence')}
      site_seal create ${'a'.repeat(40)}
    `], {...execution, env: {...isolatedShell, FIXTURE: root, PREFIX: prefix, CONF: conf,
      BAD_MODE: badMode}});
    return {result, conf};
  };
  const sealed = (workers) => {
    const {result, conf} = run(workers);
    passed(result);
    const args = fs.readFileSync(path.join(root, 'seal-args'), 'utf8').trim().split('\n');
    assert.ok(args.includes('/etc/ssh/ssh_config.d/01-lagrange-nightly.conf'));
    assert.ok(args.includes('/etc/exports.d/lagrange-nightly.exports'));
    return args.filter((arg) => arg.startsWith(conf + '/')).map((arg) => path.basename(arg));
  };
  assert.deepEqual(sealed([fleetWorker(1, ['corpus'])]), corpusOnlyInputs);
  assert.deepEqual(sealed([fleetWorker(1, ['physical'])]), guestInputs);
  refused(run([fleetWorker(1, ['physical'])], 'formation-identity').result,
    /Unexpected owner, group, or mode for \S+formation-identity\./u);
});

test('activation waits for exactly the status delivered for its observation', (t) => {
  const root = fixture(t);
  const sha = 'a'.repeat(40);
  const asset = 'https://github.com/psvensson/lagrange/releases/download/solve-evidence/x.json';
  const incomplete = '2026-12-04 Qualification incomplete';
  const verified = '2026-12-04 Verified all lab obligations';
  fs.mkdirSync(path.join(root, 'work/proof'), {recursive: true});
  fs.mkdirSync(path.join(root, 'prefix/runtime/scripts'), {recursive: true});
  fs.writeFileSync(path.join(root, 'prefix/node'),
    '#!/bin/sh\ntouch "$FIXTURE/proof-ran"\nexit "$PROOF_RC"\n', {mode: 0o755});
  const status = (state, description, url = asset) => ({sha, statuses: [{context: 'nightly/lab',
    state, description, target_url: url}]});
  const run = (expectedState, description, proof, sequence, proofRc = 0) => {
    fs.rmSync(path.join(root, 'proof-ran'), {force: true});
    fs.rmSync(path.join(root, 'counter'), {force: true});
    fs.rmSync(path.join(root, 'clock'), {force: true});
    sequence.forEach((value, index) => fs.writeFileSync(path.join(root, `status-${index}.json`),
      JSON.stringify(value)));
    return spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', `
      ${dieFunction}
      curl() {
        local out n=0 last=$(( ${sequence.length} - 1 ))
        while [[ "$1" != --output ]]; do shift; done
        out=$2
        [[ ! -f "$FIXTURE/counter" ]] || n=$(< "$FIXTURE/counter")
        printf '%s' $(( n + 1 )) > "$FIXTURE/counter"
        (( n <= last )) || n=$last
        cp "$FIXTURE/status-$n.json" "$out"
      }
      sleep() { :; }
      date() {
        local n=0
        [[ ! -f "$FIXTURE/clock" ]] || n=$(< "$FIXTURE/clock")
        printf '%s' $(( n + 1 )) > "$FIXTURE/clock"
        if (( n < 2 )); then printf '1000\\n'; else printf '5000\\n'; fi
      }
      work="$FIXTURE/work"
      sha=${sha}
      prefix="$FIXTURE/prefix"
      clean_git_env=(env)
      ${shellFunction('await_nightly_status', 'activate')}
      await_nightly_status ${expectedState} "${description}" ${asset} ${proof}
    `], {...execution, env: {...isolatedShell, FIXTURE: root, PROOF_RC: String(proofRc)}});
  };
  const fresh = (result) => {
    passed(result);
    return fs.existsSync(path.join(root, 'proof-ran'));
  };
  assert.equal(fresh(run('error', incomplete, 'not-required', [status('error', incomplete)])), false);
  assert.equal(fresh(run('success', verified, 'required', [status('success', verified)])), true);
  refused(run('success', verified, 'required', [status('error', incomplete)]), /GitHub recorded error/u);
  refused(run('error', incomplete, 'not-required', [status('success', verified)]), /GitHub recorded success/u);
  refused(run('error', incomplete, 'not-required', [status('error', '2026-12-03 Qualification incomplete')]),
    /different dated observation/u);
  refused(run('error', incomplete, 'not-required', [status('error', incomplete, asset + '2')]),
    /different dated observation/u);
  passed(run('error', incomplete, 'not-required', [status('pending', 'Source admitted'),
    status('error', incomplete)]));
  // Delivery may not have published any status yet: wait for it, as before.
  passed(run('error', incomplete, 'not-required', [{sha, statuses: []}, status('error', incomplete)]));
  refused(run('success', verified, 'required', [status('success', verified)], 1), /Delivery incomplete/u);
});

test('activation asks its one JS owner with the commissioned inventory and the scenario size', (t) => {
  const source = fs.readFileSync(installer, 'utf8');
  const heredoc = /<<'NODE'\n([\s\S]*?)\nNODE\n/u.exec(source.slice(source.indexOf('\nactivate() {\n')));
  assert.ok(heredoc, 'activate keeps its custody program');
  assert.match(heredoc[1], /= nightlyActivation\(observed, readNightlyCommissionedInventory\(\),\s+nightlyPhysicalScenarioConfig\(\)\.size\);/u);
  assert.match(heredoc[1], /decision\.activation === NIGHTLY_ACTIVATION\.INCOMPLETE\) \{\s+throw new Error/u);
  // Every answer the shell acts on is the decision's own field, never a literal.
  assert.match(heredoc[1], /activation: decision\.activation, state: decision\.state,\s+description: decision\.description,\s+corpusProof: decision\.corpusProof\}\)/u);
  const program = path.join(fixture(t), 'custody.mjs');
  fs.writeFileSync(program, heredoc[1]);
  passed(spawnSync(process.execPath, ['--check', program], execution));
  // The rule has one owner: no phase reason is spelled in the shell.
  assert.doesNotMatch(source, /no-commissioned-workers|insufficient-independent-hosts/u);
});
