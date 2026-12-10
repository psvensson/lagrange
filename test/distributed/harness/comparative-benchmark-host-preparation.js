/**
 * Host facts and preparation for a comparative-benchmark campaign: the
 * machine identity of every host (hostname, boot incarnation, cores, memory,
 * primary interface), distinct machines enforced; the images each host role
 * runs present on that host (placed beforehand by a provisioning step, never
 * pulled or streamed by a run - the running containers' image ids are the
 * identity, D18); and the machine identity of the load generator's host.
 */
import {
  DECLARED_HOST_IDENTITY,
  EVIDENCE_USE,
  EVIDENCE_USE_NOTE,
  INTER_NODE_PATH,
  NODE_COUNT,
  SUBSTRATE_KIND,
  VM_HOST_MODE,
  buildSubstrateDescriptor,
} from './raw-observation-research-fields.js';
import {researchReadinessBudget} from './comparative-benchmark-campaign-manifest.js';
import {
  createProductQuiescenceObserver,
  createTransactionTelemetryCollectors,
} from './comparative-benchmark-campaign-runner.js';
import {collectContainerLogs} from './real-product-campaign-cleanup.js';
import {collectLagrangeStorageBreakdown} from './real-product-storage-breakdown.js';
import {planLagrangeNodePlacement} from './real-product-deployer-lagrange.js';
import {
  measureRoundTripMatrix,
  nodeNamespaceShell,
} from './real-product-network-impairment.js';
import {createPsqlQueryReader} from './real-product-sql-clients.js';
import {SCENARIO_REFUSAL} from './scenario-host-topology.js';
import {
  arrayFilter,
  arrayFind,
  arrayEvery,
  arrayIsArray,
  jsonParse,
  arrayIncludes,
  arrayMap,
  arrayPush,
  arraySome,
  stringSplit,
  stringTrim,
} from './real-product-captured-intrinsics.js';
import {
  DEPLOYMENT_FAILURE,
  STORAGE_KIND,
  deploymentFailure,
} from './real-product-deployment-contract.js';
import {contentIdentityOf, imageStoreOf} from './real-product-identity.js';
import {
  COMPARATIVE_TARGET,
  PD_IMAGE_DEFAULT,
  POSTGRES_IMAGE_DEFAULT,
  TIDB_IMAGE_DEFAULT,
  TIKV_IMAGE_DEFAULT,
} from './real-product-cluster-deployers.js';
import {SQL_CLIENT_IMAGE, TIDB_SQL_CLIENT_IMAGE} from './real-product-deployment-contract.js';
import {execWithStatus, httpFromHost, shellWord} from './real-product-remote-shell.js';

const FIELD_SEPARATOR = '|';
const HOST_CONCURRENCY = 8;
const IMAGE_CONCURRENCY = 4;
const HOST_FACTS_COMMAND = 'echo "$(hostname)|$(cat /proc/sys/kernel/random/boot_id)|' +
  // A decimal point on every host: the ssh runner runs each command in the C
  // locale (fixedLocaleCommand), where gawk under a decimal-comma LC_NUMERIC
  // (sv_SE on adam-laptop, adams-gamla) would print `15,5`.
  '$(nproc)|$(awk \'/MemTotal/ {printf "%.1f", $2/1048576}\' /proc/meminfo)|' +
  '$(ip route get 1.1.1.1 | awk \'{for(i=1;i<=NF;i++) if($i=="dev") print $(i+1); exit}\')"';

const HOST_FACTS_UNREADABLE = 'host_facts_unreadable';

// A host fact that is not a plain decimal number is a typed failure, never NaN.
function numericFact(host, name, text) {
  const value = Number(text);
  if (!/^\d+(\.\d+)?$/u.test(String(text)) || !Number.isFinite(value)) {
    throw deploymentFailure(HOST_FACTS_UNREADABLE,
      `host ${host.name || host.ip} answered ${name} ${JSON.stringify(text)}, not a number`,
      {host: host.ip, fact: name, answer: text});
  }
  return value;
}

async function mapBoundedSettled(items, concurrency, fn, shouldStop = null) {
  const results = new Array(items.length);
  if (items.length === 0) return results;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      if (shouldStop && shouldStop()) return;
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = {status: 'fulfilled', value: await fn(items[index], index)};
      } catch (reason) {
        results[index] = {status: 'rejected', reason};
      }
    }
  }
  await Promise.all(Array.from({length: limit}, () => worker()));
  return results;
}

function unwrapOrderedResults(settled) {
  const values = [];
  for (let index = 0; index < settled.length; index += 1) {
    const entry = settled[index];
    if (entry?.status === 'rejected') throw entry.reason;
    if (entry?.status === 'fulfilled') arrayPush(values, entry.value);
  }
  return values;
}

async function readSingleHostFacts(host, sshRun, opts) {
  const [hostname, bootId, cpus, memGb, primaryIface] = stringSplit(
    stringTrim(String(await sshRun(host.ip, opts, HOST_FACTS_COMMAND))), FIELD_SEPARATOR);
  return {
    hostId: host.name || host.ip, ip: host.ip, hostname, bootId,
    cpus: numericFact(host, 'cpus', cpus), memGb: numericFact(host, 'memGb', memGb),
    primaryIface: primaryIface || null,
  };
}

/**
 * @param {{hosts: Array<{ip: string, name?: string}>, sshRun: Function,
 *   opts: Object, substrate?: string}} input; the first-look substrate
 *   (lab-single-host) is the one case that accepts the same machine more than once
 * @return {Promise<Array<Object>>} one entry per host, in order
 */
async function collectHostFacts({hosts, sshRun, opts, substrate = null}) {
  let failed = false;
  const settled = await mapBoundedSettled(hosts, HOST_CONCURRENCY, async (host) => {
    try {
      return await readSingleHostFacts(host, sshRun, opts);
    } catch (error) {
      failed = true;
      throw error;
    }
  }, () => failed);
  const facts = unwrapOrderedResults(settled);
  const machines = new Set(arrayMap(facts, (fact) => fact.bootId)).size;
  // The first look runs every node and the load generator on one machine.
  if (substrate === SUBSTRATE_KIND.SINGLE_HOST) {
    if (machines !== 1) {
      throw deploymentFailure(SCENARIO_REFUSAL.INSUFFICIENT_HOST_TOPOLOGY,
        'the single-host substrate names more than one machine', {facts});
    }
    return facts;
  }
  if (machines !== facts.length) {
    throw deploymentFailure(SCENARIO_REFUSAL.INSUFFICIENT_HOST_TOPOLOGY,
      'two campaign hosts are the same machine (equal boot ids)', {facts});
  }
  return facts;
}

const LINK_TYPE = Object.freeze({WIFI: 'wifi', WIRED: 'wired', UNKNOWN: 'unknown'});

/**
 * The observed link type of each host's primary interface (wifi when the
 * interface has a wireless directory), for the substrate descriptor.
 * @param {{facts: Array<Object>, sshRun: Function, opts: Object}} input
 * @return {Promise<Array<string>>} one link type per fact, in order
 */
async function observeLinkTypes({facts, sshRun, opts}) {
  let failed = false;
  const settled = await mapBoundedSettled(facts, HOST_CONCURRENCY, async (fact) => {
    if (!fact.primaryIface) return LINK_TYPE.UNKNOWN;
    const probe = `[ -e /sys/class/net/${fact.primaryIface}/wireless ] && ` +
      `echo ${LINK_TYPE.WIFI} || echo ${LINK_TYPE.WIRED}`;
    try {
      return stringTrim(String(await sshRun(fact.ip, opts, probe)));
    } catch (error) {
      failed = true;
      throw error;
    }
  }, () => failed);
  return unwrapOrderedResults(settled);
}

/**
 * The images each host role must hold: the one requirement both the campaign's
 * check (ensureProductImages) and GCP provisioning
 * (comparative-benchmark-provisioning.js) read. Data hosts run the product
 * containers, the TiDB readiness client (a lifecycle tool started on the TiDB
 * SQL host) and PostgreSQL (also the throwaway container that prepares a
 * Lagrange node's --storage-root directory); the load generator runs the psql
 * client the Lagrange deployer reads through (real-product-sql-clients.js
 * psqlText, from the client host).
 * @param {{targets: Array<string>, lagrangeImage: string}} input
 * @return {{data: Array<string>, client: Array<string>}}
 */
function isLagrangeTarget(targetId) {
  return targetId === COMPARATIVE_TARGET.LAGRANGE ||
    targetId === 'lagrange-5node-rf3' ||
    targetId === 'lagrange-7node-rf3';
}

function isTiDbTarget(targetId) {
  return targetId === COMPARATIVE_TARGET.TIDB_TIKV ||
    targetId === COMPARATIVE_TARGET.TIDB_TIKV_7VM_RF3;
}

function campaignImagesByRole({targets, lagrangeImage}) {
  const data = new Set([POSTGRES_IMAGE_DEFAULT]);
  const client = [];
  if (arraySome(targets, isLagrangeTarget)) {
    data.add(lagrangeImage);
    client.push(SQL_CLIENT_IMAGE);
  }
  if (arraySome(targets, isTiDbTarget)) {
    for (const image of [PD_IMAGE_DEFAULT, TIKV_IMAGE_DEFAULT, TIDB_IMAGE_DEFAULT]) {
      data.add(image);
    }
    data.add(TIDB_SQL_CLIENT_IMAGE);
  }
  return {data: [...data], client};
}

async function inspectHostProductImage({host, role, image, sshRun, opts}) {
  const local = await execWithStatus(sshRun, host.ip, opts,
    `docker image inspect --format '{{.Id}}' ${shellWord(image)} 2>&1`);
  if (local.exitCode !== 0) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.IMAGE_UNAVAILABLE,
      `image ${image} is not on ${host.ip} (${role} host); place it before the campaign ` +
      '(it is never pulled)', {host: host.ip, role, image, reason: 'absent',
        inspect: local.stdout});
  }
  return {host: host.ip, role, image, imageId: stringTrim(local.stdout)};
}

/**
 * Every image of `role` present on every host of that role, by reference. An
 * absent image refuses the campaign naming host, role and image. Placing an
 * image is a separate provisioning step, never something a run does: on GCP
 * `provision-gcp.sh --place` runs the runner's `--provision`
 * (comparative-benchmark-provisioning.js), which pulls each image by the very
 * reference checked here (the Lagrange image by its @sha256 digest) and then
 * runs this check; on the lab the operator loads them (docker save/load), as
 * no repository code places images on lab hosts.
 */
async function ensureProductImages({hosts, role, images, sshRun, opts}) {
  let failed = false;
  const hostSettled = await mapBoundedSettled(hosts, HOST_CONCURRENCY, async (host) => {
    const imageSettled = await mapBoundedSettled(images, IMAGE_CONCURRENCY, async (image) => {
      try {
        return await inspectHostProductImage({host, role, image, sshRun, opts});
      } catch (error) {
        failed = true;
        throw error;
      }
    }, () => failed);
    return unwrapOrderedResults(imageSettled);
  }, () => failed);
  const perHost = unwrapOrderedResults(hostSettled);
  const present = [];
  for (const entries of perHost) {
    for (const entry of entries) arrayPush(present, entry);
  }
  return present;
}

const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/u;
const CONFIG_BLOB = /^(?:blobs\/sha256\/([0-9a-f]{64})|([0-9a-f]{64})\.json)$/u;
const IMAGE_FIELDS = 'docker image inspect --format ' +
  '\'{{.Id}}|{{json .RepoDigests}}|{{json .RootFS.Layers}}\'';

function refuseImage(host, reason, detail) {
  throw deploymentFailure(DEPLOYMENT_FAILURE.IMAGE_UNAVAILABLE,
    `pinned image on ${host}: ${reason}`, {host, reason, ...detail});
}

function parseImage(line, host) {
  try {
    const fields = stringSplit(line, '|');
    if (fields.length !== 3) throw new TypeError('unexpected image fields');
    const [id, digests, diffIds] = fields;
    const layers = jsonParse(diffIds);
    const repoDigests = jsonParse(digests) ?? [];
    if (IMAGE_DIGEST.test(id) && arrayIsArray(repoDigests) &&
        arrayEvery(repoDigests, (value) => typeof value === 'string') &&
        arrayIsArray(layers) && layers.length &&
        arrayEvery(layers, (value) => IMAGE_DIGEST.test(value))) {
      return {id, repoDigests, contentIdentity: contentIdentityOf(layers)};
    }
  } catch (error) {
    refuseImage(host, 'invalid_inspect', {detail: error.message});
  }
  refuseImage(host, 'invalid_inspect', {});
}

async function inspectLocalImage(ctx, ref) {
  const result = await execWithStatus(ctx.sshRun, ctx.host, ctx.opts,
    `${IMAGE_FIELDS} ${shellWord(ref)} 2>&1`);
  if (result.exitCode === 0) return parseImage(stringTrim(result.stdout), ctx.host);
  if (/^(?:Error(?: response from daemon)?: )?No such (?:image|object):/iu.test(stringTrim(result.stdout))) {
    return null;
  }
  refuseImage(ctx.host, 'inspect_failed', {ref, output: result.stdout});
}

// Overlay2 exposes the config digest as .Id. Containerd may expose a manifest
// or index ID. Its local Docker export names the actual config blob in manifest.json.
async function configOf(ctx, image) {
  if (ctx.imageStore === 'overlay2') return image.id;
  const pipeline = `docker image save ${image.id} | tar -xOf - manifest.json`;
  const result = await execWithStatus(ctx.sshRun, ctx.host, ctx.opts,
    `bash -o pipefail -c ${shellWord(pipeline)}`);
  if (result.exitCode === 0) {
    try {
      const records = jsonParse(result.stdout);
      if (arrayIsArray(records) && records.length === 1) {
        const match = CONFIG_BLOB.exec(records[0]?.Config);
        if (match) return `sha256:${match[1] ?? match[2]}`;
      }
    } catch (error) {
      refuseImage(ctx.host, 'config_unverified', {imageId: image.id, detail: error.message});
    }
  }
  refuseImage(ctx.host, 'config_unverified', {imageId: image.id});
}

async function inspectMatchingInventoryImage(ctx, id, configDigest, contentIdentity) {
  if (!IMAGE_DIGEST.test(id)) refuseImage(ctx.host, 'invalid_inventory', {id});
  const image = await inspectLocalImage(ctx, id);
  if (!image) return null;
  if (image.id !== id) refuseImage(ctx.host, 'invalid_inventory', {id, observed: image.id});
  if (image.contentIdentity !== contentIdentity ||
      await configOf(ctx, image) !== configDigest) {
    return null;
  }
  return image;
}

async function loadedConfig(ctx, configDigest, contentIdentity) {
  if (ctx.imageStore === 'overlay2') {
    const image = await inspectLocalImage(ctx, configDigest);
    if (image?.id === configDigest && image.contentIdentity === contentIdentity) return image;
  } else {
    const listing = await execWithStatus(ctx.sshRun, ctx.host, ctx.opts, 'docker image ls -aq --no-trunc');
    if (listing.exitCode !== 0) refuseImage(ctx.host, 'inventory_failed', {});
    let match = null;
    for (const id of new Set(arrayFilter(stringSplit(stringTrim(listing.stdout), '\n'), Boolean))) {
      const image = await inspectMatchingInventoryImage(ctx, id, configDigest, contentIdentity);
      if (!image) continue;
      if (match) refuseImage(ctx.host, 'ambiguous_config', {configDigest});
      match = image;
    }
    if (match) return match;
  }
  refuseImage(ctx.host, 'exact_config_absent', {configDigest, contentIdentity});
}

function buildResolvedHostImage(ctx, exact, image, registryRef, contentIdentity, configDigest) {
  const viaRegistry = exact && arrayIncludes(image.repoDigests, registryRef);
  return {
    runRef: viaRegistry ? registryRef : image.id, imageId: image.id,
    imageStore: ctx.imageStore, contentIdentity, configDigest, repoDigests: image.repoDigests,
    provenance: viaRegistry ? `registry:${registryRef}` : `loaded:${image.id}`,
  };
}

async function observePinnedImageOnHost({host, contentIdentity, registryRef, sshRun, opts}) {
  const imageStore = imageStoreOf(await sshRun(host, opts,
    'docker info --format \'{{.Driver}}|{{json .DriverStatus}}\''));
  if (imageStore === 'unknown') refuseImage(host, 'unknown_store', {});
  const ctx = {host, imageStore, sshRun, opts};
  const exact = await inspectLocalImage(ctx, registryRef);
  if (!exact) return {ctx, exact: null, digest: null};
  if (exact.contentIdentity !== contentIdentity) {
    refuseImage(host, 'reference_content_mismatch', {registryRef, contentIdentity});
  }
  const digest = await configOf(ctx, exact);
  return {ctx, exact, digest};
}

// First resolve Docker's requested reference wherever present. Only those
// observations can establish the config required on hosts missing the reference.
async function resolvePinnedImage({hosts, contentIdentity, registryRef, sshRun, opts}) {
  const observations = unwrapOrderedResults(await mapBoundedSettled(
    hosts,
    HOST_CONCURRENCY,
    ({ip: host}) => observePinnedImageOnHost({host, contentIdentity, registryRef, sshRun, opts}),
  ));
  let configDigest = null;
  for (const {ctx, exact, digest} of observations) {
    if (!exact) continue;
    if (configDigest !== null && configDigest !== digest) {
      refuseImage(ctx.host, 'reference_config_mismatch',
        {registryRef, configDigest, observed: digest});
    }
    configDigest = digest;
  }
  if (!configDigest) refuseImage(hosts[0]?.ip, 'reference_absent', {registryRef, contentIdentity});
  const resolvedEntries = unwrapOrderedResults(await mapBoundedSettled(
    observations,
    HOST_CONCURRENCY,
    async ({ctx, exact}) => {
      const image = exact ?? await loadedConfig(ctx, configDigest, contentIdentity);
      return [ctx.host, buildResolvedHostImage(
        ctx, exact, image, registryRef, contentIdentity, configDigest)];
    },
  ));
  const resolved = {};
  for (const [hostIp, entry] of resolvedEntries) resolved[hostIp] = entry;
  return resolved;
}

/**
 * The load generator's machine identity. Its Node version, driver versions
 * and checkout commit are reported by the load-generator CLI itself, from the
 * process that ran the workload.
 */
function describeLoadGenerator({host, hostFacts}) {
  return {host: host.ip, hostname: hostFacts?.hostname ?? null,
    bootId: hostFacts?.bootId ?? null};
}

const DATA_ROLE = 'data';
const CLIENT_ROLE = 'client';
const LAGRANGE_NODE_ROLE = 'lagrange-node';
const BIND_STORAGE_KIND = 'bind';
const RUNG_USE = Object.freeze({
  [SUBSTRATE_KIND.SINGLE_HOST]: EVIDENCE_USE.FIRST_LOOK,
  [SUBSTRATE_KIND.MULTI_HOST]: EVIDENCE_USE.WORKING,
  [SUBSTRATE_KIND.GCP]: EVIDENCE_USE.FINAL,
});

function interNodePathOf(substrate) {
  if (substrate === SUBSTRATE_KIND.SINGLE_HOST) return INTER_NODE_PATH.BRIDGE;
  return substrate === SUBSTRATE_KIND.GCP ? INTER_NODE_PATH.VPC : INTER_NODE_PATH.LAN;
}

function optionalVmText(value) {
  return value || null;
}

function buildVmHostImageDescriptor(opts) {
  if (!opts) return null;
  const fields = {
    explicitMode: optionalVmText(opts.vmHostMode),
    imageFamily: optionalVmText(opts.vmImageFamily),
    imageProject: optionalVmText(opts.vmImageProject),
    imageName: optionalVmText(opts.vmImageName),
    imageId: optionalVmText(opts.vmImageId),
  };
  const anyPresent = arraySome([
    fields.explicitMode, fields.imageFamily, fields.imageProject, fields.imageName, fields.imageId,
  ], Boolean);
  if (!anyPresent) return null;
  const hasExactImage = Boolean(fields.imageName || fields.imageId);
  const hostMode = fields.explicitMode ?? (hasExactImage ? null : VM_HOST_MODE.STANDARD);
  return Object.freeze({
    hostMode,
    imageProject: fields.imageProject,
    imageFamily: fields.imageFamily,
    imageName: fields.imageName,
    imageId: fields.imageId,
  });
}

async function describeSubstrate({opts, hosts, facts, sshRun}) {
  const single = opts.substrate === SUBSTRATE_KIND.SINGLE_HOST;
  const dataFacts = arrayFilter(facts, (_fact, index) => hosts[index].role === DATA_ROLE);
  const clientFact = arrayFind(facts, (_fact, index) => hosts[index].role === CLIENT_ROLE);
  const linkTypes = await observeLinkTypes({facts: dataFacts, sshRun, opts});
  const placed = single ? Array.from({length: NODE_COUNT}, () => dataFacts[0]) : dataFacts;
  const plan = planLagrangeNodePlacement({
    hosts: arrayMap(placed, (fact) => fact.ip),
    substrate: opts.substrate,
    campaignId: opts.campaignId,
  });
  const hostImage = opts.substrate === SUBSTRATE_KIND.GCP ?
    buildVmHostImageDescriptor(opts) : null;
  return buildSubstrateDescriptor({
    kind: opts.substrate,
    interNodePath: interNodePathOf(opts.substrate),
    hosts: arrayMap(dataFacts, (fact, index) => ({
      hostId: fact.hostId, ip: fact.ip, bootId: fact.bootId, cpus: fact.cpus,
      memGb: fact.memGb, primaryIface: fact.primaryIface, linkType: linkTypes[index],
    })),
    loadGeneratorHostId: clientFact.hostId,
    nodeHostMap: arrayMap(placed, (fact, nodeIndex) => ({
      nodeIndex, hostId: fact.hostId,
      declaredHostId: plan.nodes[nodeIndex].declaredHostId ?? fact.hostname,
      machineHostName: fact.hostname, declaredHostIdentity: plan.declaredHostIdentity,
    })),
    declaredHostCount: plan.declaredHostCount,
    storage: opts.storageRoot ?
      {root: opts.storageRoot, kind: BIND_STORAGE_KIND} :
      {root: null, kind: STORAGE_KIND.CONTAINER_LAYER},
    ...(hostImage ? {hostImage} : {}),
  });
}

function measuredRolesOf(roles) {
  const lagrangeNodes = arrayFilter(roles, (role) => role.role === LAGRANGE_NODE_ROLE);
  if (lagrangeNodes.length > 0) return lagrangeNodes;
  return arrayFilter(
    roles,
    (role) => role.measured !== false && Boolean(role.address || role.host),
  );
}

function roundTripMeasurer({opts, manifest, sshRun, client, parallel = false}) {
  const single = opts.substrate === SUBSTRATE_KIND.SINGLE_HOST;
  return async ({deployment}) => {
    const roleOf = new Map();
    const dataHosts = [];
    for (const role of measuredRolesOf(deployment.roles)) {
      const address = role.address || role.host;
      if (!roleOf.has(address)) {
        roleOf.set(address, role);
        dataHosts.push(address);
      }
    }
    return measureRoundTripMatrix({
      dataHosts,
      loadGenerator: client.ip,
      endpointHost: deployment.endpoint.host,
      sshRun,
      opts,
      parallel,
      shellOf: single ? (address) => nodeNamespaceShell({
        campaignId: manifest.campaignId,
        image: POSTGRES_IMAGE_DEFAULT,
        host: roleOf.get(address).host,
        containerId: roleOf.get(address).containerId,
      }) : () => null,
    });
  };
}

function buildPreparedDeployOpts({opts, manifest, pinned, controllerIp}) {
  return {
    executionTarget: opts.executionTarget,
    lagrangeImage: opts.lagrangeImage,
    lagrangeImageDigest: opts.lagrangeImageDigest || null,
    storageRoot: opts.storageRoot || null,
    lagrangeVersion: opts.lagrangeVersion,
    lagrangeRevision: opts.lagrangeRevision || null,
    productCommit: opts.productCommit || null,
    lagrangeImageContent: opts.lagrangeImageContent || null,
    lagrangeSrcFingerprint: opts.lagrangeSrcFingerprint,
    lagrangeImageByHost: pinned ? Object.fromEntries(arrayMap(Object.entries(pinned),
      ([ip, entry]) => [ip, entry.runRef])) : null,
    substrate: opts.substrate || null,
    ...(manifest.plan.formationWaitSeconds === undefined ? {} :
      {readiness: researchReadinessBudget(manifest.plan.formationWaitSeconds)}),
    proofClientIps: controllerIp ? [controllerIp] : [],
  };
}

function lagrangeNodeRolesOf(roles) {
  return arrayFilter(roles ?? [], (role) => role?.role === LAGRANGE_NODE_ROLE);
}

function shouldCollectLagrangeStorageBreakdown(run, deployment) {
  if (lagrangeNodeRolesOf(deployment?.roles).length > 0) return true;
  return isLagrangeTarget(run?.targetId) || run?.system === COMPARATIVE_TARGET.LAGRANGE;
}

function resolvePreTeardownDataset(datasetOfRun, run, deployment) {
  if (typeof datasetOfRun === 'function') {
    const fromRun = datasetOfRun(run, deployment);
    if (fromRun !== null && fromRun !== undefined) return fromRun;
  }
  return deployment?.dataset ?? null;
}

function buildPreTeardownDiagnosticsCollector({
  includeNodeLogs, evidenceDir, sshRun, opts, datasetOfRun = null,
}) {
  return async ({run, deployment}) => {
    const wantStorage = shouldCollectLagrangeStorageBreakdown(run, deployment);
    if (!includeNodeLogs && !wantStorage) return null;
    const roles = deployment?.roles ?? [];
    const [nodeLogs, storageBreakdown] = await Promise.all([
      includeNodeLogs ? collectContainerLogs({
        containers: measuredRolesOf(roles), runId: run.runId, evidenceDir, sshRun, opts,
      }) : null,
      wantStorage ? collectLagrangeStorageBreakdown({
        containers: lagrangeNodeRolesOf(roles), runId: run.runId, evidenceDir, sshRun, opts,
        dataset: resolvePreTeardownDataset(datasetOfRun, run, deployment),
      }) : null,
    ]);
    return {
      ...(nodeLogs !== null ? {nodeLogs} : {}),
      ...(storageBreakdown !== null ? {storageBreakdown} : {}),
    };
  };
}

function buildResearchSubstrateDeps({substrate, roundTrip, atDeployment, sshRun, opts, client,
  manifest, evidenceDir, datasetOfRun = null}) {
  if (!substrate) return {};
  const telemetryCollectors = createTransactionTelemetryCollectors({
    fetchHttpJson: ({url, signal, timeoutMs}) =>
      httpFromHost({sshRun, opts, from: client.ip, url, signal, timeoutMs}),
    now: Date.now,
    collectServiceDiagnostics: true,
  });
  return {
    measureRoundTrip: roundTrip,
    deploymentRoundTrip: (run) => atDeployment.get(run.runId) ?? null,
    ...telemetryCollectors,
    observeProductQuiescence: createProductQuiescenceObserver({
      createQueryReader: (deployment) => createPsqlQueryReader({
        sshRun,
        opts,
        from: client.ip,
        campaignId: manifest.campaignId,
        endpoint: deployment.endpoint,
        connection: deployment.access.connection,
      }),
    }),
    collectNodeLogs: buildPreTeardownDiagnosticsCollector({
      includeNodeLogs: true, evidenceDir, sshRun, opts, datasetOfRun,
    }),
  };
}

function recordPendingStorageSubdir(pendingStorageByHost, hosts, subDir) {
  if (!subDir) return;
  for (const hostIp of hosts) {
    let set = pendingStorageByHost.get(hostIp);
    if (!set) {
      set = new Set();
      pendingStorageByHost.set(hostIp, set);
    }
    set.add(subDir);
  }
}

function dryRunSubstrate(opts, hosts) {
  const use = RUNG_USE[opts.substrate];
  const hostImage = opts.substrate === SUBSTRATE_KIND.GCP ?
    buildVmHostImageDescriptor(opts) : null;
  return {
    kind: opts.substrate,
    evidenceUse: use,
    note: EVIDENCE_USE_NOTE[use],
    declaredHostIdentity: opts.substrate === SUBSTRATE_KIND.SINGLE_HOST ?
      DECLARED_HOST_IDENTITY.SYNTHETIC : DECLARED_HOST_IDENTITY.OBSERVED,
    hostRoles: arrayMap(hosts, ({name, ip, role}) => ({name, ip, role})),
    ...(hostImage ? {hostImage} : {}),
  };
}

export {
  buildPreTeardownDiagnosticsCollector,
  buildPreparedDeployOpts,
  buildResearchSubstrateDeps,
  buildSubstrateDescriptor,
  campaignImagesByRole,
  collectHostFacts,
  describeLoadGenerator,
  describeSubstrate,
  dryRunSubstrate,
  ensureProductImages,
  mapBoundedSettled,
  recordPendingStorageSubdir,
  resolvePinnedImage,
  roundTripMeasurer,
  unwrapOrderedResults,
};
