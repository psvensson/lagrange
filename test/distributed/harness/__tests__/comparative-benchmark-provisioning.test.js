// Owner decisions D1/D2 (2026-11-14): a campaign never obtains an image, the
// harness commit or a reference-client package itself; placing them is an
// explicit provisioning step. These tests hold provisioning's coverage to the
// campaign's own requirement: a host provisioned by it passes the campaign's
// own checks (ensureProductImages over campaignImagesByRole, the harness-commit
// probe, the offline reference-client install over its lockfile), a fresh host
// fails them, and every provisioning failure is typed and names what is
// missing. Evidence ceiling: the hosts are a scripted stand-in (a small state
// machine answering the same ssh commands); nothing runs on GCP.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  campaignImagesByRole,
  collectHostFacts,
  ensureProductImages,
  resolvePinnedImage,
} from '../comparative-benchmark-host-preparation.js';
import {contentIdentityOf} from '../real-product-identity.js';
import {
  comparativeProvisioningPlan,
  provisionComparativeHosts,
  readReferenceClientLock,
  referenceClientTarballs,
} from '../comparative-benchmark-provisioning.js';
import {prepareLoadGeneratorCheckout} from '../comparative-benchmark-workload-call-site.js';
import {COMPARATIVE_TARGET} from '../real-product-cluster-deployers.js';
import {
  arrayEvery,
  arrayFilter,
  arrayIncludes,
  arrayJoin,
  arrayMap,
  arraySome,
  objectKeys,
  stringIncludes,
  stringReplace,
} from '../real-product-captured-intrinsics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const LOCK = readReferenceClientLock(ROOT, 'HEAD');
const COMMIT = 'c'.repeat(40);
const REPO = '/srv/lagrange-campaign';
const LAGRANGE = `psvensson/lagrange@sha256:${'e'.repeat(64)}`;
const EXIT = '\n__exit_code=';
const DATA = [{ip: '10.0.0.1', role: 'data'}, {ip: '10.0.0.2', role: 'data'},
  {ip: '10.0.0.3', role: 'data'}];
const CLIENT = {ip: '10.0.0.9', role: 'client', repoPath: REPO, nodePath: '/opt/node/bin/node'};
const ALL_TARGETS = Object.values(COMPARATIVE_TARGET);

function exited(code, text = '') {
  return `${text}${EXIT}${code}`;
}

function quotedWord(command, pattern) {
  const match = pattern.exec(command);
  return match ? stringReplace(match[1], /^'|'$/gu, '') : null;
}

// One fresh host: no image, no checkout, an empty npm cache.
function freshHost() {
  return {images: new Set(), commits: new Set(), head: null, cache: new Set(), docker: true};
}

/**
 * A scripted stand-in for the hosts: it answers the ssh commands provisioning
 * and the campaign's checks send, from a per-host state that `docker pull`,
 * the commit push, `git checkout` and `npm cache add` change. Unknown commands
 * fail the test, so nothing is answered by accident.
 */
function createFakeHosts(ips) {
  const hosts = Object.fromEntries(arrayMap(ips, (ip) => [ip, freshHost()]));
  const calls = [];
  const rules = [
    [/^docker info /u, (state) => (state.docker ? exited(0, '27.5.1') :
      exited(1, 'permission denied while trying to connect to the Docker daemon socket'))],
    [/^docker pull /u, (state, command) => {
      state.images.add(quotedWord(command, /^docker pull --quiet (\S+) /u));
      return exited(0, 'sha256:pulled');
    }],
    [/^docker image inspect --format '\{\{\.Id\}\}' /u, (state, command) => {
      const image = quotedWord(command, /^docker image inspect --format '\{\{\.Id\}\}' (\S+) /u);
      return state.images.has(image) ? exited(0, `sha256:${'d'.repeat(64)}`) :
        exited(1, `Error: No such image: ${image}`);
    }],
    [/^git --version 2>&1/u, () => exited(0, 'git version 2.43.0')],
    [/^'[^']*' --version 2>&1/u, () => exited(0, 'v22.23.2')],
    [/git init --quiet/u, () => exited(0)],
    [/git checkout --detach --quiet/u, (state, command) => {
      const commit = quotedWord(command, /git checkout --detach --quiet (\S+)/u);
      if (!state.commits.has(commit)) return exited(1, `error: pathspec '${commit}' did not match`);
      state.head = commit;
      return exited(0);
    }],
    [/git cat-file -e/u, (state, command) => (state.commits.has(
      quotedWord(command, /git cat-file -e '([0-9a-f]+)\^\{commit\}'/u)) ? exited(0) :
      exited(128, 'fatal: Not a valid object name'))],
    [/git worktree add/u, (state) => state.head ?? 'no head'],
    [/rev-parse HEAD/u, (state) => exited(0, state.head ?? '')],
    [/npm cache add /u, (state, command) => {
      state.cache.add(quotedWord(command, /npm cache add (\S+) /u));
      return exited(0, '');
    }],
    [/npm ci --offline --prefix test\/distributed\/reference-client/u, (state) => {
      const missing = arrayFilter(referenceClientTarballs(LOCK),
        (tarball) => !state.cache.has(tarball.resolved));
      // npm 10 names only the first tarball its offline cache lacks.
      return missing.length === 0 ? exited(0, 'added 12 packages') : exited(1,
        `npm error request to ${missing[0].resolved} failed: cache mode is ` +
        '\'only-if-cached\' but no cached response is available.');
    }],
    [/ npm ci 2>&1/u, () => exited(0, 'added 900 packages')],
  ];
  async function sshRun(ip, _opts, command) {
    calls.push({ip, command});
    const state = hosts[ip];
    for (const [pattern, answer] of rules) {
      if (pattern.test(command)) return answer(state, command);
    }
    throw new Error(`fake host ${ip} has no answer for: ${command}`);
  }
  const pushHarnessCommit = async ({host, harnessCommit}) => {
    hosts[host.ip].commits.add(harnessCommit);
  };
  return {hosts, calls, sshRun, pushHarnessCommit};
}

function planFor(targets) {
  return comparativeProvisioningPlan({targets, lagrangeImage: LAGRANGE, harnessCommit: COMMIT,
    referenceClientLock: LOCK, vm: {imageFamily: 'f', imageProject: 'p', bootDiskSize: '50GB', bootDiskType: 'pd-ssd', firewallAllow: 'icmp'},
    nodeMinimum: '22.12.0'});
}

// The campaign's own preparation checks, exactly as runCampaign calls them.
async function campaignChecks(fake, targets) {
  const images = campaignImagesByRole({targets, lagrangeImage: LAGRANGE});
  await ensureProductImages({hosts: DATA, role: 'data', images: images.data,
    sshRun: fake.sshRun, opts: {}});
  await ensureProductImages({hosts: [CLIENT], role: 'client', images: images.client,
    sshRun: fake.sshRun, opts: {}});
  return prepareLoadGeneratorCheckout({sshRun: fake.sshRun, opts: {}, host: CLIENT,
    harnessCommit: COMMIT, campaignId: 'bench-x'});
}

function subsets(items) {
  return arrayFilter(arrayMap(Array.from({length: 2 ** items.length}, (_unused, mask) => mask),
    (mask) => arrayFilter(items, (_item, index) => (mask >> index) & 1)),
  (subset) => subset.length > 0);
}

test('the provisioning plan is the campaign\'s own requirement: images per role, the ' +
  'reference-client lockfile, the harness commit', () => {
  for (const targets of subsets(ALL_TARGETS)) {
    const plan = planFor(targets);
    assert.deepEqual(plan.images, campaignImagesByRole({targets, lagrangeImage: LAGRANGE}));
    assert.equal(plan.harnessCommit, COMMIT);
  }
  const locked = arrayFilter(objectKeys(LOCK.packages), (key) => key !== '');
  const tarballs = referenceClientTarballs(LOCK);
  assert.equal(tarballs.length, locked.length);
  assert.ok(arrayIncludes(arrayMap(tarballs, (tarball) => tarball.name), 'mysql2'));
  assert.ok(arrayEvery(tarballs, (tarball) => /^https:\/\/\S+\.tgz$/u.test(tarball.resolved) &&
    /^sha512-/u.test(tarball.integrity)));
});

test('a fresh host fails the campaign\'s checks; after provisioning every target set passes ' +
  'them with nothing left for the campaign to obtain', async () => {
  const fresh = createFakeHosts([...arrayMap(DATA, (host) => host.ip), CLIENT.ip]);
  await assert.rejects(campaignChecks(fresh, ALL_TARGETS),
    (error) => error.code === 'image_unavailable');
  for (const targets of subsets(ALL_TARGETS)) {
    const fake = createFakeHosts([...arrayMap(DATA, (host) => host.ip), CLIENT.ip]);
    const receipt = await provisionComparativeHosts({hosts: [...DATA, CLIENT],
      plan: planFor(targets), sshRun: fake.sshRun, opts: {},
      pushHarnessCommit: fake.pushHarnessCommit});
    const prepared = await campaignChecks(fake, targets);
    assert.equal(prepared.host.driverInstall.status, 'installed', arrayJoin(targets, ','));
    assert.equal(receipt.client.head, COMMIT);
    assert.equal(receipt.client.tarballs.length, referenceClientTarballs(LOCK).length);
    // Provisioning used the network on purpose; the campaign's checks did not.
    const pulls = arrayFilter(fake.calls, (call) => /^docker pull /u.test(call.command));
    const required = campaignImagesByRole({targets, lagrangeImage: LAGRANGE});
    assert.equal(pulls.length, DATA.length * required.data.length + required.client.length);
  }
});

test('each half of provisioning is needed: without the cache the TiDB arm\'s install ' +
  'misses a lockfile tarball; without the commit the campaign refuses', async () => {
  const fake = createFakeHosts([CLIENT.ip]);
  fake.hosts[CLIENT.ip].commits.add(COMMIT);
  fake.hosts[CLIENT.ip].head = COMMIT;
  const prepared = await prepareLoadGeneratorCheckout({sshRun: fake.sshRun, opts: {},
    host: CLIENT, harnessCommit: COMMIT, campaignId: 'bench-x'});
  assert.deepEqual(prepared.host.driverInstall.missing,
    [referenceClientTarballs(LOCK)[0].resolved]);
  const bare = createFakeHosts([CLIENT.ip]);
  await assert.rejects(prepareLoadGeneratorCheckout({sshRun: bare.sshRun, opts: {},
    host: CLIENT, harnessCommit: COMMIT, campaignId: 'bench-x'}),
  (error) => error.code === 'load_generator_commit_absent');
});

async function provisioningFailure(fake, targets = ALL_TARGETS) {
  return provisionComparativeHosts({hosts: [...DATA, CLIENT], plan: planFor(targets),
    sshRun: fake.sshRun, opts: {}, pushHarnessCommit: fake.pushHarnessCommit})
    .then(() => null, (error) => error);
}

test('provisioning failures are typed and name host, role and the missing item', async () => {
  const noDocker = createFakeHosts([...arrayMap(DATA, (host) => host.ip), CLIENT.ip]);
  noDocker.hosts['10.0.0.2'].docker = false;
  const unreachable = await provisioningFailure(noDocker);
  assert.equal(unreachable.code, 'provisioning_docker_unreachable');
  assert.deepEqual([unreachable.diagnostic.host, unreachable.diagnostic.role],
    ['10.0.0.2', 'data']);
  assert.equal(arraySome(noDocker.calls, (call) => call.ip === '10.0.0.2' &&
    /^docker pull/u.test(call.command)), false);

  const refusedPull = createFakeHosts([...arrayMap(DATA, (host) => host.ip), CLIENT.ip]);
  const pull = async (ip, opts, command) => (ip === '10.0.0.3' &&
    stringIncludes(command, 'pingcap/tikv') ? exited(1, 'toomanyrequests: rate limit') :
    refusedPull.sshRun(ip, opts, command));
  const notPlaced = await provisionComparativeHosts({hosts: [...DATA, CLIENT],
    plan: planFor(ALL_TARGETS), sshRun: pull, opts: {},
    pushHarnessCommit: refusedPull.pushHarnessCommit}).then(() => null, (error) => error);
  assert.equal(notPlaced.code, 'provisioning_image_not_placed');
  assert.deepEqual([notPlaced.diagnostic.host, notPlaced.diagnostic.role,
    notPlaced.diagnostic.image], ['10.0.0.3', 'data', 'pingcap/tikv:v8.5.8']);
  assert.match(notPlaced.message, /rate limit/u);

  const noPush = createFakeHosts([...arrayMap(DATA, (host) => host.ip), CLIENT.ip]);
  noPush.pushHarnessCommit = async () => {
    throw new Error('Permission denied (publickey)');
  };
  const notPushed = await provisioningFailure(noPush);
  assert.equal(notPushed.code, 'provisioning_commit_not_placed');
  assert.deepEqual([notPushed.diagnostic.host, notPushed.diagnostic.step,
    notPushed.diagnostic.harnessCommit], [CLIENT.ip, 'push', COMMIT]);
  assert.match(notPushed.message, /publickey/u);
});

test('a cache that does not serve the offline install fails provisioning, naming the tarballs',
  async () => {
    const fake = createFakeHosts([...arrayMap(DATA, (host) => host.ip), CLIENT.ip]);
    const [first] = referenceClientTarballs(LOCK);
    // `npm cache add` reports success yet the cache does not hold the tarball.
    const lossy = async (ip, opts, command) => (stringIncludes(command, 'npm cache add') &&
      stringIncludes(command, first.resolved) ? exited(0) : fake.sshRun(ip, opts, command));
    const failure = await provisionComparativeHosts({hosts: [...DATA, CLIENT],
      plan: planFor(ALL_TARGETS), sshRun: lossy, opts: {},
      pushHarnessCommit: fake.pushHarnessCommit}).then(() => null, (error) => error);
    assert.equal(failure.code, 'provisioning_cache_not_seeded');
    assert.deepEqual(failure.diagnostic.missing, [first.resolved]);
    assert.equal(failure.diagnostic.host, CLIENT.ip);
  });

// The provisioning script places, it does not describe: its placement step
// runs the runner's provisioning mode with the operator's campaign options.
test('the runner\'s provisioning mode is GCP only, separate from --dry-run, and needs an ' +
  'absolute client checkout', () => {
  const runner = path.join(ROOT, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs');
  const run = (args) => spawnSync(process.execPath, [runner, ...args],
    {encoding: 'utf8', cwd: ROOT, env: {...process.env, EXECUTION_TARGET: ''}});
  const hostsOnly = ['--execution-target', 'gcp', '--provision',
    '--hosts', '10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.9'];
  const vm = ['--vm-image-family', 'f', '--vm-image-project', 'p', '--vm-boot-disk-size', '50GB',
    '--vm-boot-disk-type', 'pd-ssd', '--vm-firewall-allow', 'icmp'];
  const gcp = [...hostsOnly, ...vm];
  for (const [args, message] of [
    [['--provision'], /^--provision is only for --execution-target gcp/mu],
    [[...hostsOnly, '--client-checkout', '/srv/c', ...vm.slice(0, 2)],
      /^--provision needs --vm-image-project, --vm-boot-disk-size, --vm-boot-disk-type, --vm-firewall-allow /mu],
    [[...gcp, '--client-checkout', 'lagrange'],
      /^--provision needs --client-checkout <absolute path>/mu],
    [[...gcp, '--client-checkout', '/srv/c', '--dry-run'],
      /^--provision and --dry-run are separate invocations/mu]]) {
    const result = run(args);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.match(result.stderr, message);
    assert.equal(stringIncludes(result.stdout, 'provisioned'), false);
  }
});

test('provisioning and host preparation parallelize across independent hosts with deterministic error ordering',
  async () => {
    const fake = createFakeHosts([...arrayMap(DATA, (host) => host.ip), CLIENT.ip]);
    const tracked = {inFlight: 0, peakDockerInfo: 0, peakTools: 0, peakPull: 0,
      peakFacts: 0, peakInspect: 0, overlapHosts: new Set()};
    const delay = () => new Promise((resolve) => setTimeout(resolve, 15));
    const sshRun = async (ip, opts, command) => {
      tracked.inFlight += 1;
      if (/^docker info /u.test(command)) {
        tracked.peakDockerInfo = Math.max(tracked.peakDockerInfo, tracked.inFlight);
      } else if (/^git --version| --version 2>&1/u.test(command)) {
        tracked.peakTools = Math.max(tracked.peakTools, tracked.inFlight);
      } else if (/^docker pull /u.test(command)) {
        tracked.peakPull = Math.max(tracked.peakPull, tracked.inFlight);
        tracked.overlapHosts.add(ip);
      } else if (/^docker image inspect /u.test(command)) {
        tracked.peakInspect = Math.max(tracked.peakInspect, tracked.inFlight);
      } else if (/MemTotal/u.test(command)) {
        tracked.peakFacts = Math.max(tracked.peakFacts, tracked.inFlight);
      }
      await delay();
      try {
        if (/MemTotal/u.test(command)) return `vm-${ip}|boot-${ip}|4|16.0|eth0`;
        return await fake.sshRun(ip, opts, command);
      } finally {
        tracked.inFlight -= 1;
      }
    };
    const allHosts = [...DATA, CLIENT];
    const receipt = await provisionComparativeHosts({
      hosts: allHosts,
      plan: planFor(ALL_TARGETS),
      sshRun,
      opts: {},
      pushHarnessCommit: fake.pushHarnessCommit,
    });
    assert.deepEqual(arrayMap(receipt.data, (entry) => entry.host),
      arrayMap(DATA, (host) => host.ip));
    assert.equal(tracked.peakDockerInfo, allHosts.length, 'Phase 1a docker info fans out');
    assert.equal(tracked.peakTools, 2, 'Phase 1b git + node version run in parallel');
    assert.ok(tracked.peakPull > 2, `expected parallel pulls, peak=${tracked.peakPull}`);
    assert.equal(tracked.overlapHosts.size, allHosts.length);
    assert.ok(tracked.peakInspect > 1, `expected parallel inspects, peak=${tracked.peakInspect}`);

    const facts = await collectHostFacts({hosts: allHosts, sshRun, opts: {}});
    assert.deepEqual(arrayMap(facts, (fact) => fact.ip), arrayMap(allHosts, (host) => host.ip));
    assert.equal(tracked.peakFacts, allHosts.length, 'collectHostFacts fans out');

    // Deterministic host-order error reporting even when a later host fails faster.
    const multiFail = createFakeHosts([...arrayMap(DATA, (host) => host.ip), CLIENT.ip]);
    multiFail.hosts['10.0.0.1'].docker = false;
    multiFail.hosts['10.0.0.3'].docker = false;
    const skewedSsh = async (ip, opts, command) => {
      if (ip === '10.0.0.1') await new Promise((resolve) => setTimeout(resolve, 25));
      return multiFail.sshRun(ip, opts, command);
    };
    const err = await provisionComparativeHosts({
      hosts: allHosts,
      plan: planFor(ALL_TARGETS),
      sshRun: skewedSsh,
      opts: {},
      pushHarnessCommit: multiFail.pushHarnessCommit,
    }).then(() => null, (error) => error);
    assert.equal(err.code, 'provisioning_docker_unreachable');
    assert.equal(err.diagnostic.host, '10.0.0.1', 'first failing host in array order wins');

    // resolvePinnedImage parallelizes across data hosts and preserves deterministic mismatch order.
    const layers = [`sha256:${'a'.repeat(64)}`];
    const wrongContent = contentIdentityOf([`sha256:${'b'.repeat(64)}`]);
    let pinnedInFlight = 0;
    let peakPinned = 0;
    const pinnedSsh = async (ip, _opts, command) => {
      pinnedInFlight += 1;
      peakPinned = Math.max(peakPinned, pinnedInFlight);
      await new Promise((resolve) => setTimeout(resolve, ip === '10.0.0.1' ? 25 : 5));
      try {
        if (/^docker info /u.test(command)) return 'overlay2|[]';
        return exited(0, `sha256:${'d'.repeat(64)}|[]|${JSON.stringify(layers)}`);
      } finally {
        pinnedInFlight -= 1;
      }
    };
    await assert.rejects(
      resolvePinnedImage({
        hosts: DATA,
        contentIdentity: wrongContent,
        registryRef: LAGRANGE,
        sshRun: pinnedSsh,
        opts: {},
      }),
      (error) => error.code === 'image_unavailable' &&
        error.diagnostic.host === '10.0.0.1' &&
        error.diagnostic.reason === 'reference_content_mismatch',
    );
    assert.equal(peakPinned, DATA.length, 'resolvePinnedImage fans out across data hosts');
  });
