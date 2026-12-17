// Regression and adversarial tests for the canonical GCP host bootstrap owner
// (`gcp-bench-host-bootstrap.js` and `provision-gcp.sh --bootstrap`).
// Covers ISO-8601 `Z`/offset timestamp parsing, closed serial-console host-key
// verification, OpenSSH hashed/multi-host `known_hosts` updates, ControlMaster=no
// isolation across `usermod -aG docker` -> `docker info`, POSIX `/bin/sh`-safe
// Google Artifact Registry metadata-token login, and fail-closed readback/CLI
// refusals. Evidence ceiling: mocked gcloud/ssh/ssh-keyscan plus real `/bin/sh`.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHmac} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  BOOTSTRAP_FAILURE,
  artifactRegistryHostOf,
  bootstrapGcpBenchmarkHosts,
  buildArtifactRegistryLoginCommand,
  buildDockerGrantCommand,
  buildIsolatedBootstrapSshArgs,
  extractSerialConsoleHostKeys,
  matchVerifiedHostKeys,
  parseIsoTimestampToEpochSeconds,
  updateKnownHostsFile,
} from '../gcp-bench-host-bootstrap.js';
import {
  MapConstructor,
  arrayEvery,
  arrayIncludes,
  arrayJoin,
  arrayMap,
  arrayPush,
  dateParse,
  jsonParse,
  jsonStringify,
  mapGet,
  stringEndsWith,
  stringIncludes,
  stringSplit,
  stringStartsWith,
  stringTrim,
  toNumber,
} from '../real-product-captured-intrinsics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PROVISION_SCRIPT = path.join(ROOT, 'docs/benchmarks/cloud/provision-gcp.sh');
const BASH = stringTrim(spawnSync('sh', ['-c', 'command -v bash'], {encoding: 'utf8'}).stdout);

const KEY_ED = 'AAAAC3NzaC1lZDI1NTE5AAAAIMockVerifiedKeyForHostBootstrapTest0001';
const KEY_ECDSA = 'AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBMockEcdsa0002';
const KEY_OLD = 'AAAAC3NzaC1lZDI1NTE5AAAAIMockOldBootKeyBeforeReboot0000000000003';
const KEY_WRONG = 'AAAAC3NzaC1lZDI1NTE5AAAAIMockWrongUnverifiedHostKey000000000099';
const FIXED_NOW_MS = dateParse('2026-12-17T19:00:00Z');
const AR_IMAGE =
  `europe-north1-docker.pkg.dev/bench-proj/lagrange-bench/lagrange@sha256:${'a'.repeat(64)}`;
const HUB_IMAGE = `psvensson/lagrange@sha256:${'b'.repeat(64)}`;

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-bootstrap-test-'));
  const sshKey = path.join(dir, 'id_test');
  fs.writeFileSync(sshKey, 'mock-private-key\n', {mode: 0o600});
  const knownHostsPath = path.join(dir, '.ssh', 'known_hosts');
  const readbackDir = path.join(dir, 'readbacks');
  return {dir, sshKey, knownHostsPath, readbackDir};
}

function makeInstanceReadback({
  name,
  internalIp = '10.166.0.1',
  externalIp = '34.88.1.1',
  maxRunDurationSeconds = 2400,
  terminationTimestamp = '2026-12-17T20:05:26.930742Z',
  autoDelete = true,
  terminationAction = 'DELETE',
}) {
  return {
    name,
    disks: [{boot: true, autoDelete, name}],
    scheduling: {
      maxRunDuration: {seconds: String(maxRunDurationSeconds)},
      instanceTerminationAction: terminationAction,
    },
    networkInterfaces: [{
      networkIP: internalIp,
      accessConfigs: [{natIP: externalIp}],
    }],
    resourceStatus: {
      scheduling: {terminationTimestamp},
    },
  };
}

function makeSerialOutput(keys = [{type: 'ssh-ed25519', key: KEY_ED}]) {
  const body = arrayMap(keys, (item, i) =>
    `[   11.20${i + 2}] cloud-init[901]: ${item.type} ${item.key} root@vm`);
  return arrayJoin([
    '[   11.201] cloud-init[901]: -----BEGIN SSH HOST KEY KEYS-----',
    ...body,
    '[   11.209] cloud-init[901]: -----END SSH HOST KEY KEYS-----',
  ], '\n');
}

function makeHashedKnownHostToken(host, saltText) {
  const salt = Buffer.from(saltText, 'utf8');
  const digest = createHmac('sha1', salt).update(host, 'utf8').digest('base64');
  return `|1|${salt.toString('base64')}|${digest}`;
}

function hasControlMasterIsolation(args) {
  const joined = arrayJoin(args, ' ');
  return stringIncludes(joined, '-o ControlMaster=no') &&
    stringIncludes(joined, '-o ControlPath=none') &&
    stringIncludes(joined, '-o ControlPersist=no');
}

function handleMockSsh(args, hostState, recordedSshCalls) {
  arrayPush(recordedSshCalls, args);
  const target = args[args.length - 2];
  const remoteCmd = args[args.length - 1];
  const ip = stringSplit(target, '@')[1];
  const state = mapGet(hostState, ip);
  const isolated = hasControlMasterIsolation(args);
  if (!isolated && state.multiplexedGroupSnapshot === null) {
    state.multiplexedGroupSnapshot = state.inDockerGroup;
  }
  const effectiveDockerGroup = isolated ? state.inDockerGroup : state.multiplexedGroupSnapshot;
  if (stringIncludes(remoteCmd, 'usermod -aG docker')) {
    state.inDockerGroup = true;
    return {exitCode: 0, stdout: '', stderr: ''};
  }
  if (stringIncludes(remoteCmd, 'docker info')) {
    if (!effectiveDockerGroup) {
      return {exitCode: 1, stdout: '', stderr: 'permission denied on /var/run/docker.sock'};
    }
    return {exitCode: 0, stdout: '27.5.1\n', stderr: ''};
  }
  if (stringIncludes(remoteCmd, 'docker login -u oauth2accesstoken')) {
    arrayPush(state.registryLogins, remoteCmd);
    return {exitCode: 0, stdout: '', stderr: ''};
  }
  return {exitCode: 1, stdout: '', stderr: `unexpected remote command: ${remoteCmd}`};
}

function createHappyBootstrapRunner(ips, hostState, recordedSshCalls, recordedKeyscans = []) {
  return async (cmd, args) => {
    if (cmd === 'gcloud' && args[2] === 'describe') {
      const vmName = args[3];
      const parts = stringSplit(vmName, '-');
      const idx = toNumber(parts[parts.length - 1]) - 1;
      const terminationTimestamp = idx === 1 ?
        '2026-12-17T19:40:00.123456Z' : '2026-12-17T19:45:00.000000Z';
      return {
        exitCode: 0,
        stdout: jsonStringify(makeInstanceReadback({
          name: vmName,
          internalIp: `10.166.0.${idx + 1}`,
          externalIp: ips[idx],
          terminationTimestamp,
        })),
        stderr: '',
      };
    }
    if (cmd === 'gcloud' && args[2] === 'get-serial-port-output') {
      return {exitCode: 0, stdout: makeSerialOutput(), stderr: ''};
    }
    if (cmd === 'ssh-keyscan') {
      arrayPush(recordedKeyscans, args);
      const ip = args[args.length - 1];
      return {exitCode: 0, stdout: `${ip} ssh-ed25519 ${KEY_ED}\n`, stderr: ''};
    }
    if (cmd === 'ssh') return handleMockSsh(args, hostState, recordedSshCalls);
    return {exitCode: 1, stdout: '', stderr: `unexpected command: ${cmd}`};
  };
}

function makeDescribeOk(ipPrefix = '34.88.20.') {
  return (args) => {
    const vmName = args[3];
    const idx = stringEndsWith(vmName, '-1') ? 0 : 1;
    return {
      exitCode: 0,
      stdout: jsonStringify(makeInstanceReadback({
        name: vmName,
        internalIp: `10.166.0.${idx + 1}`,
        externalIp: `${ipPrefix}${idx + 1}`,
      })),
      stderr: '',
    };
  };
}

function makeBaseBootstrapOpts(ws, overrides = {}) {
  return {
    project: 'bench-proj',
    zone: 'europe-north1-a',
    clusterPrefix: 'lg-neg',
    sshHosts: '34.88.20.1,34.88.20.2',
    sshUser: 'bench',
    sshKey: ws.sshKey,
    expectedMaxRunDurationSeconds: 2400,
    knownHostsPath: ws.knownHostsPath,
    lagrangeImage: AR_IMAGE,
    hostKeyMaxAttempts: 1,
    dockerMaxAttempts: 1,
    pollIntervalMs: 1,
    ...overrides,
  };
}

function writeMockProvisionBin(bin, sshLog, terminationTimestamp = '2034-12-31T23:00:00.500000Z') {
  fs.mkdirSync(bin, {recursive: true});
  fs.writeFileSync(path.join(bin, 'gcloud'), arrayJoin([
    '#!/usr/bin/env bash',
    'if [ "$3" = "describe" ]; then',
    '  vm="$4"',
    '  if [[ "$vm" == *-1 ]]; then ip="34.88.30.1"; iip="10.166.0.1"; else ip="34.88.30.2"; iip="10.166.0.2"; fi',
    `  printf '{"name":"%s","disks":[{"boot":true,"autoDelete":true}],"scheduling":{"maxRunDuration":{"seconds":"2400"},"instanceTerminationAction":"DELETE"},"networkInterfaces":[{"networkIP":"%s","accessConfigs":[{"natIP":"%s"}]}],"resourceStatus":{"scheduling":{"terminationTimestamp":"${terminationTimestamp}"}}}' "$vm" "$iip" "$ip"`,
    '  exit 0',
    'fi',
    'if [ "$3" = "get-serial-port-output" ]; then',
    `  printf -- '-----BEGIN SSH HOST KEY KEYS-----\\nssh-ed25519 ${KEY_ED} root@vm\\n-----END SSH HOST KEY KEYS-----\\n'`,
    '  exit 0',
    'fi',
    'exit 1',
  ], '\n') + '\n', {mode: 0o755});

  fs.writeFileSync(path.join(bin, 'ssh-keyscan'), arrayJoin([
    '#!/usr/bin/env bash',
    'ip="${!#}"',
    `printf '%s ssh-ed25519 ${KEY_ED}\\n' "$ip"`,
  ], '\n') + '\n', {mode: 0o755});

  fs.writeFileSync(path.join(bin, 'ssh'), arrayJoin([
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> ${jsonStringify(sshLog)}`,
    'cmd="${!#}"',
    'if [[ "$cmd" == *"docker info"* ]]; then printf "27.5.1\\n"; fi',
    'exit 0',
  ], '\n') + '\n', {mode: 0o755});
}

test('parseIsoTimestampToEpochSeconds accepts GCP Z microseconds and offsets, rejects invalid',
  () => {
    assert.equal(
      parseIsoTimestampToEpochSeconds('2026-12-17T20:05:26.930742Z', 'ts'),
      Math.floor(dateParse('2026-12-17T20:05:26.930742Z') / 1000),
    );
    assert.equal(
      parseIsoTimestampToEpochSeconds('2026-12-18T02:00:00+01:00', 'approval'),
      Math.floor(dateParse('2026-12-18T01:00:00Z') / 1000),
    );
    for (const bad of [
      '',
      '   ',
      '2026-12-17T20:05:26',
      '2026-02-30T00:00:00Z',
      '2026-12-17T25:00:00Z',
      '2026-12-17T20:05:26+25:00',
      'not-a-timestamp',
    ]) {
      assert.throws(
        () => parseIsoTimestampToEpochSeconds(bad, 'ts'),
        (error) => error.code === BOOTSTRAP_FAILURE.INVALID_INPUT,
        `expected invalid timestamp refusal for ${jsonStringify(bad)}`,
      );
    }
  });

test('serial key extraction requires a closed block, takes latest closed block, and flags partial mismatch',
  () => {
    const unclosed = arrayJoin([
      '-----BEGIN SSH HOST KEY KEYS-----',
      `ssh-ed25519 ${KEY_ED} root@vm`,
    ], '\n');
    assert.deepEqual(extractSerialConsoleHostKeys(unclosed), []);

    const multiBlock = arrayJoin([
      makeSerialOutput([{type: 'ssh-ed25519', key: KEY_OLD}]),
      makeSerialOutput([
        {type: 'ssh-ed25519', key: KEY_ED},
        {type: 'ecdsa-sha2-nistp256', key: KEY_ECDSA},
      ]),
      '-----BEGIN SSH HOST KEY KEYS-----',
      `ssh-ed25519 ${KEY_WRONG} root@vm`,
    ], '\n');
    const latest = extractSerialConsoleHostKeys(multiBlock);
    assert.deepEqual(latest, [
      {type: 'ssh-ed25519', key: KEY_ED},
      {type: 'ecdsa-sha2-nistp256', key: KEY_ECDSA},
    ]);

    const ok = matchVerifiedHostKeys(latest, `34.88.1.1 ssh-ed25519 ${KEY_ED}\n`, '34.88.1.1');
    assert.equal(ok.scannedCount, 1);
    assert.equal(ok.mismatchedCount, 0);
    assert.deepEqual(ok.matched, [{type: 'ssh-ed25519', key: KEY_ED}]);

    const partial = matchVerifiedHostKeys(latest, arrayJoin([
      `34.88.1.1 ssh-ed25519 ${KEY_ED}`,
      `34.88.1.1 ssh-ed25519 ${KEY_WRONG}`,
    ], '\n'), '34.88.1.1');
    assert.equal(partial.scannedCount, 2);
    assert.equal(partial.mismatchedCount, 1);
    assert.equal(partial.matched.length, 1);

    assert.equal(artifactRegistryHostOf(AR_IMAGE), 'europe-north1-docker.pkg.dev');
    assert.equal(artifactRegistryHostOf('-bad-docker.pkg.dev/p/r@sha256:00'), null);
    assert.equal(artifactRegistryHostOf('docker.pkg.dev/p/r@sha256:00'), null);
    assert.equal(artifactRegistryHostOf(HUB_IMAGE), null);
    assert.equal(artifactRegistryHostOf(null), null);
  });

test('updateKnownHostsFile replaces hashed, bracketed, tab-delimited, and multi-host entries cleanly',
  () => {
    const ws = makeTempWorkspace();
    try {
      fs.mkdirSync(path.dirname(ws.knownHostsPath), {recursive: true});
      const hashedPlain = makeHashedKnownHostToken('34.88.1.1', 'salt-plain-0001');
      const hashedPort = makeHashedKnownHostToken('[34.88.1.1]:22', 'salt-port-0002');
      const hashedOther = makeHashedKnownHostToken('10.0.0.77', 'salt-other-0003');
      fs.writeFileSync(ws.knownHostsPath, arrayJoin([
        '# operator comment',
        '10.0.0.99 ssh-ed25519 AAAAC3KeepMe',
        `${hashedOther} ssh-ed25519 AAAAC3KeepHashed`,
        `34.88.1.1\tssh-ed25519\t${KEY_WRONG}`,
        `[34.88.1.1]:22 ssh-ed25519 ${KEY_WRONG}`,
        `${hashedPlain} ssh-ed25519 ${KEY_WRONG}`,
        `${hashedPort} ssh-ed25519 ${KEY_WRONG}`,
        'unrelated.example.com,34.88.1.1 ssh-ed25519 AAAAC3KeepShared',
        '@cert-authority 34.88.1.1,keep.example.com ssh-ed25519 AAAAC3KeepCa',
      ], '\n') + '\n');

      updateKnownHostsFile(ws.knownHostsPath, '34.88.1.1', [{type: 'ssh-ed25519', key: KEY_ED}]);
      const updated = stringSplit(stringTrim(fs.readFileSync(ws.knownHostsPath, 'utf8')), '\n');
      assert.deepEqual(updated, [
        '# operator comment',
        '10.0.0.99 ssh-ed25519 AAAAC3KeepMe',
        `${hashedOther} ssh-ed25519 AAAAC3KeepHashed`,
        'unrelated.example.com ssh-ed25519 AAAAC3KeepShared',
        '@cert-authority keep.example.com ssh-ed25519 AAAAC3KeepCa',
        `34.88.1.1 ssh-ed25519 ${KEY_ED}`,
      ]);
      const siblings = fs.readdirSync(path.dirname(ws.knownHostsPath));
      assert.deepEqual(siblings, ['known_hosts']);
    } finally {
      fs.rmSync(ws.dir, {recursive: true, force: true});
    }
  });

test('command builders quote spaces, use sudo -n, and AR login executes safely under real /bin/sh',
  () => {
    const ws = makeTempWorkspace();
    try {
      const spacedKnownHosts = path.join(ws.dir, 'dir with spaces', 'known_hosts');
      const spacedArgs = buildIsolatedBootstrapSshArgs({
        sshKey: ws.sshKey, knownHostsPath: spacedKnownHosts,
      });
      assert.equal(hasControlMasterIsolation(spacedArgs), true);
      assert.equal(arrayIncludes(spacedArgs, 'BatchMode=yes'), true);
      assert.equal(arrayIncludes(spacedArgs, 'StrictHostKeyChecking=yes'), true);
      assert.equal(arrayIncludes(spacedArgs, `UserKnownHostsFile="${spacedKnownHosts}"`), true);

      assert.throws(
        () => buildIsolatedBootstrapSshArgs({sshKey: ws.sshKey, knownHostsPath: '/tmp/bad"path'}),
        (error) => error.code === BOOTSTRAP_FAILURE.INVALID_INPUT,
      );

      const grantCmd = buildDockerGrantCommand('bench');
      assert.equal(stringIncludes(grantCmd, 'LC_ALL=C'), true);
      assert.equal(stringIncludes(grantCmd, 'sudo -n usermod -aG docker \'bench\''), true);

      const arCmd = buildArtifactRegistryLoginCommand('europe-north1-docker.pkg.dev');
      const bin = path.join(ws.dir, 'ar-bin');
      fs.mkdirSync(bin, {recursive: true});
      const dockerArgsFile = path.join(ws.dir, 'docker.args');
      const dockerStdinFile = path.join(ws.dir, 'docker.stdin');
      const token = 'ya29.mock-secret-oauth-token-98765';

      fs.writeFileSync(path.join(bin, 'curl'), arrayJoin([
        '#!/usr/bin/env bash',
        'if [ "${MOCK_CURL_FAIL:-0}" = "1" ]; then echo "metadata unavailable" >&2; exit 22; fi',
        `printf '{"access_token":"%s","expires_in":3599}' ${jsonStringify(token)}`,
      ], '\n') + '\n', {mode: 0o755});

      fs.writeFileSync(path.join(bin, 'docker'), arrayJoin([
        '#!/usr/bin/env bash',
        `printf '%s\\n' "$*" > ${jsonStringify(dockerArgsFile)}`,
        `cat > ${jsonStringify(dockerStdinFile)}`,
        'echo "Login Succeeded"',
      ], '\n') + '\n', {mode: 0o755});

      const okRun = spawnSync('/bin/sh', ['-c', arCmd], {
        encoding: 'utf8',
        env: {PATH: `${bin}:${process.env.PATH}`},
      });
      assert.equal(okRun.status, 0, okRun.stderr);
      assert.equal(stringIncludes(okRun.stdout, token), false, 'token must not leak to stdout');
      assert.equal(stringIncludes(okRun.stderr, token), false, 'token must not leak to stderr');
      const recordedArgs = fs.readFileSync(dockerArgsFile, 'utf8');
      assert.equal(stringIncludes(recordedArgs, 'https://europe-north1-docker.pkg.dev'), true);
      assert.equal(stringIncludes(recordedArgs, token), false, 'token must not appear in argv');
      assert.equal(fs.readFileSync(dockerStdinFile, 'utf8'), token);

      const failRun = spawnSync('/bin/sh', ['-c', arCmd], {
        encoding: 'utf8',
        env: {PATH: `${bin}:${process.env.PATH}`, MOCK_CURL_FAIL: '1'},
      });
      assert.notEqual(failRun.status, 0, 'pipefail must propagate curl failure under /bin/sh');
    } finally {
      fs.rmSync(ws.dir, {recursive: true, force: true});
    }
  });

test('bootstrap enforces ControlMaster=no isolation, clamps STOP_EPOCH, and skips login for non-AR images',
  async () => {
    const ws = makeTempWorkspace();
    try {
      const ips = ['34.88.10.1', '34.88.10.2', '34.88.10.3'];
      const makeState = () => new MapConstructor(arrayMap(ips, (ip, idx) => [ip, {
        vmName: `lg-test-${idx + 1}`,
        inDockerGroup: false,
        multiplexedGroupSnapshot: null,
        registryLogins: [],
      }]));

      const arState = makeState();
      const arSshCalls = [];
      const keyscans = [];
      const arSummary = await bootstrapGcpBenchmarkHosts({
        project: 'bench-proj',
        zone: 'europe-north1-a',
        clusterPrefix: 'lg-test',
        sshHosts: arrayJoin(ips, ','),
        sshUser: 'bench',
        sshKey: ws.sshKey,
        expectedMaxRunDurationSeconds: 2400,
        readbackDir: ws.readbackDir,
        knownHostsPath: ws.knownHostsPath,
        lagrangeImage: AR_IMAGE,
        approvalExpiresAt: '2026-12-17T19:30:00Z',
        hostKeyMaxAttempts: 2,
        dockerMaxAttempts: 2,
        pollIntervalMs: 1,
      }, {
        runProcess: createHappyBootstrapRunner(ips, arState, arSshCalls, keyscans),
        sleep: async () => {},
        nowMs: () => FIXED_NOW_MS,
      });

      assert.equal(arSummary.status, 'bootstrapped');
      // Approval expiry (19:30Z) clamps below earliest VM termination (19:40Z).
      assert.equal(arSummary.stopEpoch, Math.floor(dateParse('2026-12-17T19:30:00Z') / 1000));
      assert.equal(arSummary.registryAuthHost, 'europe-north1-docker.pkg.dev');
      assert.equal(arSummary.hosts[0].registryAuthenticated, true);
      assert.equal(arSummary.hosts[1].registryAuthenticated, true);
      assert.equal(arSummary.hosts[2].role, 'client');
      assert.equal(arSummary.hosts[2].registryAuthenticated, false);
      assert.equal(arrayEvery(arSshCalls, hasControlMasterIsolation), true);
      assert.equal(arrayEvery(keyscans, (args) => args[args.length - 2] === '--'), true);
      for (const name of ['lg-test-1.json', 'lg-test-2.json', 'lg-test-3.json']) {
        assert.equal(fs.existsSync(path.join(ws.readbackDir, name)), true);
      }

      for (const lagrangeImage of [HUB_IMAGE, null]) {
        const state = makeState();
        const sshCalls = [];
        const summary = await bootstrapGcpBenchmarkHosts({
          project: 'bench-proj',
          zone: 'europe-north1-a',
          clusterPrefix: 'lg-test',
          sshHosts: arrayJoin(ips, ','),
          sshUser: 'bench',
          sshKey: ws.sshKey,
          expectedMaxRunDurationSeconds: 2400,
          knownHostsPath: ws.knownHostsPath,
          lagrangeImage,
          approvalExpiresAt: '2026-12-18T02:00:00+01:00',
          hostKeyMaxAttempts: 2,
          dockerMaxAttempts: 2,
          pollIntervalMs: 1,
        }, {
          runProcess: createHappyBootstrapRunner(ips, state, sshCalls),
          sleep: async () => {},
          nowMs: () => FIXED_NOW_MS,
        });
        assert.equal(summary.registryAuthHost, null);
        assert.equal(summary.stopEpoch, Math.floor(dateParse('2026-12-17T19:40:00.123456Z') / 1000));
        assert.equal(arrayEvery(summary.hosts, (h) => h.registryAuthenticated === false), true);
        assert.equal(
          arrayEvery(sshCalls, (args) => !stringIncludes(args[args.length - 1], 'docker login')),
          true,
        );
      }
    } finally {
      fs.rmSync(ws.dir, {recursive: true, force: true});
    }
  });

test('bootstrap fails closed immediately on partial host-key mismatch, ENOENT, and unclosed serial block',
  async () => {
    const ws = makeTempWorkspace();
    const describeOk = makeDescribeOk();
    const hooks = {sleep: async () => {}, nowMs: () => FIXED_NOW_MS};
    try {
      let keyscanAttempts = 0;
      await assert.rejects(
        bootstrapGcpBenchmarkHosts(makeBaseBootstrapOpts(ws, {hostKeyMaxAttempts: 5}), {
          ...hooks,
          runProcess: async (cmd, args) => {
            if (cmd === 'gcloud' && args[2] === 'describe') return describeOk(args);
            if (cmd === 'gcloud') return {exitCode: 0, stdout: makeSerialOutput(), stderr: ''};
            if (cmd === 'ssh-keyscan') {
              keyscanAttempts += 1;
              const ip = args[args.length - 1];
              return {
                exitCode: 0,
                stdout: `${ip} ssh-ed25519 ${KEY_ED}\n${ip} ssh-ed25519 ${KEY_WRONG}\n`,
                stderr: '',
              };
            }
            return {exitCode: 0, stdout: '', stderr: ''};
          },
        }),
        (error) => error.code === BOOTSTRAP_FAILURE.HOST_KEY_MISMATCH,
      );
      assert.equal(keyscanAttempts, 2, 'must abort immediately on first attempt per host without retrying');

      let enoentAttempts = 0;
      await assert.rejects(
        bootstrapGcpBenchmarkHosts(makeBaseBootstrapOpts(ws, {hostKeyMaxAttempts: 5}), {
          ...hooks,
          runProcess: async (cmd, args) => {
            if (cmd === 'gcloud' && args[2] === 'describe') return describeOk(args);
            if (cmd === 'gcloud') return {exitCode: 0, stdout: makeSerialOutput(), stderr: ''};
            if (cmd === 'ssh-keyscan') {
              enoentAttempts += 1;
              return {exitCode: 1, errnoCode: 'ENOENT', stdout: '', stderr: 'spawn ssh-keyscan ENOENT'};
            }
            return {exitCode: 0, stdout: '', stderr: ''};
          },
        }),
        (error) => error.code === BOOTSTRAP_FAILURE.HOST_KEY_UNAVAILABLE &&
          stringIncludes(error.message, 'not found'),
      );
      assert.equal(enoentAttempts, 2, 'ENOENT must fail immediately without retry loops');

      await assert.rejects(
        bootstrapGcpBenchmarkHosts(makeBaseBootstrapOpts(ws, {hostKeyMaxAttempts: 1}), {
          ...hooks,
          runProcess: async (cmd, args) => {
            if (cmd === 'gcloud' && args[2] === 'describe') return describeOk(args);
            if (cmd === 'gcloud') return {exitCode: 0, stdout: makeSerialOutput(), stderr: ''};
            if (cmd === 'ssh-keyscan') {
              return {exitCode: 255, stdout: '', stderr: 'Connection refused'};
            }
            return {exitCode: 0, stdout: '', stderr: ''};
          },
        }),
        (error) => error.code === BOOTSTRAP_FAILURE.HOST_KEY_UNAVAILABLE &&
          stringIncludes(error.message, 'ssh-keyscan exit 255') &&
          stringIncludes(error.message, 'Connection refused'),
      );

      await assert.rejects(
        bootstrapGcpBenchmarkHosts(makeBaseBootstrapOpts(ws, {hostKeyMaxAttempts: 1}), {
          ...hooks,
          runProcess: async (cmd, args) => {
            if (cmd === 'gcloud' && args[2] === 'describe') return describeOk(args);
            return {
              exitCode: 0,
              stdout: `-----BEGIN SSH HOST KEY KEYS-----\nssh-ed25519 ${KEY_ED} root@vm\n`,
              stderr: '',
            };
          },
        }),
        (error) => error.code === BOOTSTRAP_FAILURE.HOST_KEY_UNAVAILABLE,
      );
    } finally {
      fs.rmSync(ws.dir, {recursive: true, force: true});
    }
  });

test('bootstrap rejects invalid inputs, readback contract violations, docker denial, and AR errors',
  async () => {
    const ws = makeTempWorkspace();
    const describeOk = makeDescribeOk();
    const hooks = {sleep: async () => {}, nowMs: () => FIXED_NOW_MS};
    try {
      for (const badOverrides of [
        {expectedMaxRunDurationSeconds: '0'},
        {expectedMaxRunDurationSeconds: 'abc'},
        {sshHosts: '34.88.20.1,34.88.20.1'},
        {sshHosts: 'not-an-ip,34.88.20.2'},
        {approvalExpiresAt: ''},
      ]) {
        await assert.rejects(
          bootstrapGcpBenchmarkHosts(makeBaseBootstrapOpts(ws, badOverrides), {
            ...hooks,
            runProcess: async () => {
              throw new Error('must reject invalid input before calling gcloud');
            },
          }),
          (error) => error.code === BOOTSTRAP_FAILURE.INVALID_INPUT,
        );
      }

      const readbackMutations = [
        {name: 'wrong-vm-name'},
        {autoDelete: false},
        {terminationAction: 'STOP'},
        {maxRunDurationSeconds: 1800},
        {internalIp: ''},
        {externalIp: '34.88.99.99'},
        {terminationTimestamp: ''},
        {terminationTimestamp: '2026-12-17T20:05:26'},
      ];
      for (const mutation of readbackMutations) {
        await assert.rejects(
          bootstrapGcpBenchmarkHosts(makeBaseBootstrapOpts(ws), {
            ...hooks,
            runProcess: async (_cmd, args) => ({
              exitCode: 0,
              stdout: jsonStringify(makeInstanceReadback({
                name: args[3],
                internalIp: '10.166.0.1',
                externalIp: stringEndsWith(args[3], '-1') ? '34.88.20.1' : '34.88.20.2',
                ...mutation,
              })),
              stderr: '',
            }),
          }),
          (error) => error.code === BOOTSTRAP_FAILURE.READBACK_CONTRACT_VIOLATION,
          `expected READBACK_CONTRACT_VIOLATION for ${jsonStringify(mutation)}`,
        );
      }

      const passKeysRunner = (sshHandler) => async (cmd, args) => {
        if (cmd === 'gcloud' && args[2] === 'describe') return describeOk(args);
        if (cmd === 'gcloud') return {exitCode: 0, stdout: makeSerialOutput(), stderr: ''};
        if (cmd === 'ssh-keyscan') {
          return {exitCode: 0, stdout: `${args[args.length - 1]} ssh-ed25519 ${KEY_ED}\n`, stderr: ''};
        }
        return sshHandler(args[args.length - 1]);
      };

      await assert.rejects(
        bootstrapGcpBenchmarkHosts(makeBaseBootstrapOpts(ws), {
          ...hooks,
          runProcess: passKeysRunner((remoteCmd) => (
            stringIncludes(remoteCmd, 'docker info') ?
              {exitCode: 1, stdout: '', stderr: 'permission denied'} :
              {exitCode: 0, stdout: '', stderr: ''}
          )),
        }),
        (error) => error.code === BOOTSTRAP_FAILURE.DOCKER_ACCESS_FAILED,
      );

      await assert.rejects(
        bootstrapGcpBenchmarkHosts(makeBaseBootstrapOpts(ws), {
          ...hooks,
          runProcess: passKeysRunner((remoteCmd) => {
            if (stringIncludes(remoteCmd, 'docker info')) return {exitCode: 0, stdout: '27.5.1\n', stderr: ''};
            if (stringIncludes(remoteCmd, 'docker login')) return {exitCode: 1, stdout: '', stderr: '403 Forbidden'};
            return {exitCode: 0, stdout: '', stderr: ''};
          }),
        }),
        (error) => error.code === BOOTSTRAP_FAILURE.REGISTRY_AUTH_FAILED,
      );

      await assert.rejects(
        bootstrapGcpBenchmarkHosts(makeBaseBootstrapOpts(ws, {approvalExpiresAt: '2026-12-17T18:59:59Z'}), {
          ...hooks,
          runProcess: async (_cmd, args) => describeOk(args),
        }),
        (error) => error.code === BOOTSTRAP_FAILURE.EXPIRED_STOP_WINDOW,
      );
    } finally {
      fs.rmSync(ws.dir, {recursive: true, force: true});
    }
  });

test('provision-gcp.sh --bootstrap enforces CLI validation, pure JSON stdout, and strict SSH flags',
  () => {
    const ws = makeTempWorkspace();
    try {
      const bin = path.join(ws.dir, 'bin');
      const sshLog = path.join(ws.dir, 'ssh.log');
      const approvalPath = path.join(ws.dir, 'approval.json');
      fs.writeFileSync(approvalPath, jsonStringify({expiresAt: '2035-01-01T00:00:00Z'}));
      writeMockProvisionBin(bin, sshLog);

      const baseEnv = {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: ws.dir,
        PROJECT_ID: 'bench-proj',
        ZONE: 'europe-north1-a',
        CLUSTER_PREFIX: 'lg-sh',
        SSH_HOSTS: '34.88.30.1,34.88.30.2',
        SSH_USER: 'bench',
        SSH_KEY: ws.sshKey,
        VM_MAX_RUN_DURATION_SECONDS: '2400',
      };

      const missingKey = spawnSync(BASH, [PROVISION_SCRIPT, '--bootstrap'], {
        encoding: 'utf8',
        env: {...baseEnv, SSH_KEY: ''},
      });
      assert.equal(missingKey.status, 2);
      assert.match(missingKey.stderr, /SSH_KEY is not set/u);

      const badDuration = spawnSync(BASH, [PROVISION_SCRIPT, '--bootstrap'], {
        encoding: 'utf8',
        env: {...baseEnv, VM_MAX_RUN_DURATION_SECONDS: '0'},
      });
      assert.equal(badDuration.status, 2);
      assert.match(badDuration.stderr, /bootstrap_invalid_input/u);

      for (const badCliArgs of [
        ['--approval-expires-at', ''],
        ['--approval-file', approvalPath, '--approval-expires-at', '2035-01-01T00:00:00Z'],
        ['--format', 'json', '--format', 'exports'],
        ['--lagrange-image', '--format', 'json'],
      ]) {
        const res = spawnSync(BASH, [PROVISION_SCRIPT, '--bootstrap', ...badCliArgs], {
          encoding: 'utf8',
          env: baseEnv,
        });
        assert.equal(res.status, 2, `expected exit 2 for ${jsonStringify(badCliArgs)}: ${res.stderr}`);
      }

      const exportsRun = spawnSync(BASH, [
        PROVISION_SCRIPT, '--bootstrap',
        '--readback-dir', ws.readbackDir,
        '--lagrange-image', AR_IMAGE,
        '--approval-file', approvalPath,
        '--known-hosts-file', ws.knownHostsPath,
      ], {encoding: 'utf8', env: baseEnv});
      assert.equal(exportsRun.status, 0, exportsRun.stderr);
      const expectedStop = Math.floor(dateParse('2034-12-31T23:00:00.500000Z') / 1000);
      assert.equal(stringIncludes(exportsRun.stdout, `export STOP_EPOCH="${expectedStop}"`), true);
      assert.equal(
        stringIncludes(exportsRun.stdout, 'export STOP_TIMESTAMP="2034-12-31T23:00:00.000Z"'),
        true,
      );

      const sshLines = stringSplit(stringTrim(fs.readFileSync(sshLog, 'utf8')), '\n');
      assert.ok(sshLines.length >= 5, 'expected grant + verify on both VMs plus AR login on data VM');
      for (const line of sshLines) {
        assert.equal(stringIncludes(line, 'ControlMaster=no'), true, line);
        assert.equal(stringIncludes(line, 'ControlPath=none'), true, line);
        assert.equal(stringIncludes(line, 'ControlPersist=no'), true, line);
        assert.equal(stringIncludes(line, 'BatchMode=yes'), true, line);
        assert.equal(stringIncludes(line, 'StrictHostKeyChecking=yes'), true, line);
        assert.equal(stringIncludes(line, `UserKnownHostsFile=${ws.knownHostsPath}`), true, line);
      }

      const jsonRun = spawnSync(BASH, [
        PROVISION_SCRIPT, '--bootstrap',
        '--format', 'json',
        '--lagrange-image', AR_IMAGE,
        '--approval-file', approvalPath,
        '--known-hosts-file', ws.knownHostsPath,
      ], {encoding: 'utf8', env: baseEnv});
      assert.equal(jsonRun.status, 0, jsonRun.stderr);
      assert.equal(stringStartsWith(stringTrim(jsonRun.stdout), '{'), true, jsonRun.stdout);
      assert.equal(stringIncludes(jsonRun.stderr, '[gcp] Bootstrapping'), true, jsonRun.stderr);
      const parsed = jsonParse(jsonRun.stdout);
      assert.equal(parsed.status, 'bootstrapped');
      assert.equal(parsed.stopEpoch, expectedStop);

      const badReadbackBin = path.join(ws.dir, 'bad-readback-bin');
      writeMockProvisionBin(badReadbackBin, sshLog, '');
      const badReadback = spawnSync(BASH, [
        PROVISION_SCRIPT, '--bootstrap', '--known-hosts-file', ws.knownHostsPath,
      ], {
        encoding: 'utf8',
        env: {...baseEnv, PATH: `${badReadbackBin}:${process.env.PATH}`},
      });
      assert.equal(badReadback.status, 1, 'readback contract violation must exit 1, not usage exit 2');
      assert.match(badReadback.stderr, /bootstrap_readback_contract_violation/u);
    } finally {
      fs.rmSync(ws.dir, {recursive: true, force: true});
    }
  });
