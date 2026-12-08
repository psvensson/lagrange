// GCP provisioning witnessed through the production entrypoint: the real CLI
// (`run-comparative-benchmarks.mjs --execution-target gcp --provision`, as
// provision-gcp.sh --place runs it), then the real campaign entry (the same CLI
// without --provision) on the same hosts. Only the remote executor (`ssh`) and
// the controller's `git push` are scripted (comparative-benchmark-fake-remote-
// hosts-fixture.js); the manifest, the harness identity (the real git HEAD),
// the image requirement, provisioning, host preparation and the campaign's own
// checks run as in production. Negative twins: the same hosts without
// provisioning make the campaign refuse with image_unavailable,
// load_generator_commit_absent and (TiDB arm) offline_cache_incomplete.
// Evidence ceiling: nothing runs on GCP; no docker, registry or npm runs.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {gitProcessEnvironment} from '../../../../scripts/checks/git-process-environment.js';
import {measureCheckoutSourceFingerprint} from '../../../../src/diagnostics/runtime-content-fingerprint.js';
import {execGit} from '../../../../scripts/checks/git-invocation.js';

import {
  COMPARATIVE_SMOKE_PROFILE,
  buildCampaignSpendPreflight,
  buildComparativeCampaignManifest,
} from '../comparative-benchmark-campaign-manifest.js';
import {buildFixtureHeader} from '../comparative-benchmark-fixtures.js';
import {campaignImagesByRole} from '../comparative-benchmark-host-preparation.js';
import {
  INTER_NODE_PATH,
  SUBSTRATE_KIND,
  buildSubstrateDescriptor,
} from '../raw-observation-research-fields.js';
import {validateCampaignHeader} from '../raw-observation-record.js';
import {
  createRemoteWorkloadRunner,
  prepareLoadGeneratorCheckout,
} from '../comparative-benchmark-workload-call-site.js';
import {
  createFakeRemoteHosts,
  lockfileTarballs,
  runFakeProcess,
} from './comparative-benchmark-fake-remote-hosts-fixture.js';
import {
  arrayFilter,
  arrayFindIndex,
  arrayIncludes,
  arrayMap,
  arraySome,
  arrayEvery,
  stringIncludes,
  stringReplace,
  stringTrim,
} from '../real-product-captured-intrinsics.js';
import {fixedLocaleCommand} from '../real-product-remote-shell.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const RUNNER = path.join(ROOT, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs');
const DATA = ['10.20.0.1', '10.20.0.2', '10.20.0.3'];
const CLIENT = '10.20.0.9';
const CHECKOUT = '/srv/lagrange-campaign';
// The operator's key: every ssh connection, the campaign's and the commit
// push's (through GIT_SSH_COMMAND, read by a shell), must offer it.
const SSH_KEY = '/keys/bench key';
const LAGRANGE = `psvensson/lagrange@sha256:${'e'.repeat(64)}`;
const TARGETS = ['lagrange', 'tidb-tikv', 'pg-single-primary'];
const COMMON = ['--execution-target', 'gcp', '--hosts', [...DATA, CLIENT].join(','),
  '--ssh-user', 'bench', '--ssh-key', SSH_KEY, '--client-checkout', CHECKOUT, '--client-node', '/opt/node/bin/node',
  '--lagrange-image', LAGRANGE, '--targets', TARGETS.join(','),
  '--vm-image-family', 'ubuntu-2404-lts-amd64', '--vm-image-project', 'ubuntu-os-cloud',
  '--vm-boot-disk-size', '50GB', '--vm-boot-disk-type', 'pd-ssd',
  '--vm-firewall-allow', 'tcp:1-65535,udp:1-65535,icmp'];
const VM = {imageFamily: 'ubuntu-2404-lts-amd64', imageProject: 'ubuntu-os-cloud',
  bootDiskSize: '50GB', bootDiskType: 'pd-ssd', firewallAllow: 'tcp:1-65535,udp:1-65535,icmp'};
const REFUSALS = ['image_unavailable', 'load_generator_commit_absent', 'offline_cache_incomplete'];
const HEAD = stringTrim(execGit(['rev-parse', 'HEAD'], {cwd: ROOT,
  encoding: 'utf8'}));
const REQUIRED = campaignImagesByRole({targets: TARGETS, lagrangeImage: LAGRANGE});

function createSpendEnvForCampaign(campaignId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-entry-spend-'));
  const candidate = {
    productCommitSha: HEAD,
    harnessCommitSha: HEAD,
    artifactIdentity: LAGRANGE,
  };
  const manifest = buildComparativeCampaignManifest({
    campaignId,
    profile: COMPARATIVE_SMOKE_PROFILE,
    targets: TARGETS,
  });
  const plan = buildCampaignSpendPreflight({
    manifest,
    project: 'bench-entry-project',
    clusterPrefix: `entry-${campaignId}`,
    campaignAllocationId: `alloc-${campaignId}`,
    candidate,
  });
  const approval = {
    approvalId: `appr-${campaignId}`,
    approved: true,
    approvedBy: 'operator:test',
    approvedAt: '2026-11-30T00:00:00Z',
    expiresAt: '2030-01-01T00:00:00Z',
    approvedPlanDigest: plan.planDigest,
    manifestDigest: manifest.manifestDigest,
    project: 'bench-entry-project',
    account: 'bench-operator@example.iam.gserviceaccount.com',
    zone: plan.zone,
    stageId: plan.stageId,
    campaignAllocationId: plan.campaignAllocationId,
    clusterPrefix: plan.topology.clusterPrefix,
    candidate,
    approvedMaxUsd: plan.costEstimate.conservativeUpperBoundTotalUsd + 5,
    approvedMaxVmHours: plan.vmHourAccounting.totalClusterVmHours + 5,
    approvedMaxLifetimeSeconds: plan.providerLifetimeContract.vmMaxRunDurationSeconds,
    approvedMaxAttempts: 1,
    allowAutomaticBillableRetries: false,
  };
  const quota = {availableCpus: 64, availableInstances: 16, availableSsdGb: 2048};
  const approvalFile = path.join(dir, 'approval.json');
  const planFile = path.join(dir, 'plan.json');
  const manifestFile = path.join(dir, 'manifest.json');
  const quotaFile = path.join(dir, 'quota.json');
  fs.writeFileSync(approvalFile, JSON.stringify(approval));
  fs.writeFileSync(planFile, JSON.stringify(plan));
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.writeFileSync(quotaFile, JSON.stringify(quota));
  return {
    GCP_SPEND_APPROVAL_FILE: approvalFile,
    GCP_SPEND_PLAN_FILE: planFile,
    GCP_SPEND_MANIFEST_FILE: manifestFile,
    GCP_SPEND_QUOTA_FILE: quotaFile,
    GCP_PROJECT_ID: 'bench-entry-project',
    GCP_ACCOUNT: 'bench-operator@example.iam.gserviceaccount.com',
    GCP_ZONE: plan.zone,
    CLUSTER_PREFIX: plan.topology.clusterPrefix,
  };
}

function cli(fake, args) {
  const idIndex = arrayFindIndex(args, (arg) => arg === '--campaign-id');
  const campaignId = idIndex >= 0 ? args[idIndex + 1] : 'bench-prov-default';
  const withId = idIndex >= 0 ? args : ['--campaign-id', campaignId, ...args];
  const spendEnv = createSpendEnvForCampaign(campaignId);
  return spawnSync(process.execPath, [RUNNER, ...COMMON, ...withId], {cwd: ROOT,
    encoding: 'utf8', env: {...fake.env, ...spendEnv}, timeout: 120000});
}

function hosts() {
  return createFakeRemoteHosts([...DATA, CLIENT], {sshKey: SSH_KEY});
}

function commandsOn(state, ip, pattern) {
  return arrayFilter(state.log, (entry) => entry.ip === ip && pattern.test(entry.command));
}

function pulled(state, ip) {
  return arrayMap(commandsOn(state, ip, /^docker pull --quiet /u), (entry) =>
    /^docker pull --quiet '?([^' ]+)'? /u.exec(entry.command)[1]);
}

// The campaign's entry on the same hosts; the scripted hosts stop it at the
// first command after its host preparation.
function campaign(fake) {
  const result = cli(fake, ['--campaign-id', 'bench-entry-1']);
  return {result, state: fake.state(), stderr: result.stderr};
}

test('--provision places, through the real CLI, exactly what the campaign checks for; the ' +
  'campaign then passes its whole host preparation', () => {
  assert.match(HEAD, /^[0-9a-f]{40}$/u);
  const fake = hosts();
  const placed = cli(fake, ['--provision']);
  assert.equal(placed.status, 0, placed.stderr);
  const state = fake.state();
  assert.deepEqual(state.unscripted, []);
  // Docker is checked on every host before anything is placed.
  const firstPlacement = arrayFindIndex(state.log, (entry) =>
    !/^docker info /u.test(entry.command));
  assert.equal(firstPlacement, DATA.length + 1);
  assert.deepEqual(
    arrayMap(state.log.slice(0, firstPlacement), (entry) => entry.ip).sort(),
    [...DATA, CLIENT].sort(),
  );
  // Every required image, by the exact reference, on every host of its role.
  for (const ip of DATA) assert.deepEqual(pulled(state, ip).sort(), [...REQUIRED.data].sort());
  assert.deepEqual(pulled(state, CLIENT), REQUIRED.client);
  // The harness commit is the controller's HEAD: pushed, then checked out.
  assert.deepEqual(state.pushes, [{url: `ssh://bench@${CLIENT}${CHECKOUT}`,
    refspec: `+${HEAD}:refs/bench/harness`}]);
  // The push connected with the campaign's ssh options and the operator's key.
  assert.deepEqual(state.sshRefused, []);
  assert.equal(state.receivePacks.length, 1);
  assert.equal(state.receivePacks[0].command, `git-receive-pack '${CHECKOUT}'`);
  assert.equal(state.receivePacks[0].options.i, SSH_KEY);
  assert.ok(arrayIncludes(state.receivePacks[0].options.o, 'BatchMode=yes'));
  assert.ok(arrayIncludes(state.receivePacks[0].options.o, 'ControlMaster=no'));
  assert.ok(arrayIncludes(state.receivePacks[0].options.o, 'ControlPath=none'));
  assert.ok(arrayIncludes(state.receivePacks[0].options.o, 'ControlPersist=no'));
  const checkout = commandsOn(state, CLIENT, /git checkout --detach --quiet /u);
  assert.equal(checkout.length, 1);
  assert.ok(stringIncludes(checkout[0].command, HEAD));
  assert.equal(state.hosts[CLIENT].head, HEAD);
  // The checkout's install, then every lockfile tarball into the npm cache.
  assert.equal(commandsOn(state, CLIENT, / npm ci 2>&1/u).length, 1);
  const added = arrayMap(commandsOn(state, CLIENT, /npm cache add /u), (entry) =>
    /npm cache add '?([^' ]+)'? /u.exec(entry.command)[1]);
  assert.deepEqual([...added].sort(), [...lockfileTarballs()].sort());
  assert.equal(state.hosts[CLIENT].modules, true);
  // The record states, per host, the VM image named and what was observed.
  const record = JSON.parse(placed.stdout).provisioned;
  assert.equal(record.client.head, HEAD);
  for (const entry of [...record.data, record.client]) {
    assert.deepEqual(entry.vm, VM);
    assert.equal(entry.dockerServer, '27.5.1');
    assert.ok(arrayEvery(entry.images, (image) => /^sha256:[0-9a-f]{64}$/u.test(image.imageId)));
  }
  assert.deepEqual(arrayMap(record.data, (entry) => entry.host), DATA);
  assert.equal(record.client.git, 'git version 2.43.0');
  assert.equal(record.client.node, 'v22.23.2');

  const after = campaign(fake);
  assert.equal(after.result.status !== 0 && after.state.pastPreparation, true, after.stderr);
  for (const code of REFUSALS) assert.ok(!stringIncludes(after.stderr, code), after.stderr);
  const install = commandsOn(after.state, CLIENT, /npm ci --offline --prefix /u);
  assert.equal(install[install.length - 1].exitCode, 0, 'the campaign\'s offline install');
  assert.deepEqual(after.state.unscripted, []);
});

test('negative twins: without provisioning the campaign refuses with image_unavailable, ' +
  'load_generator_commit_absent and, for the TiDB arm, offline_cache_incomplete', async () => {
  const fresh = hosts();
  const noImages = campaign(fresh);
  assert.match(noImages.stderr, /^image_unavailable: /mu);
  assert.equal(noImages.state.pastPreparation, false);

  const imagesOnly = hosts();
  imagesOnly.update((state) => {
    for (const ip of DATA) state.hosts[ip].images = [...REQUIRED.data];
    state.hosts[CLIENT].images = [...REQUIRED.client];
  });
  const noCommit = campaign(imagesOnly);
  assert.match(noCommit.stderr, /^load_generator_commit_absent: /mu);
  assert.equal(arraySome(noCommit.state.log, (entry) =>
    stringIncludes(entry.command, 'worktree add')), false);

  const noCache = hosts();
  noCache.update((state) => {
    for (const ip of DATA) state.hosts[ip].images = [...REQUIRED.data];
    state.hosts[CLIENT].images = [...REQUIRED.client];
    state.hosts[CLIENT].commits = [HEAD];
    state.hosts[CLIENT].head = HEAD;
  });
  const uncached = campaign(noCache);
  assert.equal(uncached.state.pastPreparation, true, uncached.stderr);
  const install = commandsOn(uncached.state, CLIENT, /npm ci --offline --prefix /u);
  assert.equal(install[install.length - 1].exitCode, 1);
  // The TiDB arm's refusal is raised when its workload runs, after a deployment
  // the scripted hosts do not perform: the campaign's own preparation and
  // workload runner, over the same scripted executor, refuse it.
  const sshRun = async (ip, _opts, command) => runInProcess(noCache, ip, command);
  const host = {ip: CLIENT, repoPath: CHECKOUT, nodePath: '/opt/node/bin/node'};
  const prepared = await prepareLoadGeneratorCheckout({sshRun, opts: {}, host,
    harnessCommit: HEAD, campaignId: 'bench-entry-2'});
  assert.equal(prepared.host.driverInstall.missing.length, 1);
  assert.ok(arrayIncludes(lockfileTarballs(), prepared.host.driverInstall.missing[0]));
  const manifest = buildComparativeCampaignManifest({campaignId: 'bench-entry-2',
    profile: COMPARATIVE_SMOKE_PROFILE, targets: ['tidb-tikv']});
  await assert.rejects(createRemoteWorkloadRunner({sshRun, opts: {}, host: prepared.host,
    harnessCommit: HEAD, campaignId: 'bench-entry-2'})({system: 'tidb-tikv'}, manifest.runs[0]),
  (error) => error.diagnostic?.reason === 'offline_cache_incomplete');
});

// The fixture's ssh answer, in process, for the consumer half of the cache twin,
// to the command as the campaign's ssh runner sends it.
function runInProcess(fake, ip, command) {
  const writes = [];
  const write = process.stdout.write;
  process.env.FAKE_REMOTE_HOSTS_STATE = fake.env.FAKE_REMOTE_HOSTS_STATE;
  process.stdout.write = (chunk) => writes.push(String(chunk)) > 0;
  let code;
  try {
    code = runFakeProcess('ssh', ['-o', 'BatchMode=yes', `bench@${ip}`,
      fixedLocaleCommand(command)]);
  } finally {
    process.stdout.write = write;
  }
  if (code !== 0) throw new Error(`exit ${code}: ${writes.join('')}`);
  return writes.join('');
}

test('provisioning failures through the CLI: docker is checked everywhere first; nothing ' +
  'is placed after a failed placement; a pull that does not place the image fails the ' +
  'campaign\'s own re-check', () => {
  const noDocker = hosts();
  noDocker.update((state) => {
    state.hosts[DATA[1]].docker = false;
  });
  const unreachable = cli(noDocker, ['--provision']);
  assert.match(unreachable.stderr, /^provisioning_docker_unreachable: .*10\.20\.0\.2/mu);
  assert.equal(arraySome(noDocker.state().log, (entry) =>
    /^docker pull/u.test(entry.command)), false);

  const refused = hosts();
  refused.update((state) => {
    state.hosts[DATA[2]].refusePull = 'pingcap/tikv:v8.5.8';
  });
  const notPlaced = cli(refused, ['--provision']);
  assert.notEqual(notPlaced.status, 0);
  assert.ok(!stringIncludes(notPlaced.stdout, 'provisioned'), notPlaced.stdout);
  assert.match(notPlaced.stderr, /^provisioning_image_not_placed: .*pingcap\/tikv:v8\.5\.8.*10\.20\.0\.3/mu);
  assert.equal(ranOn(refused.state(), DATA[2], /^docker image inspect /u), false,
    'post-pull verification must not run on a host after pull refusal');

  const lossy = hosts();
  lossy.update((state) => {
    state.hosts[DATA[0]].lossyPulls = ['mysql:8.4.11'];
  });
  const unverified = cli(lossy, ['--provision']);
  assert.match(unverified.stderr, /^image_unavailable: image mysql:8\.4\.11 is not on 10\.20\.0\.1/mu);

  const partialCache = hosts();
  const [first] = lockfileTarballs();
  partialCache.update((state) => {
    state.hosts[CLIENT].lossyCacheAdds = [first];
  });
  const unseeded = cli(partialCache, ['--provision']);
  assert.match(unseeded.stderr, /^provisioning_cache_not_seeded: /mu);
  assert.ok(stringIncludes(unseeded.stderr, first));
});

// Every provisioning failure branch, through the real CLI: the typed code and
// its named fields, the failed step is the last thing that ran on its host, and
// provisioning never reports success.
function provisionFailing(change, args = []) {
  const fake = hosts();
  fake.update(change);
  const result = cli(fake, ['--provision', ...args]);
  assert.notEqual(result.status, 0);
  assert.ok(!stringIncludes(result.stdout, 'provisioned'), result.stdout);
  return {stderr: result.stderr, state: fake.state()};
}

function ranOn(state, ip, pattern) {
  return arraySome(state.log, (entry) => entry.ip === ip && pattern.test(entry.command));
}

test('a failed root npm ci is provisioning_dependencies_not_installed; nothing after it runs',
  () => {
    const {stderr, state} = provisionFailing((s) => {
      s.hosts[CLIENT].npmCiFails = true;
    });
    assert.match(stderr, new RegExp('^provisioning_dependencies_not_installed: npm ci failed in ' +
      `${CHECKOUT} on 10\\.20\\.0\\.9$`, 'mu'));
    assert.match(stderr, /^diagnostic: .*"host":"10\.20\.0\.9".*Unable to authenticate/mu);
    assert.equal(ranOn(state, CLIENT, /npm cache add|npm ci --offline/u), false);
    assert.equal(state.hosts[CLIENT].modules, false);
  });

test('a refused cache add is provisioning_cache_not_seeded naming it; no offline install', () => {
  const [, second] = lockfileTarballs();
  const {stderr, state} = provisionFailing((s) => {
    s.hosts[CLIENT].refuseCacheAdd = second;
  });
  assert.match(stderr, new RegExp(`^provisioning_cache_not_seeded: could not add ${
    stringReplace(second, /[.*+?^${}()|[\]\\/]/gu, '\\$&')} `, 'mu'));
  assert.ok(commandsOn(state, CLIENT, /npm cache add /u).length >= 1);
  assert.equal(ranOn(state, CLIENT, /npm ci --offline/u), false);
});

test('a refused checkout and a checkout that lands elsewhere are provisioning_commit_not_placed ' +
  'at their step; the install never runs', () => {
  const refused = provisionFailing((s) => {
    s.hosts[CLIENT].refuseCheckout = true;
  });
  assert.match(refused.stderr, new RegExp('^provisioning_commit_not_placed: could not check out ' +
    `the harness commit ${HEAD} in ${CHECKOUT} on 10\\.20\\.0\\.9: error: Your local changes`, 'mu'));
  assert.match(refused.stderr, /^diagnostic: .*"step":"check out"/mu);
  assert.equal(ranOn(refused.state, CLIENT, / npm ci 2>&1/u), false);
  const elsewhere = 'f'.repeat(40);
  const moved = provisionFailing((s) => {
    s.hosts[CLIENT].checkoutLandsOn = elsewhere;
  });
  assert.match(moved.stderr, new RegExp(`^provisioning_commit_not_placed: checkout ${CHECKOUT} ` +
    `on 10\\.20\\.0\\.9 is at ${elsewhere}, not the harness commit ${HEAD}$`, 'mu'));
  assert.equal(ranOn(moved.state, CLIENT, / npm ci 2>&1/u), false);
});

test('with --lagrange-image-content the data hosts are re-checked by content: content they do ' +
  'not hold is image_unavailable before anything is placed on the load generator', () => {
  const content = `sha256:${'0'.repeat(64)}`;
  const {stderr, state} = provisionFailing(() => {}, ['--lagrange-image-content', content]);
  assert.match(stderr, /^image_unavailable: pinned image on 10\.20\.0\.1: reference_content_mismatch$/mu);
  assert.deepEqual(state.pushes, []);
  assert.equal(ranOn(state, CLIENT, /^docker pull|git (init|checkout)|npm /u), false);
});

test('the load generator\'s git and Node are checked before anything is placed: absent is ' +
  'provisioning_tool_unavailable, below the engines floor provisioning_node_below_floor', () => {
  const noGit = provisionFailing((s) => {
    s.hosts[CLIENT].gitMissing = true;
  });
  assert.match(noGit.stderr, /^provisioning_tool_unavailable: git is not usable on the load generator 10\.20\.0\.9 /mu);
  assert.equal(arraySome(noGit.state.log, (entry) => /^docker pull/u.test(entry.command)), false);
  const oldNode = provisionFailing((s) => {
    s.hosts[CLIENT].nodeVersion = 'v20.11.0';
  });
  assert.match(oldNode.stderr, /^provisioning_node_below_floor: Node v20\.11\.0 at \/opt\/node\/bin\/node on the load generator 10\.20\.0\.9 is below the engines floor \d+\.\d+\.\d+$/mu);
  assert.equal(arraySome(oldNode.state.log, (entry) => /^docker pull/u.test(entry.command)), false);
});

test('campaign CLI binds the expected boot source to the requested product revision before host work',
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-revision-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const runner = path.join(root, path.relative(ROOT, RUNNER));
    fs.mkdirSync(path.dirname(runner), {recursive: true});
    fs.copyFileSync(RUNNER, runner);
    for (const dir of ['test', 'scripts']) fs.symlinkSync(path.join(ROOT, dir), path.join(root, dir));
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(root, 'package.json'));
    fs.mkdirSync(path.join(root, 'src/diagnostics'), {recursive: true});
    for (const name of ['source-fingerprint.js', 'runtime-content-fingerprint.js']) {
      const file = path.join('src/diagnostics', name);
      fs.copyFileSync(path.join(ROOT, file), path.join(root, file));
    }
    const git = (...args) => stringTrim(execGit(args, {cwd: root, encoding: 'utf8',
      env: gitProcessEnvironment()}));
    const commit = () => {
      git('add', '.');
      git('-c', 'user.name=Witness', '-c', 'user.email=witness@example.org',
        '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    const old = commit();
    const oldFingerprint = await measureCheckoutSourceFingerprint(root);
    fs.writeFileSync(path.join(root, 'src/build.js'), 'export default 1;\n');
    const product = commit();
    fs.writeFileSync(path.join(root, 'harness.txt'), 'harness-only change\n');
    assert.notEqual(commit(), product);

    const touches = path.join(root, 'ssh-called');
    fs.writeFileSync(path.join(root, 'ssh'), '#!/bin/sh\ntouch "$SSH_WITNESS"\nexit 1\n',
      {mode: 0o755});
    const invoke = (args) => spawnSync(process.execPath, [runner, ...args], {
      cwd: root, encoding: 'utf8', timeout: 30000,
      env: {...gitProcessEnvironment(), EXECUTION_TARGET: 'lab', SSH_WITNESS: touches,
        PATH: root + path.delimiter + process.env.PATH},
    });
    const negative = (args, reason) => {
      const result = invoke(args);
      assert.ok(result.status > 0, result.stderr);
      assert.match(result.stderr, reason);
      assert.equal(fs.existsSync(touches), false);
    };
    const stale = ['--lagrange-revision', old];
    const mismatch = /identity_unverified: requested image revision contradicts/u;
    negative(['--dry-run', '--from-recorded-facts', ...stale], mismatch);
    negative([...COMMON, '--provision', ...stale], mismatch);
    negative([...COMMON, '--dry-run', '--lagrange-revision', product,
      '--lagrange-src-fingerprint', oldFingerprint], mismatch);
    const external = ['--lagrange-revision', 'f'.repeat(40)];
    negative([...COMMON, '--dry-run', ...external], /external image revision requires/u);
    for (const args of [
      ['--lagrange-revision', product],
      [...stale, '--lagrange-src-fingerprint', oldFingerprint],
      [...external, '--lagrange-src-fingerprint', oldFingerprint],
    ]) {
      const result = invoke([...COMMON, '--dry-run', ...args]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).executionTarget, 'gcp');
    }
  });

const PREPARED_VM_ARGS = Object.freeze([
  '--vm-host-mode', 'prepared',
  '--vm-image-name', 'lagrange-bench-host-ubuntu2404-20261208',
  '--vm-image-id', '9876543210123456789',
  '--vm-image-family', 'lagrange-bench-host-ubuntu2404',
  '--vm-image-project', 'bench-project',
  '--vm-boot-disk-size', '50GB',
  '--vm-boot-disk-type', 'pd-ssd',
  '--vm-firewall-allow', 'tcp:1-65535,udp:1-65535,icmp',
]);
const PREPARED_COMMON = Object.freeze([
  '--execution-target', 'gcp', '--hosts', [...DATA, CLIENT].join(','),
  '--ssh-user', 'bench', '--ssh-key', SSH_KEY, '--client-checkout', CHECKOUT,
  '--client-node', '/opt/node/bin/node', '--lagrange-image', LAGRANGE,
  '--targets', TARGETS.join(','), ...PREPARED_VM_ARGS,
]);

function cliWithArgs(fake, baseArgs, extraArgs) {
  const idIndex = arrayFindIndex(extraArgs, (arg) => arg === '--campaign-id');
  const campaignId = idIndex >= 0 ? extraArgs[idIndex + 1] : 'bench-prov-prepared';
  const withId = idIndex >= 0 ? extraArgs : ['--campaign-id', campaignId, ...extraArgs];
  const spendEnv = createSpendEnvForCampaign(campaignId);
  return spawnSync(process.execPath, [RUNNER, ...baseArgs, ...withId], {
    cwd: ROOT, encoding: 'utf8', env: {...fake.env, ...spendEnv}, timeout: 120000,
  });
}

test('prepared --provision checks git, node (>= floor) and curl without installing anything, records hostMode/imageName/imageId in vm, and preserves content digest & commit checks', () => {
  const fake = hosts();
  const placed = cliWithArgs(fake, PREPARED_COMMON, ['--provision']);
  assert.equal(placed.status, 0, placed.stderr);
  const state = fake.state();
  assert.deepEqual(state.unscripted, []);
  assert.equal(arraySome(state.log, (entry) => /\bapt(-get)?\b/u.test(entry.command)), false);
  assert.equal(commandsOn(state, CLIENT, /^curl --version 2>&1;/u).length, 1);

  const record = JSON.parse(placed.stdout).provisioned;
  const expectedVm = {
    hostMode: 'prepared',
    imageName: 'lagrange-bench-host-ubuntu2404-20261208',
    imageId: '9876543210123456789',
    imageFamily: 'lagrange-bench-host-ubuntu2404',
    imageProject: 'bench-project',
    bootDiskSize: '50GB',
    bootDiskType: 'pd-ssd',
    firewallAllow: 'tcp:1-65535,udp:1-65535,icmp',
  };
  for (const entry of [...record.data, record.client]) {
    assert.deepEqual(entry.vm, expectedVm);
  }
  assert.equal(record.client.curl, 'curl 8.5.0 (x86_64-pc-linux-gnu) libcurl/8.5.0');
  assert.equal(record.client.head, HEAD);

  // Content digest refusal still blocks client placement in prepared mode.
  const badDigestFake = hosts();
  const badDigest = cliWithArgs(
    badDigestFake,
    PREPARED_COMMON,
    ['--provision', '--lagrange-image-content', `sha256:${'0'.repeat(64)}`],
  );
  assert.notEqual(badDigest.status, 0);
  assert.match(badDigest.stderr, /^image_unavailable: pinned image on 10\.20\.0\.1: reference_content_mismatch$/mu);
  assert.deepEqual(badDigestFake.state().pushes, []);

  // Missing git, node, curl or below-floor node fail closed with typed codes before any pull.
  const toolFailures = [
    [(s) => {
      s.hosts[CLIENT].gitMissing = true;
    }, /^provisioning_tool_unavailable: git is not usable/mu],
    [(s) => {
      s.hosts[CLIENT].nodeMissing = true;
    }, /^provisioning_tool_unavailable: node is not usable/mu],
    [(s) => {
      s.hosts[CLIENT].curlMissing = true;
    }, /^provisioning_tool_unavailable: curl is not usable/mu],
    [(s) => {
      s.hosts[CLIENT].nodeVersion = 'v20.11.0';
    }, /^provisioning_node_below_floor: Node v20\.11\.0/mu],
  ];
  for (const [mutate, pattern] of toolFailures) {
    const f = hosts();
    f.update(mutate);
    const res = cliWithArgs(f, PREPARED_COMMON, ['--provision']);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, pattern);
    const s = f.state();
    assert.equal(arraySome(s.log, (entry) => /^docker pull/u.test(entry.command)), false);
    assert.equal(arraySome(s.log, (entry) => /\bapt(-get)?\b/u.test(entry.command)), false);
  }
});

test('incomplete or inconsistent --vm-host-mode / --vm-image-name / --vm-image-id flags are refused before any SSH call', () => {
  const baseDry = [
    '--execution-target', 'gcp', '--hosts', [...DATA, CLIENT].join(','),
    '--targets', 'lagrange', '--profile', 'research', '--storage-root', '/srv/r',
    '--lagrange-image', 'lagrange:0.0.0', '--dry-run',
  ];
  const invalidCases = [
    [['--vm-host-mode', 'unknown'], /--vm-host-mode must be standard or prepared/u],
    [['--vm-host-mode', 'prepared', '--vm-image-name', 'img-1', '--vm-image-id', '42',
      '--vm-image-project', 'ubuntu-os-cloud'], /refuses stock OS project ubuntu-os-cloud/u],
    [['--vm-host-mode', 'prepared', '--vm-image-project', 'bench-project'],
      /--vm-host-mode prepared requires --vm-image-name, --vm-image-id/u],
    [['--vm-image-name', 'img-1', '--vm-image-project', 'bench-project'],
      /--vm-image-name and --vm-image-id must be given together/u],
    [['--vm-image-id', '42', '--vm-image-project', 'bench-project'],
      /--vm-image-name and --vm-image-id must be given together/u],
    [['--vm-image-name', 'img-1', '--vm-image-id', '42'],
      /--vm-image-name and --vm-image-id require --vm-image-project/u],
    [['--vm-host-mode', 'standard', '--vm-image-name', 'img-1', '--vm-image-id', '42',
      '--vm-image-project', 'bench-project'], /require --vm-host-mode prepared/u],
    [['--vm-image-name', 'img-1', '--vm-image-id', '42',
      '--vm-image-project', 'ubuntu-os-cloud'], /require --vm-host-mode prepared/u],
  ];
  for (const [extra, pattern] of invalidCases) {
    const fake = hosts();
    const res = spawnSync(process.execPath, [RUNNER, ...baseDry, ...extra], {
      cwd: ROOT, encoding: 'utf8', env: fake.env, timeout: 30000,
    });
    assert.notEqual(res.status, 0, extra.join(' '));
    assert.match(res.stderr, pattern, extra.join(' '));
    assert.deepEqual(fake.state().log, [], 'no SSH calls on usage refusal');
  }
});

test('research --dry-run records substrate.hostImage cleanly and substrate descriptor/validator accept valid hostImage while preserving legacy records', () => {
  const baseDry = [
    '--execution-target', 'gcp', '--hosts', [...DATA, CLIENT].join(','),
    '--targets', 'lagrange', '--profile', 'research', '--storage-root', '/srv/r',
    '--campaign-id', 'bench-host-image-dry', '--lagrange-image', 'lagrange:0.0.0', '--dry-run',
  ];
  const preparedDry = spawnSync(process.execPath, [
    RUNNER, ...baseDry,
    '--vm-host-mode', 'prepared',
    '--vm-image-name', 'lagrange-bench-host-ubuntu2404-20261208',
    '--vm-image-id', '9876543210123456789',
    '--vm-image-family', 'lagrange-bench-host-ubuntu2404',
    '--vm-image-project', 'bench-project',
  ], {cwd: ROOT, encoding: 'utf8'});
  assert.equal(preparedDry.status, 0, preparedDry.stderr);
  const preparedPlan = JSON.parse(preparedDry.stdout);
  assert.deepEqual(preparedPlan.substrate.hostImage, {
    hostMode: 'prepared',
    imageProject: 'bench-project',
    imageFamily: 'lagrange-bench-host-ubuntu2404',
    imageName: 'lagrange-bench-host-ubuntu2404-20261208',
    imageId: '9876543210123456789',
  });

  // Standalone prepared image without family records imageFamily: null.
  const standaloneDry = spawnSync(process.execPath, [
    RUNNER, ...baseDry,
    '--vm-host-mode', 'prepared',
    '--vm-image-name', 'standalone-img-1',
    '--vm-image-id', '555',
    '--vm-image-project', 'bench-project',
  ], {cwd: ROOT, encoding: 'utf8'});
  assert.equal(standaloneDry.status, 0, standaloneDry.stderr);
  assert.deepEqual(JSON.parse(standaloneDry.stdout).substrate.hostImage, {
    hostMode: 'prepared',
    imageProject: 'bench-project',
    imageFamily: null,
    imageName: 'standalone-img-1',
    imageId: '555',
  });

  // Without VM image flags, substrate carries no hostImage (legacy compatibility).
  const legacyDry = spawnSync(process.execPath, [RUNNER, ...baseDry], {cwd: ROOT, encoding: 'utf8'});
  assert.equal(legacyDry.status, 0, legacyDry.stderr);
  assert.equal(Object.hasOwn(JSON.parse(legacyDry.stdout).substrate, 'hostImage'), false);

  // buildSubstrateDescriptor + validateCampaignHeader accept valid hostImage & reject malformed hostImage.
  const baseSubstrateInput = {
    kind: SUBSTRATE_KIND.GCP,
    interNodePath: INTER_NODE_PATH.VPC,
    hosts: arrayMap(DATA, (ip, idx) => ({
      hostId: ip, ip, bootId: `b-${idx}`, cpus: 4, memGb: 16, primaryIface: 'ens4', linkType: 'wired',
    })),
    loadGeneratorHostId: CLIENT,
    nodeHostMap: arrayMap(DATA, (ip, nodeIndex) => ({
      nodeIndex, hostId: ip, declaredHostId: `vm-${ip}`, machineHostName: `vm-${ip}`,
      declaredHostIdentity: 'observed',
    })),
    declaredHostCount: 3,
    storage: {root: '/srv/r', kind: 'bind'},
  };
  const validSub = buildSubstrateDescriptor({
    ...baseSubstrateInput,
    hostImage: preparedPlan.substrate.hostImage,
  });
  assert.deepEqual(validSub.hostImage, preparedPlan.substrate.hostImage);
  const headerWithHostImage = {
    ...buildFixtureHeader({campaignId: 'bench-host-image-hdr', targetIds: ['lagrange']}),
    substrate: validSub,
  };
  validateCampaignHeader(headerWithHostImage);
  const legacyHeader = {
    ...buildFixtureHeader({campaignId: 'bench-legacy-hdr', targetIds: ['lagrange']}),
    substrate: buildSubstrateDescriptor(baseSubstrateInput),
  };
  assert.equal(Object.hasOwn(legacyHeader.substrate, 'hostImage'), false);
  validateCampaignHeader(legacyHeader);

  assert.throws(() => buildSubstrateDescriptor({
    ...baseSubstrateInput,
    hostImage: {hostMode: 'prepared', imageProject: 'ubuntu-os-cloud', imageName: 'a', imageId: '1'},
  }), {code: 'refused_substrate_descriptor'});
  assert.throws(() => buildSubstrateDescriptor({
    ...baseSubstrateInput,
    hostImage: {imageProject: 'bench-project', imageName: 'a', imageId: '1'},
  }), {code: 'refused_substrate_descriptor'});
  assert.throws(() => validateCampaignHeader({
    ...headerWithHostImage,
    substrate: {...validSub, hostImage: {hostMode: 'prepared', imageProject: 'bench-project', imageName: 'a'}},
  }), /imageName and .*imageId/u);
  assert.throws(() => validateCampaignHeader({
    ...headerWithHostImage,
    substrate: {...validSub, hostImage: {imageProject: 'bench-project', imageName: 'a', imageId: '1'}},
  }), /requires hostMode=prepared/u);
});
