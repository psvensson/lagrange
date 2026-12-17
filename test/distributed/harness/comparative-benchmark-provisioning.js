/**
 * Explicit provisioning for a comparative-benchmark campaign on hosts the
 * operator created (GCP): the one step that uses the network on purpose
 * (owner decisions D1/D2, 2026-11-14). It places on each host exactly what the
 * campaign later checks for and never obtains itself, taken from the
 * campaign's own requirement definitions:
 * - every image the host's role runs (`campaignImagesByRole`), pulled by the
 *   exact reference the campaign inspects (the Lagrange image by its
 *   @sha256 digest, which a GCP campaign requires);
 * - the harness commit in the load generator's checkout (pushed from the
 *   controller, then checked out), with that checkout's dependencies installed;
 * - every tarball of the reference-client lockfile (at the harness commit) in
 *   the load generator's npm cache.
 * Each placement is verified with the campaign's own check (ensureProductImages,
 * resolvePinnedImage, the checkout's HEAD equal to the harness commit, the
 * offline reference-client
 * install). Docker is checked on every host before anything is placed. A
 * failure is typed (a provisioning_* code, or the code of the campaign check
 * that still refuses) and names host and the missing item; nothing is placed
 * after it, and the campaign never papers over it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

import {
  GIT_OUTPUT_BOUND,
  execGit,
  execGitAsync,
} from '../../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../../scripts/checks/git-process-environment.js';
import {
  campaignImagesByRole,
  ensureProductImages,
  mapBoundedSettled,
  resolvePinnedImage,
  unwrapOrderedResults,
} from './comparative-benchmark-host-preparation.js';
import {versionAtLeast} from './comparative-benchmark-lab-hosts.js';
import {
  DRIVER_INSTALL,
  REFERENCE_CLIENT_PREFIX,
  installReferenceClient,
  npmPathPrefix,
} from './comparative-benchmark-workload-call-site.js';
import {VM_HOST_MODE} from './raw-observation-research-fields.js';
import {
  MapConstructor,
  arrayFilter,
  arrayJoin,
  arrayMap,
  arrayPush,
  mapGet,
  mapSet,
  objectKeys,
  promiseAllSettled,
  stringReplace,
  stringSplit,
  stringTrim,
} from './real-product-captured-intrinsics.js';
import {deploymentFailure} from './real-product-deployment-contract.js';
import {errorText, execWithStatus, shellQuote, shellWord} from './real-product-remote-shell.js';

const PROVISIONING_FAILURE = Object.freeze({
  DOCKER_UNREACHABLE: 'provisioning_docker_unreachable',
  IMAGE_NOT_PLACED: 'provisioning_image_not_placed',
  COMMIT_NOT_PLACED: 'provisioning_commit_not_placed',
  DEPENDENCIES_NOT_INSTALLED: 'provisioning_dependencies_not_installed',
  CACHE_NOT_SEEDED: 'provisioning_cache_not_seeded',
  TOOL_UNAVAILABLE: 'provisioning_tool_unavailable',
  NODE_BELOW_FLOOR: 'provisioning_node_below_floor',
});
const ROLE = Object.freeze({DATA: 'data', CLIENT: 'client'});
const HOST_CONCURRENCY = 8;
const IMAGE_CONCURRENCY = 4;
const CACHE_CONCURRENCY = 4;
const IMAGE_PULL_TIMEOUT_MS = 20 * 60 * 1000;
const NPM_TIMEOUT_MS = 30 * 60 * 1000;
const OUTPUT_TAIL_CHARS = 4000;
const LOCKFILE = 'package-lock.json';

function tail(text) {
  return String(text).slice(-OUTPUT_TAIL_CHARS);
}

/**
 * The reference client's lockfile at a commit of the checkout at `root`: the
 * harness commit, whose lockfile the campaign's worktree installs from (the
 * working tree may differ from it).
 */
function readReferenceClientLock(root, commit) {
  return JSON.parse(String(execGit(['show', `${commit}:${REFERENCE_CLIENT_PREFIX}/${LOCKFILE}`],
    {cwd: root, encoding: 'utf8', bound: GIT_OUTPUT_BOUND.COMMAND})));
}

/**
 * Every tarball the offline reference-client install needs: one per locked
 * package (the lockfile's root entry is the client itself).
 * @return {Array<{name: string, version: string, resolved: string, integrity: string}>}
 */
function referenceClientTarballs(lock) {
  return arrayMap(arrayFilter(objectKeys(lock.packages), (key) => key !== ''), (key) => {
    const entry = lock.packages[key];
    return {name: stringReplace(key, /^.*node_modules\//u, ''), version: entry.version,
      resolved: entry.resolved, integrity: entry.integrity};
  });
}

const SHALLOW_STAGE_PREFIX = 'lagrange-bench-stage-';
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/u;
const ALLOW_ANY_SHA1_UPLOAD_PACK =
  '--upload-pack=git -c uploadpack.allowAnySHA1InWant=true upload-pack';

async function stageShallowHarnessCommit(controllerRoot, harnessCommit) {
  if (typeof harnessCommit !== 'string' || !COMMIT_SHA_RE.test(harnessCommit)) {
    throw new Error(`harnessCommit must be a 40-character lowercase SHA, got ${harnessCommit}`);
  }
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), SHALLOW_STAGE_PREFIX));
  const cleanGitEnv = gitProcessEnvironment();
  try {
    await execGitAsync(['init', '--quiet'], {
      cwd: stageDir, env: cleanGitEnv, bound: GIT_OUTPUT_BOUND.COMMAND,
    });
    const sourceUrl = pathToFileURL(path.resolve(controllerRoot)).href;
    await execGitAsync([
      'fetch', '--quiet', '--no-tags', '--depth=1', ALLOW_ANY_SHA1_UPLOAD_PACK,
      sourceUrl, harnessCommit,
    ], {cwd: stageDir, env: cleanGitEnv, bound: GIT_OUTPUT_BOUND.COMMAND});
    return stageDir;
  } catch (error) {
    fs.rmSync(stageDir, {recursive: true, force: true});
    throw error;
  }
}

/**
 * The controller's push of the harness commit into a host's checkout: stages a
 * single-commit shallow repository (`--depth=1`) under a stripped Git process
 * environment so historical pack objects in the controller repository are never
 * transferred over SSH and inherited hook `GIT_DIR` variables cannot corrupt
 * the caller's repository, then pushes over ssh with the campaign's own ssh
 * options (`GIT_SSH_COMMAND` is read by a shell, so every word is quoted) to a
 * ref that is never checked out.
 * @param {{controllerRoot: string, sshCommand: Array<string>}} input
 * @return {Function} ({host, repoPath, harnessCommit}) => Promise
 */
function harnessCommitPusher({controllerRoot, sshCommand}) {
  return async ({host, repoPath, harnessCommit}) => {
    const stageDir = await stageShallowHarnessCommit(controllerRoot, harnessCommit);
    const pushEnv = {
      ...gitProcessEnvironment(),
      GIT_SSH_COMMAND: arrayJoin(arrayMap(sshCommand, shellQuote), ' '),
    };
    try {
      return await execGitAsync(['push', '--no-verify', '--quiet',
        `ssh://${host.sshTarget}${repoPath}`, `+${harnessCommit}:refs/bench/harness`],
      {cwd: stageDir, env: pushEnv, bound: GIT_OUTPUT_BOUND.COMMAND});
    } finally {
      fs.rmSync(stageDir, {recursive: true, force: true});
    }
  };
}

/**
 * Build the VM creation descriptor recorded on every host in provisioning
 * output. Standard callers without prepared-host flags retain the exact
 * five-field shape; prepared-host callers add hostMode, imageName and imageId.
 */
function buildProvisionVmDescriptor(opts) {
  const standard = {
    imageFamily: opts.vmImageFamily,
    imageProject: opts.vmImageProject,
    bootDiskSize: opts.vmBootDiskSize,
    bootDiskType: opts.vmBootDiskType,
    firewallAllow: opts.vmFirewallAllow,
  };
  if (!opts.vmHostMode && !opts.vmImageName && !opts.vmImageId) return standard;
  return {
    ...standard,
    imageFamily: opts.vmImageFamily || null,
    ...(opts.vmHostMode ? {hostMode: opts.vmHostMode} : {}),
    ...(opts.vmImageName ? {imageName: opts.vmImageName} : {}),
    ...(opts.vmImageId ? {imageId: opts.vmImageId} : {}),
  };
}

/** What provisioning places, from the campaign's own requirement definitions. */
function comparativeProvisioningPlan({targets, lagrangeImage, harnessCommit,
  referenceClientLock, vm, nodeMinimum}) {
  return {images: campaignImagesByRole({targets, lagrangeImage}), harnessCommit,
    tarballs: referenceClientTarballs(referenceClientLock), vm, nodeMinimum};
}

// Docker reachable for the ssh user (a fresh login each time, so a group grant
// is in effect); answers the server version it observed.
async function requireDocker({sshRun, opts, host}) {
  const probe = await execWithStatus(sshRun, host.ip, opts,
    'docker info --format \'{{.ServerVersion}}\' 2>&1');
  if (probe.exitCode === 0) return stringTrim(probe.stdout);
  throw deploymentFailure(PROVISIONING_FAILURE.DOCKER_UNREACHABLE, 'docker is not reachable for the ' +
    `ssh user on ${host.ip} (${host.role} host): ${stringTrim(probe.stdout)}`,
  {host: host.ip, role: host.role, output: tail(probe.stdout)});
}

// The load generator's git, Node (and curl in prepared host mode), before
// anything is placed: absent is a typed failure, a Node below the harness
// commit's engines floor too. Never installs anything. Answers observed versions.
async function requireClientTools({sshRun, opts, host, nodeMinimum, hostMode = null}) {
  const checks = [
    ['git', 'git --version'],
    ['node', `${shellQuote(host.nodePath)} --version`],
  ];
  if (hostMode === VM_HOST_MODE.PREPARED) {
    arrayPush(checks, ['curl', 'curl --version']);
  }
  const probes = await Promise.all(arrayMap(checks, ([, command]) =>
    execWithStatus(sshRun, host.ip, opts, `${command} 2>&1`)));
  const observed = {};
  for (let index = 0; index < checks.length; index += 1) {
    const [tool, command] = checks[index];
    const probe = probes[index];
    if (probe.exitCode !== 0) {
      throw deploymentFailure(PROVISIONING_FAILURE.TOOL_UNAVAILABLE, `${tool} is not usable on ` +
        `the load generator ${host.ip} (${command}): ${stringTrim(probe.stdout)}`,
      {host: host.ip, tool, command, output: tail(probe.stdout)});
    }
    const firstLine = stringSplit(stringTrim(probe.stdout), '\n')[0] ?? '';
    observed[tool] = stringTrim(firstLine);
  }
  if (!versionAtLeast(observed.node, nodeMinimum)) {
    throw deploymentFailure(PROVISIONING_FAILURE.NODE_BELOW_FLOOR, `Node ${observed.node} at ` +
      `${host.nodePath} on the load generator ${host.ip} is below the engines floor ` +
      `${nodeMinimum}`, {host: host.ip, nodePath: host.nodePath, version: observed.node,
      minimum: nodeMinimum});
  }
  return observed;
}

// Pull every image of the host's role with bounded concurrency, then verify
// with the campaign's check.
async function placeImages({sshRun, opts, host, images, isCancelled = null, onFailure = null}) {
  if (images.length === 0) return [];
  let localFailed = false;
  const shouldStop = () => localFailed || Boolean(isCancelled && isCancelled());
  const pullSettled = await mapBoundedSettled(images, IMAGE_CONCURRENCY, async (image) => {
    const pulled = await execWithStatus(sshRun, host.ip, opts,
      `docker pull --quiet ${shellWord(image)} 2>&1`, IMAGE_PULL_TIMEOUT_MS);
    if (pulled.exitCode !== 0) {
      localFailed = true;
      if (onFailure) onFailure();
      throw deploymentFailure(PROVISIONING_FAILURE.IMAGE_NOT_PLACED, `could not pull ${image} on ` +
        `${host.ip} (${host.role} host): ${stringTrim(pulled.stdout)}`,
      {host: host.ip, role: host.role, image, output: tail(pulled.stdout)});
    }
  }, shouldStop);
  unwrapOrderedResults(pullSettled);
  if (shouldStop()) return [];
  try {
    return await ensureProductImages({hosts: [host], role: host.role, images, sshRun, opts});
  } catch (error) {
    if (onFailure) onFailure();
    throw error;
  }
}

async function remoteStep({sshRun, opts, host, step, command, harnessCommit}) {
  const result = await execWithStatus(sshRun, host.ip, opts, `${command} 2>&1`);
  if (result.exitCode === 0) return result.stdout;
  throw deploymentFailure(PROVISIONING_FAILURE.COMMIT_NOT_PLACED, `could not ${step} the harness ` +
    `commit ${harnessCommit} in ${host.repoPath} on ${host.ip}: ${stringTrim(result.stdout)}`,
  {host: host.ip, step, harnessCommit, repoPath: host.repoPath, output: tail(result.stdout)});
}

// The harness commit into the load generator's checkout: the checkout is made
// a repository when it is not one, the commit is pushed from the controller and
// checked out, then verified: HEAD must be the harness commit (a HEAD at the
// commit implies the object is present, which the campaign later probes).
async function placeHarnessCommit({sshRun, opts, host, harnessCommit, pushHarnessCommit}) {
  const repo = shellQuote(host.repoPath);
  await remoteStep({sshRun, opts, host, harnessCommit, step: 'init',
    command: `mkdir -p ${repo} && cd ${repo} && { [ -e .git ] || git init --quiet; } && ` +
      'git config receive.shallowUpdate true'});
  try {
    await pushHarnessCommit({host, repoPath: host.repoPath, harnessCommit});
  } catch (error) {
    throw deploymentFailure(PROVISIONING_FAILURE.COMMIT_NOT_PLACED, 'could not push the harness commit ' +
      `${harnessCommit} to ${host.repoPath} on ${host.ip}: ${errorText(error)}`,
    {host: host.ip, step: 'push', harnessCommit, repoPath: host.repoPath});
  }
  await remoteStep({sshRun, opts, host, harnessCommit, step: 'check out',
    command: `cd ${repo} && git checkout --detach --quiet ${shellQuote(harnessCommit)}`});
  const head = stringTrim(await remoteStep({sshRun, opts, host, harnessCommit, step: 'verify',
    command: `cd ${repo} && git rev-parse HEAD`}));
  if (head !== harnessCommit) {
    throw deploymentFailure(PROVISIONING_FAILURE.COMMIT_NOT_PLACED, `checkout ${host.repoPath} on ` +
      `${host.ip} is at ${head}, not the harness commit ${harnessCommit}`,
    {host: host.ip, step: 'verify', harnessCommit, head, repoPath: host.repoPath});
  }
  return head;
}

async function installDependencies({sshRun, opts, host}) {
  const result = await execWithStatus(sshRun, host.ip, opts, `cd ${shellQuote(host.repoPath)} ` +
    `&& ${npmPathPrefix(host.nodePath)}npm ci 2>&1`, NPM_TIMEOUT_MS);
  if (result.exitCode === 0) return;
  throw deploymentFailure(PROVISIONING_FAILURE.DEPENDENCIES_NOT_INSTALLED, 'npm ci failed in ' +
    `${host.repoPath} on ${host.ip}`, {host: host.ip, output: tail(result.stdout)});
}

// Every lockfile tarball into the npm cache, then the campaign's own offline
// install from the checkout proves the cache serves it.
async function seedReferenceClientCache({sshRun, opts, host, tarballs, isCancelled = null,
  onFailure = null}) {
  let localFailed = false;
  const shouldStop = () => localFailed || Boolean(isCancelled && isCancelled());
  const cacheSettled = await mapBoundedSettled(tarballs, CACHE_CONCURRENCY, async (tarball) => {
    const added = await execWithStatus(sshRun, host.ip, opts, `${npmPathPrefix(host.nodePath)}` +
      `npm cache add ${shellQuote(tarball.resolved)} 2>&1`, NPM_TIMEOUT_MS);
    if (added.exitCode !== 0) {
      localFailed = true;
      if (onFailure) onFailure();
      throw deploymentFailure(PROVISIONING_FAILURE.CACHE_NOT_SEEDED,
        `could not add ${tarball.resolved} to the npm cache on ${host.ip}`,
        {host: host.ip, missing: [tarball.resolved], output: tail(added.stdout)});
    }
  }, shouldStop);
  unwrapOrderedResults(cacheSettled);
  if (shouldStop()) return null;
  const install = await installReferenceClient({sshRun, opts, host, worktree: host.repoPath});
  if (install.status === DRIVER_INSTALL.INSTALLED) return install;
  if (onFailure) onFailure();
  throw deploymentFailure(PROVISIONING_FAILURE.CACHE_NOT_SEEDED, `the npm cache on ${host.ip} does not ` +
    `serve the offline reference-client install (npm ci exit ${install.exitCode})`,
  {host: host.ip, missing: install.missing, output: install.output});
}

function mergeOrderedImages(orderedNames, firstEntries, secondEntries) {
  const byImage = new MapConstructor();
  for (const entry of firstEntries) mapSet(byImage, entry.image, entry);
  for (const entry of secondEntries) mapSet(byImage, entry.image, entry);
  return arrayMap(orderedNames, (image) => mapGet(byImage, image));
}

async function runPinnedDataPreflight({dataHosts, plan, sshRun, opts}) {
  const pinnedDataImages = new MapConstructor();
  if (!opts.lagrangeImageContent) {
    return {pinned: null, pinnedDataImages, remainingDataImages: plan.images.data};
  }
  const pinnedImages = arrayFilter(plan.images.data, (image) => image === opts.lagrangeImage);
  if (pinnedImages.length === 0) {
    return {pinned: null, pinnedDataImages, remainingDataImages: plan.images.data};
  }
  const remainingDataImages = arrayFilter(
    plan.images.data, (image) => image !== opts.lagrangeImage);
  if (pinnedImages.length > 0 && dataHosts.length > 0) {
    let failed = false;
    const placed = unwrapOrderedResults(await mapBoundedSettled(
      dataHosts,
      HOST_CONCURRENCY,
      async (host) => {
        const images = await placeImages({
          sshRun, opts, host, images: pinnedImages,
          isCancelled: () => failed,
          onFailure: () => {
            failed = true;
          },
        });
        return [host.ip, images];
      },
      () => failed,
    ));
    for (const [ip, images] of placed) mapSet(pinnedDataImages, ip, images);
  }
  const pinned = await resolvePinnedImage({
    hosts: dataHosts,
    contentIdentity: opts.lagrangeImageContent,
    registryRef: opts.lagrangeImage,
    sshRun,
    opts,
  });
  return {pinned, pinnedDataImages, remainingDataImages};
}

async function provisionClientHost({client, plan, sshRun, opts, pushHarnessCommit,
  isCancelled, onFailure}) {
  const imagesPromise = placeImages({
    sshRun, opts, host: client, images: plan.images.client, isCancelled, onFailure,
  });
  const checkoutPromise = (async () => {
    try {
      if (isCancelled()) return null;
      const head = await placeHarnessCommit({
        sshRun, opts, host: client, harnessCommit: plan.harnessCommit, pushHarnessCommit,
      });
      if (isCancelled()) return null;
      await installDependencies({sshRun, opts, host: client});
      if (isCancelled()) return null;
      const driverInstall = await seedReferenceClientCache({
        sshRun, opts, host: client, tarballs: plan.tarballs, isCancelled, onFailure,
      });
      return {head, driverInstall};
    } catch (error) {
      onFailure();
      throw error;
    }
  })();
  const [imagesSettled, checkoutSettled] = await promiseAllSettled([
    imagesPromise, checkoutPromise,
  ]);
  if (imagesSettled.status === 'rejected') throw imagesSettled.reason;
  if (checkoutSettled.status === 'rejected') throw checkoutSettled.reason;
  return {images: imagesSettled.value, ...checkoutSettled.value};
}

/**
 * Provision the campaign's hosts. Docker (every host) and the load generator's
 * git and Node are checked before anything is placed. The record states, per
 * host, how the VMs were created as the operator named it (image family and
 * project, boot disk size and type, firewall rules) and the versions and image
 * ids observed. `pushHarnessCommit({host, repoPath, harnessCommit})`
 * sends the commit from the controller. With opts.lagrangeImageContent the
 * data hosts are verified by content as the campaign resolves them before
 * client placement begins.
 * @return {Promise<{data: Array, client: Object}>} what was placed and verified
 */
async function provisionComparativeHosts({hosts, plan, sshRun, opts, pushHarnessCommit}) {
  // Phase 1a: Docker reachable on every host before anything is placed.
  const dockerEntries = unwrapOrderedResults(await mapBoundedSettled(
    hosts,
    HOST_CONCURRENCY,
    async (host) => [host.ip, await requireDocker({sshRun, opts, host})],
  ));
  const dockerServer = {};
  for (const [ip, version] of dockerEntries) dockerServer[ip] = version;
  // Phase 1b: client git, Node (and curl in prepared mode) checked in parallel
  // before anything is placed.
  const [client] = arrayFilter(hosts, (host) => host.role === ROLE.CLIENT);
  const tools = await requireClientTools({
    sshRun,
    opts,
    host: client,
    nodeMinimum: plan.nodeMinimum,
    hostMode: plan.vm?.hostMode ?? null,
  });
  const dataHosts = arrayFilter(hosts, (host) => host.role === ROLE.DATA);
  // Phase 2a: when content identity is pinned, pull and verify it on all data
  // hosts before starting client placement or remaining pulls.
  const {pinned, pinnedDataImages, remainingDataImages} = await runPinnedDataPreflight({
    dataHosts, plan, sshRun, opts,
  });
  // Phase 2b + Phase 3: overlap remaining data-host image placement with client
  // placement (Docker client image + harness commit + npm ci + cache seeding).
  let aborted = false;
  const isCancelled = () => aborted;
  const onFailure = () => {
    aborted = true;
  };
  const dataPromise = (async () => {
    const placed = unwrapOrderedResults(await mapBoundedSettled(
      dataHosts,
      HOST_CONCURRENCY,
      async (host) => {
        const rest = await placeImages({
          sshRun, opts, host, images: remainingDataImages, isCancelled, onFailure,
        });
        if (isCancelled()) return null;
        const first = mapGet(pinnedDataImages, host.ip) ?? [];
        const images = first.length > 0 ?
          mergeOrderedImages(plan.images.data, first, rest) : rest;
        return {host: host.ip, vm: plan.vm, dockerServer: dockerServer[host.ip], images};
      },
      isCancelled,
    ));
    return placed;
  })();
  const clientPromise = provisionClientHost({
    client, plan, sshRun, opts, pushHarnessCommit, isCancelled, onFailure,
  });
  const [dataSettled, clientSettled] = await promiseAllSettled([dataPromise, clientPromise]);
  if (dataSettled.status === 'rejected') throw dataSettled.reason;
  if (clientSettled.status === 'rejected') throw clientSettled.reason;
  const {images, head, driverInstall} = clientSettled.value;
  return {
    data: dataSettled.value,
    pinned,
    client: {
      host: client.ip, vm: plan.vm, dockerServer: dockerServer[client.ip],
      git: tools.git, node: tools.node,
      ...(tools.curl ? {curl: tools.curl} : {}),
      images, repoPath: client.repoPath, head,
      tarballs: arrayMap(plan.tarballs, (tarball) => tarball.resolved),
      driverInstall: driverInstall.status,
    },
  };
}

export {
  buildProvisionVmDescriptor,
  comparativeProvisioningPlan,
  harnessCommitPusher,
  provisionComparativeHosts,
  readReferenceClientLock,
  referenceClientTarballs,
};
