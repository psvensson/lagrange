/**
 * Lagrange arm of the comparative benchmark: N product nodes from the
 * campaign's image, ready only by the product's own contracts, with the
 * public PostgreSQL wire listener the canonical adapter connects to.
 *
 * Product contracts read (owners cited):
 * - per-node readiness `GET :8080/readyz` -> 200 `{ready: true}`
 *   (src/bootstrap/owners/bootstrap-readiness-owner.js handleReadinessProbeRequest);
 * - membership, formation and release `GET :8080/management/v1/facts` ->
 *   `topology.readyNodeCount`, `cluster.formation.state === 'FORMED'`, `release.version`
 *   (src/bootstrap/owners/management-v1-owner.js buildFacts);
 * - public PG wire `POST :8081/api/admin/services/sys-postgres-wire/scale`
 *   (src/admin/admin-owner-operations.js; the same desired state as
 *   oltp-scenario-a-lagrange-public-pg-context.js) and its healthy endpoint
 *   `GET :8081/api/admin/discovery/services?serviceId=sys-postgres-wire`
 *   (src/admin/admin-websocket-diagnostics-route-methods.js);
 * - partition leaders and replica placement
 *   `GET :8081/api/admin/diagnostics/partitions?view=leaders` and
 *   `GET :8081/api/admin/diagnostics/partitions?view=placement`
 *   (src/admin/admin-control-snapshot-local-diagnostics-methods.js);
 * - cluster readiness from the system tables over the public PG wire
 *   (real-product-lagrange-readiness-evaluation.js): live ready leases and
 *   connection_state for every node, healthy service endpoints, a routable,
 *   fully replicated leader for every partition - and, after the dataset is
 *   loaded, for every partition of every canonical table - then a probe write
 *   and read-back through the same public wire. `/health` is never readiness.
 * Boot provenance is the product's own startup log line
 * (`version`, `bootedSrcFingerprint`).
 */
import {REQUEST_CELL_AUTH} from './constants.js';
import {requireDeclaredNodeHostId} from
  '../../../src/topology/node-host-identity.js';
import {
  DateConstructor,
  arrayFilter,
  arrayFind,
  arrayFlatMap,
  arrayIsArray,
  arrayMap,
  arraySome,
  dateNow,
  dateToISOString,
  numberIsFinite,
  stringIndexOf,
  stringLastIndexOf,
  stringPadStart,
  stringReplace,
  stringStartsWith,
  stringTrim,
  toStringValue as stringOf,
} from './real-product-captured-intrinsics.js';
import {
  createFormationPlacementWindowSampler,
} from './formation-placement-window-sampler.js';
import {removeCampaignContainers} from './real-product-campaign-cleanup.js';
import {
  DECLARED_HOST_IDENTITY,
  SUBSTRATE_KIND,
} from './raw-observation-research-fields.js';
import {
  DEFAULT_LAGRANGE_OBSERVE_ROLES_DEADLINE_MS,
  DEFAULT_LAGRANGE_ROUTABLE_DEADLINE_MS,
  BENCH_LABEL,
  DEFAULT_POST_FAILURE_DIAGNOSTIC_DEADLINE_MS,
  DEPLOYMENT_FAILURE,
  LAGRANGE_IMAGE_DEFAULT,
  POSTGRES_IMAGE_DEFAULT,
  READINESS_STATE,
  attachRemoteCommandAttribution,
  deploymentFailure,
  isDeploymentFailure,
  requireCampaignId,
  resolveFormationWindow,
  resolveOperationWindow,
  resolveReadinessBudget,
  stripTransientExecutionOptions,
  withExplicitSignalOption,
} from './real-product-deployment-contract.js';
import {
  classifyStorage,
  inspectProducts,
  pinnedVersionPattern,
  runClassOf,
  verifyProductIdentity,
} from './real-product-identity.js';
import {TABLES as CANONICAL_TABLES} from '../reference-client/oltp-state-snapshot-shared.js';
import {
  describeExhaustedDeployment,
  describingReadinessExhaustion,
} from './real-product-exhausted-deployment.js';
import {
  clusterReady,
  leadersReady,
  membershipReady,
  nodeReady,
  observedLeaders,
  placementOf,
  probeVisibility,
  probeWriteReadback,
  publicPgWireReady,
  readPartitions,
  readSystemTables,
  reportedVersions,
} from './real-product-lagrange-observations.js';
import {
  classifyRemoteCommandError,
  createTrackedSshRun,
  dockerRunDetached,
  dockerRunOnceCommand,
  execWithStatus,
  httpFromHost,
  settleConcurrentBatch,
} from './real-product-remote-shell.js';
import {
  bindEndpointToContainer,
  createPsqlQueryReader,
  createPsqlStatementRunner,
} from './real-product-sql-clients.js';

const PORT = Object.freeze({REST: 8080, ADMIN: 8081, TRANSPORT: 8082});
// The image's data directory: the one its Dockerfile hands to the non-root
// runtime USER (`chown 10001:10001 /data`); a path outside it fails with
// EACCES at startup.
const DATA_DIR = '/data';
// The Dockerfile's runtime USER, the owner of DATA_DIR in the image; a test
// holds the two equal.
const RUNTIME_USER = '10001:10001';
// Where the throwaway container that prepares a node's storage directory
// mounts <storage-root>/<campaign>.
const STORAGE_MOUNT = '/campaign';
const NODE_ROLE = 'lagrange-node';
const LISTENER_ROLE = 'sys-postgres-wire';
const PG_WIRE_SERVICE_ID = 'sys-postgres-wire';
const NODE_ID_PREFIX = '00000000-0000-4000-8000-';
const NODE_ID_WIDTH = 12;
const SEMVER_TAG = /:(\d+\.\d+\.\d+)$/u;
const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const REVISION_LABEL = 'org.opencontainers.image.revision';

function nodeIdOf(index) {
  return `${NODE_ID_PREFIX}${stringPadStart(stringOf(index + 1), NODE_ID_WIDTH, '0')}`;
}

const BRIDGE_NETWORK_KIND = 'bridge';
const REFUSED_PLACEMENT = 'refused_node_placement';

/**
 * Where the three nodes run. Today's rule: one node per distinct host on the
 * host's own network. The first look (substrate lab-single-host, research only)
 * is the one exception: every node on the one host, on a campaign-scoped
 * Docker bridge network, standard ports on each node's own bridge address, one
 * declared host identity per node, synthetic (a truthfully declared one-host cluster
 * never becomes ready). Anything else that is not one node per host is refused.
 * @param {{hosts: Array<string>, substrate?: (string|null), campaignId: string}} input
 * @return {Object} {declaredHostCount, network, nodes: [{index, host, name, nodeAddress,
 *   ports, isSeed}]}
 */
function planLagrangeNodePlacement({hosts, substrate = null, campaignId}) {
  requireCampaignId(campaignId);
  const single = substrate === SUBSTRATE_KIND.SINGLE_HOST;
  const distinct = new Set(hosts).size;
  if (single ? distinct !== 1 : distinct !== hosts.length) {
    throw deploymentFailure(REFUSED_PLACEMENT, single ?
      'the single-host substrate places every node on one host' :
      'every node needs its own host; one host for several nodes is the research ' +
      'substrate lab-single-host only', {hosts, substrate});
  }
  const nodes = arrayMap(hosts, (host, index) => {
    const name = `bench-${campaignId}-${NODE_ROLE}-${index + 1}`;
    // The first look declares one synthetic host identity per node, derived from the
    // campaign and the node index, never from an address; every other plan declares
    // the machine name its host answers (declaredHostId null: observed at start).
    return {index, host, name, nodeAddress: single ? name : host,
      declaredHostId: single ? requireDeclaredNodeHostId(
        `${campaignId}-synthetic-host-${index + 1}`) : null,
      ports: {rest: PORT.REST, admin: PORT.ADMIN, transport: PORT.TRANSPORT},
      isSeed: index === 0};
  });
  return {declaredHostCount: hosts.length, nodes,
    declaredHostIdentity: single ? DECLARED_HOST_IDENTITY.SYNTHETIC :
      DECLARED_HOST_IDENTITY.OBSERVED,
    network: single ? {kind: BRIDGE_NETWORK_KIND, name: `bench-${campaignId}-net`} : null};
}

// The node's deployment facts only: identity, the host it runs on, storage
// path, advertised address, listener ports and binds (as
// docs/dockerhub-overview.md deploys a multi-host node), the PG-wire
// credentials the clients use and, on a joiner, the seed it joins. No tuning:
// every timeout, budget and policy stays at the product's shipped default
// (owner decision 2026-11-17), so the arm measures the product as shipped; a
// formation that needs more is a product finding.
function nodeEnv({nodeId, nodeAddress, hostName, seedAddress, isSeed, connection,
  declaredHostCount}) {
  const env = {
    NODE_ID: nodeId, NODE_HOST_ID: hostName, DATA_DIR, NODE_ADDRESS: `${nodeAddress}:${PORT.REST}`,
    REST_API_PORT: PORT.REST, ADMIN_WS_PORT: PORT.ADMIN, TRANSPORT_WS_PORT: PORT.TRANSPORT,
    TRANSPORT_WS_HOST: '0.0.0.0', ADMIN_WS_HOST: '0.0.0.0',
    ADMIN_ALLOW_INSECURE_EXTERNAL_BIND: 'true',
    PGWIRE_AUTH_USER: connection.user, PGWIRE_AUTH_PASSWORD: connection.password,
    PGWIRE_AUTH_DATABASE: connection.database,
  };
  if (!isSeed) {
    env.SEED_NODE_ADDRESS = `${seedAddress}:${PORT.REST}`;
  } else {
    env.FORMATION_DECLARED_HOST_COUNT = declaredHostCount;
  }
  return arrayFlatMap(Object.entries(env), ([key, value]) => ['-e', `${key}=${value}`]);
}

function storageLabel(index) {
  return `lagrange-${index + 1}`;
}

function storageArgs(opts, campaignId, index) {
  return opts.storageRoot ?
    ['-v', `${opts.storageRoot}/${campaignId}/${storageLabel(index)}:${DATA_DIR}`] : [];
}

// With --storage-root, dockerd would create a node's missing bind-mount source
// as 0:0 755, which the image's runtime user cannot write (lab experiment
// 16dce80a, tv-dator 2026-11-14: EACCES at uid 10001). The directory is made
// beforehand, owned by that user, through a throwaway container of the
// PostgreSQL image every data host holds (campaignImagesByRole); the product
// never runs as root and nothing is made world-writable. Re-owning is limited
// to what carries no one else's data: an absent directory, an empty one (as
// dockerd leaves behind) or one the runtime user owns (an earlier run of the
// same campaign). A non-empty directory of another owner is foreign data: the
// node is refused, typed, and the directory is left as it is.
const FOREIGN_STORAGE_EXIT = 3;

// The shell script the throwaway container runs for one node directory.
function storagePreparationScript(dir) {
  return `if [ -d ${dir} ] && [ -n "$(ls -A ${dir})" ] && ` +
    `[ "$(stat -c %u:%g ${dir})" != "${RUNTIME_USER}" ]; then ` +
    `echo "foreign $(stat -c %u:%g ${dir})"; exit ${FOREIGN_STORAGE_EXIT}; fi; ` +
    `mkdir -p ${dir} && chown ${RUNTIME_USER} ${dir}`;
}

async function prepareNodeStorage({sshRun, opts, host, campaignId, index}) {
  if (!opts.storageRoot) return;
  const storagePath = `${opts.storageRoot}/${campaignId}/${storageLabel(index)}`;
  const result = await execWithStatus(sshRun, host, opts, `${dockerRunOnceCommand({campaignId,
    image: POSTGRES_IMAGE_DEFAULT,
    dockerArgs: ['-v', `${opts.storageRoot}/${campaignId}:${STORAGE_MOUNT}`],
    commandArgs: ['sh', '-c',
      storagePreparationScript(`${STORAGE_MOUNT}/${storageLabel(index)}`)]})} 2>&1`);
  if (result.exitCode === 0) return;
  const output = stringTrim(result.stdout);
  if (result.exitCode === FOREIGN_STORAGE_EXIT && stringStartsWith(output, 'foreign ')) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.DEPLOYMENT_COMMAND_FAILED, `${storagePath} on ${host} ` +
      `already holds data owned by ${output.slice('foreign '.length)}, not the runtime user ` +
      `${RUNTIME_USER}; it is never re-owned`, {host, reason: 'storage_foreign_owner', path: storagePath,
      owner: output.slice('foreign '.length)});
  }
  throw deploymentFailure(DEPLOYMENT_FAILURE.DEPLOYMENT_COMMAND_FAILED, 'could not prepare ' +
    `${storagePath} on ${host} for the runtime user ${RUNTIME_USER} (exit ${result.exitCode}): ` +
    output, {host, reason: 'storage_owner_unprepared', path: storagePath, output});
}

function normalizeImageDigest(digest, image) {
  const text = stringTrim(stringOf(digest ?? ''));
  const normalized = stringStartsWith(text, '@') ? text.slice(1) : text;
  if (!SHA256_DIGEST_PATTERN.test(normalized)) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.IDENTITY_UNVERIFIED,
      `Lagrange image digest must be sha256:<64 hex>, got ${digest}`, {image, digest});
  }
  return normalized;
}

function imageRepositoryOf(imageRef) {
  const text = stringTrim(stringOf(imageRef || ''));
  const digestAt = stringIndexOf(text, '@');
  const name = digestAt === -1 ? text : text.slice(0, digestAt);
  const tagAt = stringLastIndexOf(name, ':');
  return tagAt > stringLastIndexOf(name, '/') ? name.slice(0, tagAt) : name;
}

function semverTagOf(imageRef) {
  const text = stringTrim(stringOf(imageRef || ''));
  const digestAt = stringIndexOf(text, '@');
  const name = digestAt === -1 ? text : text.slice(0, digestAt);
  const match = SEMVER_TAG.exec(name);
  return match ? match[1] : null;
}

function rawImageOf(opts) {
  return stringTrim(stringOf(opts.lagrangeImage || opts.image || LAGRANGE_IMAGE_DEFAULT));
}

function digestOptionOf(opts) {
  return opts.lagrangeImageDigest || opts.imageDigest || null;
}

function requiresImagePin(opts) {
  const targetNeedsPin = Boolean(opts.storageRoot || opts.requireImagePin ||
    opts.remoteComparative || opts.executionTarget === 'gcp');
  return targetNeedsPin && !opts.localBuild && !opts.lagrangeImageContent &&
    !opts.lagrangeImageByHost;
}

function resolveInlineDigestImage(rawImage, digestAt, digestOpt) {
  const inlineDigest = normalizeImageDigest(rawImage.slice(digestAt + 1), rawImage);
  if (digestOpt !== null && normalizeImageDigest(digestOpt, rawImage) !== inlineDigest) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.IDENTITY_UNVERIFIED,
      `Lagrange image digest ${inlineDigest} conflicts with pinned ${digestOpt}`,
      {image: rawImage, digest: digestOpt});
  }
  return `${imageRepositoryOf(rawImage)}@${inlineDigest}`;
}

function resolveLagrangeContainerImage(opts = {}) {
  const rawImage = rawImageOf(opts);
  const digestOpt = digestOptionOf(opts);
  const digestAt = stringIndexOf(rawImage, '@');
  if (digestAt !== -1) return resolveInlineDigestImage(rawImage, digestAt, digestOpt);
  if (digestOpt !== null) {
    return `${imageRepositoryOf(rawImage)}@${normalizeImageDigest(digestOpt, rawImage)}`;
  }
  if (requiresImagePin(opts)) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.IDENTITY_UNVERIFIED,
      `Lagrange image must be pinned by @sha256 digest or content identity, got ${rawImage}`,
      {image: rawImage});
  }
  return rawImage;
}

// A digest reference pins the artifact but not a version string: the expected
// product version then comes from the campaign (opts.lagrangeVersion).
function versionPatternOf(imageRef, expectedVersion) {
  if (expectedVersion) return new RegExp(`^${stringReplace(expectedVersion, /\./gu, '\\.')}$`, 'u');
  return pinnedVersionPattern(imageRef, SEMVER_TAG,
    (version) => new RegExp(`^${stringReplace(version, /\./gu, '\\.')}$`, 'u'));
}

// The image a host runs: its content-pinned reference when the campaign pinned
// one per host (every data host must have it), else the campaign's reference.
function imageForHost(opts, host, image) {
  if (!opts.lagrangeImageByHost) return image;
  if (!Object.hasOwn(opts.lagrangeImageByHost, host)) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.IDENTITY_UNVERIFIED,
      `the pinned Lagrange image names no reference for host ${host}`, {host});
  }
  return opts.lagrangeImageByHost[host];
}

// The image's revision label, or null: Docker answered no labels, or the image
// carries none (the explicit unlabelled state the revision pin refuses).
function revisionLabelOf(product) {
  if (product.imageLabels === null || !Object.hasOwn(product.imageLabels, REVISION_LABEL)) {
    return null;
  }
  return product.imageLabels[REVISION_LABEL];
}

function resolveFormationClock(inputNow, inputNowFn, opts) {
  if (typeof inputNowFn === 'function') return inputNowFn;
  if (typeof inputNow === 'function') return inputNow;
  if (typeof opts?.nowFn === 'function') return opts.nowFn;
  if (typeof opts?.now === 'function') return opts.now;
  return dateNow;
}

function isFormationTerminalError(error) {
  return error?.code === DEPLOYMENT_FAILURE.READINESS_EXHAUSTED ||
    error?.code === DEPLOYMENT_FAILURE.WATCHDOG_STOPPED;
}

function hasAbortedFlag(error, classified, opCtx) {
  return Boolean(error?.aborted || classified.aborted || opCtx?.signal?.aborted);
}

function hasDeadlineExpiredFlag(error, classified, opCtx) {
  return Boolean(error?.deadlineExpired || classified.deadlineExpired ||
    (numberIsFinite(opCtx?.deadlineAtMs) && opCtx.now() >= opCtx.deadlineAtMs));
}

function toReadinessExhausted(component, error, opCtx) {
  const classified = classifyRemoteCommandError(error);
  const aborted = hasAbortedFlag(error, classified, opCtx);
  const deadlineExpired = hasDeadlineExpiredFlag(error, classified, opCtx);
  const timedOut = !aborted && Boolean(error?.timedOut || classified.timedOut);
  const observerInfrastructure = !aborted && !deadlineExpired &&
    Boolean(error?.observerInfrastructure || classified.observerInfrastructure);
  const lastProbeError = {
    error: classified.message, aborted, deadlineExpired, timedOut,
    transportError: Boolean(error?.transportError || classified.transportError),
    observerInfrastructure,
  };
  const diagnostic = {
    component, aborted, deadlineExpired, timedOut, observerInfrastructure,
    last: lastProbeError, lastObservation: lastProbeError, lastProbeError,
  };
  const failure = deploymentFailure(DEPLOYMENT_FAILURE.READINESS_EXHAUSTED,
    `${component} did not complete: ${classified.message}`, diagnostic);
  attachRemoteCommandAttribution(failure, classified, error);
  return Object.assign(failure, {
    aborted, deadlineExpired, timedOut, observerInfrastructure,
    lastProbeError, lastObservation: lastProbeError,
  });
}

function wrapFormationFailure(ctx, component, error) {
  if (isFormationTerminalError(error)) return error;
  const classified = classifyRemoteCommandError(error);
  if (!hasAbortedFlag(error, classified, ctx) &&
      !hasDeadlineExpiredFlag(error, classified, ctx)) {
    return error;
  }
  return toReadinessExhausted(component, error, ctx);
}

function remainingFormationMs(ctx) {
  if (!numberIsFinite(ctx.deadlineAtMs)) return null;
  return ctx.deadlineAtMs - ctx.now();
}

function resolveLagrangeImageAndVersion(opts) {
  const rawImage = opts.lagrangeImage || opts.image || LAGRANGE_IMAGE_DEFAULT;
  return {
    image: resolveLagrangeContainerImage(opts),
    expectedVersion: opts.lagrangeVersion || semverTagOf(rawImage),
  };
}

async function attachFormationCleanupAndRolesOnError({
  error,
  formationTracker,
  roles,
  opts,
  clientIp,
  hosts,
  campaignId,
  sshRun,
  cleanOpts,
  campaignNetwork,
}) {
  await formationTracker.settleInFlight();
  if (error && typeof error === 'object' && !arrayIsArray(error.roles)) {
    error.roles = [...roles];
  }
  if (opts.cleanupOnFailure) {
    error.cleanup = await removeCampaignContainers({
      hosts: clientIp ? [...hosts, clientIp] : hosts,
      campaignId,
      sshRun,
      opts: cleanOpts,
      campaignNetwork,
    });
  }
}

/**
 * @param {{hosts: Array<string>, clientIp: string, sshRun: Function,
 *   opts: Object, campaignId: string, sleep: Function, signal?: AbortSignal|null,
 *   deadlineAtMs?: number|null, deadlineMs?: number|null,
 *   now?: Function, nowFn?: Function}} input
 * @return {Promise<Object>} the deployment (record fields + `access` and
 *   `operations`, which the record never carries)
 */
async function deployLagrangeCluster({hosts, clientIp, sshRun, opts = {}, campaignId, sleep,
  onNodesStarted = async () => {}, signal = null, deadlineAtMs = null, deadlineMs = null, now,
  nowFn}) {
  requireCampaignId(campaignId);
  const plan = planLagrangeNodePlacement({hosts, substrate: opts.substrate ?? null, campaignId});
  const {image, expectedVersion} = resolveLagrangeImageAndVersion(opts);
  const connection = {user: REQUEST_CELL_AUTH.USER, password: REQUEST_CELL_AUTH.PASSWORD,
    database: REQUEST_CELL_AUTH.DATABASE};
  const clock = resolveFormationClock(now, nowFn, opts);
  const cleanOpts = stripTransientExecutionOptions(opts);
  const budget = resolveReadinessBudget(opts);
  const formationWindow = resolveFormationWindow({clock, budget, opts, signal, deadlineAtMs,
    deadlineMs});
  const formationTracker = createTrackedSshRun(sshRun, formationWindow.signal);
  const ctx = {
    sshRun: formationTracker.trackedSshRun,
    settleInFlight: formationTracker.settleInFlight,
    opts: cleanOpts,
    clientIp,
    sleep,
    now: clock,
    signal: formationWindow.signal,
    deadlineAtMs: formationWindow.deadlineAtMs,
    deadlineMs: formationWindow.deadlineMs,
    formationStartedAtMs: formationWindow.startedAtMs,
    formationDeadlineMs: formationWindow.deadlineMs,
    budget,
    connection,
    expectedVersion,
  };
  const postFailureTracker = createTrackedSshRun(sshRun, null);
  const roles = [];
  const nodeReadiness = [];
  const formed = {listener: null, times: {}};
  try {
    return await describingReadinessExhaustion(
      async () => {
        try {
          return await formLagrangeCluster({ctx, rawSshRun: sshRun, plan, image, connection,
            roles, nodeReadiness, formed, campaignId, onNodesStarted});
        } catch (error) {
          throw wrapFormationFailure(ctx, 'lagrange-formation', error);
        } finally {
          formed.placementWindowSampler?.stop();
          await formationTracker.settleInFlight();
        }
      },
      async (failure) => {
        const diagWindow = resolveOperationWindow({
          clock,
          defaultDeadlineMs: DEFAULT_POST_FAILURE_DIAGNOSTIC_DEADLINE_MS,
          callerSignal: null,
        });
        const postFailureOpts = withExplicitSignalOption(cleanOpts, null);
        const postFailureCtx = {
          ...ctx,
          sshRun: postFailureTracker.trackedSshRun,
          settleInFlight: postFailureTracker.settleInFlight,
          opts: postFailureOpts,
          signal: null,
          deadlineAtMs: diagWindow.deadlineAtMs,
          deadlineMs: diagWindow.deadlineMs,
        };
        const described = await describeExhaustedDeployment({
          targetId: 'lagrange',
          topology: lagrangeTopology(plan.nodes),
          sshRun: postFailureTracker.trackedSshRun,
          opts: postFailureOpts,
          deadlineAtMs: diagWindow.deadlineAtMs,
          now: clock,
          roles: [...roles],
          endpoint: exhaustedEndpoint(formed.listener, roles),
          dataDir: DATA_DIR,
          readVersions: async (products) => {
            try {
              return await reportedVersions(postFailureCtx, withNodeAddresses(products, roles));
            } finally {
              await postFailureTracker.settleInFlight();
            }
          },
          failure,
        });
        return {...described, formationTimes: {...formed.times},
          ...endFormationPlacementWindow(formed)};
      },
    );
  } catch (error) {
    attachPlacementWindowOnError(error, formed);
    await attachFormationCleanupAndRolesOnError({
      error,
      formationTracker,
      roles,
      opts,
      clientIp,
      hosts,
      campaignId,
      sshRun,
      cleanOpts,
      campaignNetwork: plan.network !== null,
    });
    throw error;
  }
}

// The probes address a product by its node's address, which the container
// inspection does not know; products come back in role order.
function withNodeAddresses(products, roles) {
  products.forEach((product, index) => {
    product.address = roles[index].address;
  });
  return products;
}

function lagrangeTopology(nodes) {
  return {description: `${nodes.length} Lagrange nodes; clients use the public ` +
    'PostgreSQL wire listener directly', clientPath: 'public-pg-wire'};
}

// The client endpoint an exhausted formation had named: the public PG-wire
// listener on its node's container, or none when readiness ran out first.
function exhaustedEndpoint(listener, roles) {
  if (!listener) return null;
  const node = arrayFind(roles, (role) => role.nodeId === listener.nodeId);
  return {protocol: 'postgresql', serviceId: PG_WIRE_SERVICE_ID, host: listener.host,
    port: listener.port, containerId: node.containerId, binding: null};
}

// The host identity a node declares (NODE_HOST_ID, required at boot; owner
// decision D3 2026-11-17): the name of the machine its container runs on,
// observed on that machine. An unreadable or invalid answer refuses the node
// before it starts; the name is never derived from the address.
const HOST_NAME_COMMAND = 'hostname';

async function observeHostName({sshRun, opts, host}) {
  const answer = stringTrim(stringOf(await sshRun(host, opts, HOST_NAME_COMMAND) ?? ''));
  try {
    return requireDeclaredNodeHostId(answer);
  } catch (error) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.DEPLOYMENT_COMMAND_FAILED,
      `host ${host} answered ${HOST_NAME_COMMAND} ${JSON.stringify(answer)}: ${error.message}`,
      {host, reason: 'host_name_unreadable', answer});
  }
}

// The address probes use: the host for a node on the host's network, the node's
// address on the campaign bridge otherwise.
const BRIDGE_ADDRESS_FORMAT = '{{(index .NetworkSettings.Networks "NET").IPAddress}}';

async function bridgeAddressOf({sshRun, opts, host, containerId, network}) {
  const format = stringReplace(BRIDGE_ADDRESS_FORMAT, 'NET', network.name);
  const answer = stringTrim(stringOf(await sshRun(host, opts,
    `docker inspect -f '${format}' ${containerId}`)));
  if (answer === '') {
    throw deploymentFailure(DEPLOYMENT_FAILURE.DEPLOYMENT_COMMAND_FAILED,
      `container ${containerId} has no address on ${network.name}`, {host, network});
  }
  return answer;
}

async function createCampaignNetwork({sshRun, opts, host, campaignId, network}) {
  try {
    await sshRun(host, opts, `docker network create --label ${BENCH_LABEL.CAMPAIGN}=${campaignId} ` +
      `${network.name}`);
  } catch (error) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.DEPLOYMENT_COMMAND_FAILED,
      `docker network create ${network.name} on ${host} failed: ${classifyRemoteCommandError(
        error).message}`, {host, network});
  }
}

async function startLagrangeNode({sshRun, opts, node, plan, seedNode, image, connection,
  campaignId}) {
  const nodeId = nodeIdOf(node.index);
  const machineHostName = await observeHostName({sshRun, opts, host: node.host});
  // The identity the node declares: its synthetic id on the first look, otherwise the
  // observed machine name. The machine's real name is recorded either way.
  const hostName = node.declaredHostId ?? machineHostName;
  const started = await dockerRunDetached({sshRun, opts, host: node.host, campaignId,
    role: NODE_ROLE, ordinal: node.index + 1, image: imageForHost(opts, node.host, image),
    ...(plan.network ? {network: plan.network.name} : {}),
    dockerArgs: [...storageArgs(opts, campaignId, node.index),
      ...nodeEnv({nodeId, nodeAddress: node.nodeAddress, hostName,
        seedAddress: seedNode.nodeAddress, isSeed: node.isSeed, connection,
        declaredHostCount: plan.declaredHostCount})]});
  const address = plan.network ? await bridgeAddressOf({sshRun, opts, host: node.host,
    containerId: started.containerId, network: plan.network}) : node.host;
  return {role: NODE_ROLE, host: node.host, address, containerId: started.containerId, nodeId,
    declaredHostId: hostName, machineHostName,
    declaredHostIdentity: plan.declaredHostIdentity};
}

async function startJoinerNodes({sshRun, opts, plan, image, connection, campaignId, roles}) {
  const joiners = arrayFilter(plan.nodes, (node) => !node.isSeed);
  let cancelled = false;
  const settledJoiners = await Promise.allSettled(arrayMap(joiners, async (node) => {
    try {
      await prepareNodeStorage({sshRun, opts, host: node.host, campaignId, index: node.index});
    } catch (error) {
      cancelled = true;
      throw error;
    }
    if (cancelled) return null;
    try {
      const role = await startLagrangeNode({sshRun, opts, node, plan, seedNode: plan.nodes[0],
        image, connection, campaignId});
      roles.push(role);
      return role;
    } catch (error) {
      cancelled = true;
      throw error;
    }
  }));
  const rejectedJoiner = arrayFind(settledJoiners, (entry) => entry.status === 'rejected');
  if (rejectedJoiner) {
    const reason = rejectedJoiner.reason;
    if (reason && typeof reason === 'object') {
      reason.roles = [...roles];
      if (reason.diagnostic && typeof reason.diagnostic === 'object') {
        reason.diagnostic = {...reason.diagnostic, roles: [...roles]};
      }
    }
    throw reason;
  }
}

function assertExpectedLagrangeRevision(products, expectedRevision) {
  if (!expectedRevision) return;
  const wrong = arrayFilter(products, (product) =>
    revisionLabelOf(product) !== expectedRevision);
  if (wrong.length > 0) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.IDENTITY_UNVERIFIED,
      `image revision label differs from ${expectedRevision}`,
      {hosts: arrayMap(wrong, (one) => [one.host, revisionLabelOf(one)])});
  }
}

const FULL_COMMIT_LABEL = /^[0-9a-f]{40}$/u;

// A declared product commit is checked against the image's revision label when the label is a
// full commit id; an `unknown`, absent or abbreviated label cannot contradict it (the booted
// source fingerprint alone decides, and the record says the label was not available).
function assertDeclaredProductRevision(products, declaredCommit) {
  if (!declaredCommit) return;
  const wrong = arrayFilter(products, (product) => {
    const label = revisionLabelOf(product);
    return FULL_COMMIT_LABEL.test(label ?? '') && label !== declaredCommit;
  });
  if (wrong.length > 0) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.IDENTITY_UNVERIFIED,
      `image revision label differs from the declared product commit ${declaredCommit}`,
      {hosts: arrayMap(wrong, (one) => [one.host, revisionLabelOf(one)])});
  }
}

async function readSystemTablesForReady(postQuery, readyCtx) {
  try {
    return await readSystemTables(postQuery, readyCtx);
  } catch (error) {
    if (isDeploymentFailure(error)) throw error;
    const classified = classifyRemoteCommandError(error);
    if (error?.aborted === true || error?.deadlineExpired === true ||
        classified.aborted || classified.deadlineExpired ||
        readyCtx.signal?.aborted) {
      throw toReadinessExhausted('lagrange-system-tables', error, readyCtx);
    }
    throw error;
  }
}

const EXPECTED_SRC_FINGERPRINT_PATTERN = /^(?:sha256:[0-9a-f]{4,64}|[0-9a-f]{16,64})$/u;

function resolveExpectedLagrangeSrcFingerprint(opts) {
  const hasExplicit = Object.hasOwn(opts, 'lagrangeSrcFingerprint') ||
    Object.hasOwn(opts, 'expectedSrcFingerprint');
  if (!hasExplicit) return null;
  const candidate = stringTrim(stringOf(
    opts.lagrangeSrcFingerprint ?? opts.expectedSrcFingerprint ?? '',
  ));
  if (!EXPECTED_SRC_FINGERPRINT_PATTERN.test(candidate)) {
    throw deploymentFailure(
      DEPLOYMENT_FAILURE.IDENTITY_UNVERIFIED,
      `Lagrange deployment requires a valid expectedSrcFingerprint, got ${JSON.stringify(candidate)}`,
      {expectedSrcFingerprint: candidate},
    );
  }
  return candidate;
}

// The product's placement window, sampled beside the readiness wait through the raw ssh runner
// (the formation's in-flight settlement never waits for a sample). Never awaited by the wait.
function startFormationPlacementWindow({ctx, rawSshRun, roles, formed}) {
  const fetchHttpJson = ({url, signal, timeoutMs}) => httpFromHost({sshRun: rawSshRun,
    opts: ctx.opts, from: ctx.clientIp, url, signal, timeoutMs});
  formed.placementWindowSampler = createFormationPlacementWindowSampler({
    rolesOf: () => arrayFilter(roles, (role) => role.role === NODE_ROLE),
    fetchHttpJson, now: ctx.now, pollIntervalMs: ctx.budget.intervalMs,
    windowStartedAtMs: Date.parse(formed.times.containersStartedAt),
  });
  formed.placementWindowSampler.start();
}

// Stops the sampler (idempotent) and states what it kept; nothing when it never started.
function endFormationPlacementWindow(formed) {
  const sampler = formed.placementWindowSampler;
  if (!sampler) return {};
  sampler.stop();
  return {formationPlacementWindow: sampler.record()};
}

// An error leaves carrying what the sampler kept, also when the exhausted description threw
// (`deploymentUnobservable`) or the failure was not a readiness exhaustion; a described deployment
// already states it.
function attachPlacementWindowOnError(error, formed) {
  const sampler = formed.placementWindowSampler;
  if (!sampler || !error || typeof error !== 'object') return;
  if (error.deployment?.formationPlacementWindow) return;
  error.formationPlacementWindow = sampler.record();
}

async function bindLagrangeListeners({ctx, listeners, nodeRoles, campaignId}) {
  const bindRemainingMs = remainingFormationMs(ctx);
  if (bindRemainingMs !== null && bindRemainingMs <= 0) {
    throw toReadinessExhausted(
      'lagrange-endpoint-bind',
      Object.assign(new Error('readiness probe formation deadline expired'),
        {deadlineExpired: true}),
      ctx,
    );
  }
  return settleConcurrentBatch(
    listeners,
    async (oneListener) => {
      const listenerNode = arrayFind(
        nodeRoles,
        (role) => role.nodeId === oneListener.nodeId,
      );
      const binding = await bindEndpointToContainer({
        sshRun: ctx.sshRun,
        opts: ctx.opts,
        campaignId,
        endpoint: {host: oneListener.host, port: oneListener.port},
        candidates: arrayFilter(
          nodeRoles,
          (role) => role.address === oneListener.host,
        ),
        signal: ctx.signal,
        timeoutMs: bindRemainingMs ?? undefined,
        settleInFlight: ctx.settleInFlight ?? null,
      });
      return {listener: oneListener, listenerNode, binding};
    },
    ctx.settleInFlight ?? null,
  );
}

async function formLagrangeCluster({ctx, rawSshRun, plan, image, connection, roles, nodeReadiness,
  formed, campaignId, onNodesStarted}) {
  const {sshRun, opts} = ctx;
  const [seedNode] = plan.nodes;
  if (plan.network) {
    await createCampaignNetwork({sshRun, opts, host: seedNode.host, campaignId,
      network: plan.network});
  }
  await prepareNodeStorage({sshRun, opts, host: seedNode.host, campaignId, index: 0});
  roles.push(await startLagrangeNode({sshRun, opts, node: seedNode, plan, seedNode, image,
    connection, campaignId}));
  await startJoinerNodes({sshRun, opts, plan, image, connection, campaignId, roles});
  ctx.watchedRoles = [...roles];
  // The containers are up and the readiness wait has not begun: a caller may look at its network.
  const stampedAt = () => dateToISOString(new DateConstructor(ctx.now()));
  formed.times.containersStartedAt = stampedAt();
  formed.times.pollIntervalMs = ctx.budget.intervalMs;
  startFormationPlacementWindow({ctx, rawSshRun, roles, formed});
  await onNodesStarted({roles: [...roles]});
  formed.times.firstPollAt = stampedAt();
  const seedAddress = roles[0].address;
  nodeReadiness.push(await nodeReady(ctx, seedAddress));
  if (plan.nodes.length > 1) {
    const joinerReady = await settleConcurrentBatch(
      arrayMap(arrayFilter(roles, (role) => role.address !== seedAddress),
        (role) => role.address),
      (address) => nodeReady(ctx, address),
      ctx.settleInFlight ?? null,
    );
    nodeReadiness.push(...joinerReady);
  }
  const inspectedProducts = await inspectProducts({
    sshRun,
    opts,
    roles,
    signal: ctx.signal,
    deadlineAtMs: ctx.deadlineAtMs,
    now: ctx.now,
  });
  const products = verifyProductIdentity(
    await reportedVersions(ctx, withNodeAddresses(inspectedProducts, roles)),
    {[NODE_ROLE]: {imageRef: image, contentIdentity: opts.lagrangeImageContent ?? null,
      versionPattern: versionPatternOf(image, ctx.expectedVersion),
      expectedSrcFingerprint: resolveExpectedLagrangeSrcFingerprint(opts),
      expectedGitCommit: opts.expectedGitCommit || null}});
  assertExpectedLagrangeRevision(products, opts.lagrangeRevision);
  assertDeclaredProductRevision(products, opts.productCommit);
  const membership = await membershipReady(ctx, seedAddress, plan.nodes.length,
    plan.declaredHostCount);
  const listeners = await publicPgWireReady(ctx, seedAddress, roles);
  const listener = listeners[0];
  formed.listener = listener;
  const leaders = await leadersReady(ctx, seedAddress);
  const target = {sshRun, opts, from: ctx.clientIp, campaignId,
    endpoint: {host: listener.host, port: listener.port}, connection};
  const query = createPsqlQueryReader(target);
  const sql = {query, statement: createPsqlStatementRunner(target)};
  const nodeRoles = [...roles];
  const cluster = await clusterReady(ctx, 'lagrange-system-tables', query, nodeRoles);
  const visibility = probeVisibility(listener.nodeId, nodeRoles);
  const probe = await probeWriteReadback(ctx, sql, campaignId, visibility);
  const boundListeners = await bindLagrangeListeners({
    ctx, listeners, nodeRoles, campaignId,
  });
  for (const {listener: boundListener, listenerNode, binding: listenerBinding} of boundListeners) {
    roles.push({
      role: LISTENER_ROLE,
      host: listenerNode.host,
      address: boundListener.host,
      containerId: listenerBinding.containerId,
      nodeId: boundListener.nodeId,
      port: boundListener.port,
    });
  }
  const binding = boundListeners[0].binding;
  const storage = arrayMap(products, (product) => classifyStorage(product, DATA_DIR));
  const endpoint = {protocol: 'postgresql', serviceId: PG_WIRE_SERVICE_ID,
    host: listener.host, port: listener.port, containerId: binding.containerId,
    binding};
  const placementWindowRecord = endFormationPlacementWindow(formed);
  const observedAt = dateToISOString(new DateConstructor(ctx.now()));
  const placement = placementOf(await readPartitions(ctx, seedAddress), roles, observedAt);
  const postTracker = createTrackedSshRun(rawSshRun, null);
  const postSqlTarget = {
    sshRun: postTracker.trackedSshRun,
    opts,
    from: ctx.clientIp,
    campaignId,
    // The live endpoint: a restart that moves its node's address moves it here.
    endpoint,
    connection,
  };
  const postQuery = createPsqlQueryReader(postSqlTarget);
  const postSql = {query: postQuery, statement: createPsqlStatementRunner(postSqlTarget)};
  const basePostFormationCtx = {
    sshRun: postTracker.trackedSshRun,
    settleInFlight: postTracker.settleInFlight,
    opts,
    clientIp: ctx.clientIp,
    sleep: ctx.sleep,
    now: ctx.now,
    signal: null,
    deadlineAtMs: null,
    deadlineMs: null,
    budget: ctx.budget,
    connection: ctx.connection,
    expectedVersion: ctx.expectedVersion,
    watchedRoles: nodeRoles,
  };
  // After a restart a node on the campaign bridge may have another address: every
  // node's address is observed again before any probe, the endpoint follows its node,
  // and what changed is returned for the record.
  const observeNodeAddresses = async (sshRunOf) => {
    const changes = [];
    for (const role of arrayFilter(roles, (one) => one.role === NODE_ROLE)) {
      const before = role.address;
      const after = plan.network ? await bridgeAddressOf({sshRun: sshRunOf, opts, host: role.host,
        containerId: role.containerId, network: plan.network}) : role.host;
      for (const one of arrayFilter(roles, (candidate) => candidate.containerId ===
        role.containerId)) one.address = after;
      if (endpoint.containerId === role.containerId) endpoint.host = after;
      if (after !== before) changes.push({containerId: role.containerId, before, after});
    }
    return {addressChanges: changes};
  };
  return {
    targetId: 'lagrange',
    topology: lagrangeTopology(plan.nodes),
    roles, storage, runClass: runClassOf(storage),
    readiness: {state: READINESS_STATE.READY, observedAt,
      evidence: {nodes: nodeReadiness, membership, publicPgWire: listener,
        publicPgWireListeners: listeners, leaders, cluster, probe}},
    identity: {products},
    placement,
    endpoint,
    access: {connection},
    // The clock facts of the formation: from the containers started (the caller's hook ran
    // then and never delays the readiness polls) to the readiness owner's verdict.
    formationTimes: {...formed.times, readyObservedAt: observedAt},
    ...placementWindowRecord,
    operations: {
      // After the canonical load: every partition of every canonical table
      // routable and replicated, or a typed readiness exhaustion.
      observePlacement: async ({signal: callSignal, deadlineAtMs: callDeadlineAtMs,
        deadlineMs: callDeadlineMs, requiredTables = null} = {}) => {
        const win = resolveOperationWindow({
          clock: ctx.now,
          defaultDeadlineMs: DEFAULT_LAGRANGE_ROUTABLE_DEADLINE_MS,
          callerDeadlineAtMs: callDeadlineAtMs,
          callerDeadlineMs: callDeadlineMs,
          callerSignal: callSignal,
        });
        const routableCtx = {
          ...basePostFormationCtx,
          signal: win.signal,
          deadlineAtMs: win.deadlineAtMs,
          deadlineMs: win.deadlineMs,
          formationStartedAtMs: win.startedAtMs,
          formationDeadlineMs: win.deadlineMs,
          budget: {...ctx.budget},
        };
        const effectiveRequiredTables = Array.isArray(requiredTables) && requiredTables.length > 0 ?
          requiredTables :
          arrayMap(CANONICAL_TABLES, (table) => table.name);
        try {
          const routable = await clusterReady(
            routableCtx,
            'lagrange-canonical-tables-routable',
            postQuery,
            nodeRoles,
            effectiveRequiredTables,
          );
          const partitionsAnswer = await readPartitions(routableCtx, roles[0].address);
          return {
            ...placementOf(partitionsAnswer, roles,
              dateToISOString(new DateConstructor(ctx.now()))),
            routable,
          };
        } finally {
          await postTracker.settleInFlight();
        }
      },
      // The arm's readiness contract again (after a product restart).
      awaitReady: async ({signal: readySignal, deadlineAtMs: readyDeadlineAtMs,
        deadlineMs: readyDeadlineMs} = {}) => {
        const win = resolveOperationWindow({
          clock: ctx.now,
          defaultDeadlineMs: ctx.budget.formationDeadlineMs,
          callerDeadlineAtMs: readyDeadlineAtMs,
          callerDeadlineMs: readyDeadlineMs,
          callerSignal: readySignal,
        });
        const readyCtx = {
          ...basePostFormationCtx,
          signal: win.signal,
          deadlineAtMs: win.deadlineAtMs,
          deadlineMs: win.deadlineMs,
          formationStartedAtMs: win.startedAtMs,
          formationDeadlineMs: win.deadlineMs,
          watchedRoles: nodeRoles,
        };
        const addresses = await observeNodeAddresses(basePostFormationCtx.sshRun);
        try {
          const systemReady = await clusterReady(
            readyCtx,
            'lagrange-system-tables',
            postQuery,
            nodeRoles,
          );
          const tables = await readSystemTablesForReady(postQuery, readyCtx);
          const presentCanonical = arrayFilter(
            arrayMap(CANONICAL_TABLES, (table) => table.name),
            (name) => arraySome(tables.partitions, (row) => row.table_name === name),
          );
          const cluster = presentCanonical.length > 0 ?
            await clusterReady(
              readyCtx,
              'lagrange-canonical-tables-routable',
              postQuery,
              nodeRoles,
              presentCanonical,
            ) :
            systemReady;
          return {
            cluster,
            probe: await probeWriteReadback(readyCtx, postSql, campaignId, visibility),
            ...addresses,
          };
        } finally {
          await postTracker.settleInFlight();
        }
      },
      observeRoles: async ({signal: callSignal, deadlineAtMs: callDeadlineAtMs,
        deadlineMs: callDeadlineMs} = {}) => {
        const win = resolveOperationWindow({
          clock: ctx.now,
          defaultDeadlineMs: DEFAULT_LAGRANGE_OBSERVE_ROLES_DEADLINE_MS,
          callerDeadlineAtMs: callDeadlineAtMs,
          callerDeadlineMs: callDeadlineMs,
          callerSignal: callSignal,
        });
        const rolesCtx = {
          ...basePostFormationCtx,
          signal: win.signal,
          deadlineAtMs: win.deadlineAtMs,
          deadlineMs: win.deadlineMs,
        };
        try {
          return {leaders: await observedLeaders(rolesCtx, roles[0].address)};
        } finally {
          await postTracker.settleInFlight();
        }
      },
    },
  };
}

export {
  deployLagrangeCluster,
  planLagrangeNodePlacement,
  resolveLagrangeContainerImage,
};
