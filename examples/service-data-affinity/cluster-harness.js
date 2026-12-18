import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createWriteStream, mkdtempSync} from 'node:fs';
import {mkdir, readFile, rm} from 'node:fs/promises';
import {hostname, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {AdminWsClient} from '../../scripts/examples/admin-ws-client.js';
import {resolveListenerPorts} from '../../src/config/listener-port-model.js';
import {createPortAllocator} from '../../src/test-helpers/port-allocator.js';
import {refuseUnderProbe} from '../../src/test-helpers/probe-guard.js';
import {DEFAULT_TARGET} from './lagrange-loader.js';

const DEFAULT_NODE_COUNT = 5;
const BASE_REST_PORT = 8080;
// Local fixed-port mode: each node opens REST, admin WS, and node-to-node WS
// transport (REST + 2), so co-located nodes need a stride of 4.
const PORT_STRIDE = 4;
const DOCKER_ADMIN_PORT = 8081;
const DEFAULT_LOCAL_HOST = 'localhost';
const LOOPBACK_HOST = '127.0.0.1';
const HTTP_PROTOCOL = 'http://';
const WS_PROTOCOL = 'ws://';
const ADMIN_STREAM_PATH = '/api/admin/stream';
const CLUSTER_DATA_ROOT = 'data/examples/movielens-lagrange-cluster';
const TEMP_DATA_ROOT_PREFIX = 'lagrange-local-cluster-';
const ADMIN_QUERY_TIMEOUT_MS = 10_000;
const ADMIN_WAIT_TIMEOUT_MS = 60_000;
const ADMIN_POLL_INTERVAL_MS = 250;
const CLUSTER_FORM_TIMEOUT_MS = 180_000;
const CLUSTER_POLL_INTERVAL_MS = 1_000;
const STOP_GRACE_MS = 15_000;
const STOP_POLL_INTERVAL_MS = 250;
const FORCE_KILL_REAP_MS = 5_000;
const PORTS_PER_NODE = 3;
const DEFAULT_LOG_LEVEL = 'info';
const NODE_STATUS_ACTIVE = 'active';
const SIGNAL_TERM = 'SIGTERM';
const SIGNAL_KILL = 'SIGKILL';
const NODE_ENTRYPOINT = 'src/index.js';
const CLI_DATA_DIR_FLAG = '--data-dir';
const CLI_SEED_FLAG = '--seed';
const SEED_ONLY_FORMATION_ENV = 'FORMATION_DECLARED_HOST_COUNT';
const SQL_HEALTH_CHECK = 'SELECT 1';
const SQL_SELECT_NODES = 'SELECT node_id, status FROM nodes';
const HARNESS_MODE_LOCAL = 'local-processes';
const HARNESS_MODE_DOCKER = 'docker';
const HARNESS_MODE_EXTERNAL = 'external';
const UTF8_ENCODING = 'utf8';
const NODE_PREFIX = 'node-';
const LOG_EXTENSION = '.log';
const DOCKER_SCENARIO_NAME = 'movielens-service-data-affinity-demo';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const EPHEMERAL_ALLOCATOR_SCOPE = fileURLToPath(import.meta.url);
const LOCAL_CLUSTER_ROLLBACK_FAILURE_NOTICE =
  'Local cluster rollback also failed; preserving the startup failure.\n';

function nodePorts(index) {
  const ports = resolveListenerPorts({
    restApiPort: BASE_REST_PORT + index * PORT_STRIDE,
  });
  return Object.freeze({
    restPort: ports.restApiPort,
    adminPort: ports.adminWebSocketPort,
    transportPort: ports.transportWebSocketPort,
  });
}

function allocateEphemeralNodePorts(
  nodeCount,
  scopeId = EPHEMERAL_ALLOCATOR_SCOPE,
) {
  if (!Number.isInteger(nodeCount) || nodeCount <= 0) {
    throw new RangeError(
      `nodeCount must be a positive integer; received ${String(nodeCount)}`,
    );
  }
  const allocator = createPortAllocator(scopeId);
  const assigned = [];
  const seen = new Set();
  for (let index = 0; index < nodeCount; index += 1) {
    const ports = allocator.getListenerPorts();
    const triplet = Object.freeze({
      restPort: ports.restApiPort,
      adminPort: ports.adminWebSocketPort,
      transportPort: ports.transportWebSocketPort,
    });
    seen.add(triplet.restPort);
    seen.add(triplet.adminPort);
    seen.add(triplet.transportPort);
    assigned.push(triplet);
  }
  if (seen.size !== nodeCount * PORTS_PER_NODE) {
    throw new Error('Allocated ephemeral node ports collided unexpectedly');
  }
  return Object.freeze(assigned);
}

function buildNodeUrls(host, ports) {
  return Object.freeze({
    restUrl: `${HTTP_PROTOCOL}${host}:${ports.restPort}`,
    adminUrl: `${WS_PROTOCOL}${host}:${ports.adminPort}${ADMIN_STREAM_PATH}`,
  });
}

function resolveNodeHostId(index, nodeHostIds, extraEnv) {
  if (Array.isArray(nodeHostIds) &&
      typeof nodeHostIds[index] === 'string' &&
      nodeHostIds[index].length > 0) {
    return nodeHostIds[index];
  }
  if (typeof extraEnv?.NODE_HOST_ID === 'string' &&
      extraEnv.NODE_HOST_ID.length > 0) {
    return extraEnv.NODE_HOST_ID;
  }
  return hostname();
}

function resolveLogLevel(extraEnv) {
  if (typeof extraEnv.LOG_LEVEL === 'string' && extraEnv.LOG_LEVEL.length > 0) {
    return extraEnv.LOG_LEVEL;
  }
  return DEFAULT_LOG_LEVEL;
}

function applyJoinerSeedWiring(args, env, index, host, seedRestPort) {
  if (index <= 0) {
    return;
  }
  delete env[SEED_ONLY_FORMATION_ENV];
  const seedAddress = `${host}:${seedRestPort}`;
  env.SEED_NODE_ADDRESS = seedAddress;
  args.push(CLI_SEED_FLAG, seedAddress);
}

function buildLocalNodeConfig({
  index,
  nodeId = randomUUID(),
  host = DEFAULT_LOCAL_HOST,
  ports = nodePorts(index),
  seedRestPort = BASE_REST_PORT,
  dataRoot,
  extraEnv = {},
  seedEnv = {},
  nodeHostIds = null,
  baseEnv = process.env,
}) {
  const dataDir = resolve(dataRoot, `${NODE_PREFIX}${index}`);
  const logPath = resolve(dataRoot, `${NODE_PREFIX}${index}${LOG_EXTENSION}`);
  const urls = buildNodeUrls(host, ports);
  const roleEnv = index === 0 ? seedEnv : {};
  const env = {
    ...baseEnv,
    ...extraEnv,
    ...roleEnv,
    NODE_ID: nodeId,
    NODE_ADDRESS: `${host}:${ports.restPort}`,
    // Every local node declares its host identity (owner decision D3).
    NODE_HOST_ID: resolveNodeHostId(index, nodeHostIds, extraEnv),
    REST_API_PORT: String(ports.restPort),
    ADMIN_WS_PORT: String(ports.adminPort),
    TRANSPORT_WS_PORT: String(ports.transportPort),
    TRANSPORT_WS_HOST: host,
    ADMIN_WS_HOST: host,
    DATA_DIR: dataDir,
    LOG_LEVEL: resolveLogLevel(extraEnv),
  };
  delete env.SEED_NODE_ADDRESS;

  const args = [NODE_ENTRYPOINT, CLI_DATA_DIR_FLAG, dataDir];
  applyJoinerSeedWiring(args, env, index, host, seedRestPort);

  return Object.freeze({
    index,
    nodeId,
    host,
    restPort: ports.restPort,
    adminPort: ports.adminPort,
    transportPort: ports.transportPort,
    restUrl: urls.restUrl,
    adminUrl: urls.adminUrl,
    dataDir,
    logPath,
    args: Object.freeze(args),
    env: Object.freeze(env),
  });
}

async function startLocalNode(index, dataRoot, nodeOptions = {}) {
  refuseUnderProbe('a cluster node');
  const config = buildLocalNodeConfig({
    index,
    nodeId: nodeOptions.nodeId,
    host: nodeOptions.host,
    ports: nodeOptions.ports,
    seedRestPort: nodeOptions.seedRestPort,
    dataRoot,
    extraEnv: nodeOptions.env,
    seedEnv: nodeOptions.seedEnv,
    nodeHostIds: nodeOptions.nodeHostIds,
  });
  await mkdir(config.dataDir, {recursive: true});
  const logStream = createWriteStream(config.logPath);

  const child = spawn(process.execPath, [...config.args], {
    cwd: REPO_ROOT,
    env: {...config.env},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);
  return {
    index: config.index,
    nodeId: config.nodeId,
    restPort: config.restPort,
    adminPort: config.adminPort,
    transportPort: config.transportPort,
    restUrl: config.restUrl,
    adminUrl: config.adminUrl,
    dataDir: config.dataDir,
    logPath: config.logPath,
    logStream,
    process: child,
  };
}

function extractQueryRows(result) {
  if (Array.isArray(result?.results)) {
    return result.results;
  }
  if (Array.isArray(result?.rows)) {
    return result.rows;
  }
  return [];
}

async function queryRows(target, sql, timeoutMs = ADMIN_QUERY_TIMEOUT_MS) {
  const client = new AdminWsClient({target, timeoutMs});
  try {
    const result = await client.query(sql);
    return extractQueryRows(result);
  } finally {
    await client.close();
  }
}

async function waitForAdmin(target, timeoutMs = ADMIN_WAIT_TIMEOUT_MS) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeoutMs) {
    try {
      await queryRows(target, SQL_HEALTH_CHECK);
      return;
    } catch (error) {
      lastError = error;
      await sleep(ADMIN_POLL_INTERVAL_MS);
    }
  }
  throw new Error(
    `Timed out waiting for admin endpoint at ${target}: ` +
    `${lastError?.message || 'no response'}`,
  );
}

function findExitedLocalNode(nodes) {
  for (const node of nodes) {
    const proc = node?.process;
    if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
      return node;
    }
  }
  return null;
}

async function waitForClusterSize(
  target,
  expectedCount,
  timeoutMs = CLUSTER_FORM_TIMEOUT_MS,
  nodes = null,
) {
  const start = Date.now();
  let lastSeen = 0;
  let lastError = null;
  while (Date.now() - start < timeoutMs) {
    if (Array.isArray(nodes)) {
      const exited = findExitedLocalNode(nodes);
      if (exited) {
        throw new Error(
          `${NODE_PREFIX}${exited.index} exited before cluster formation ` +
          `(exitCode=${exited.process.exitCode}, ` +
          `signal=${exited.process.signalCode})`,
        );
      }
    }
    let rows = [];
    try {
      rows = await queryRows(target, SQL_SELECT_NODES);
      lastError = null;
    } catch (error) {
      lastError = error;
      rows = [];
    }
    const active = rows.filter((row) => row.status === NODE_STATUS_ACTIVE);
    if (active.length !== lastSeen) {
      console.log(
        `Cluster membership: ${active.length}/${expectedCount} active nodes`,
      );
      lastSeen = active.length;
    }
    if (active.length >= expectedCount) {
      return Date.now() - start;
    }
    await sleep(CLUSTER_POLL_INTERVAL_MS);
  }
  const errorDetail = lastError ? `; last error: ${lastError.message}` : '';
  throw new Error(
    `Cluster did not reach ${expectedCount} active nodes within ` +
    `${timeoutMs}ms (saw ${lastSeen}${errorDetail})`,
  );
}

function isNodeProcessRunning(node) {
  return Boolean(
    node?.process &&
    node.process.exitCode === null &&
    node.process.signalCode === null,
  );
}

function waitForProcessEventOrDeadline(proc, remainingMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      proc.removeListener?.('exit', finish);
      proc.removeListener?.('close', finish);
      resolve();
    };
    timer = setTimeout(finish, remainingMs);
    timer.unref?.();
    proc.once('exit', finish);
    proc.once('close', finish);
    if (proc.exitCode !== null || proc.signalCode !== null) finish();
  });
}

async function waitForNodeExit(node, deadlineMs) {
  if (!isNodeProcessRunning(node)) return;
  const remainingMs = Math.max(0, deadlineMs - Date.now());
  if (remainingMs === 0) return;
  if (typeof node.process.once === 'function') {
    await waitForProcessEventOrDeadline(node.process, remainingMs);
    return;
  }
  while (isNodeProcessRunning(node) && Date.now() < deadlineMs) {
    await sleep(STOP_POLL_INTERVAL_MS);
  }
}

function closeNodeLogStream(node) {
  if (!node?.logStream) {
    return;
  }
  node.logStream.end();
}

async function stopLocalNodes(nodes, options = {}) {
  const graceMs =
    Number.isInteger(options.graceMs) && options.graceMs >= 0 ?
      options.graceMs :
      STOP_GRACE_MS;
  for (const node of nodes) {
    if (isNodeProcessRunning(node)) {
      node.process.kill(SIGNAL_TERM);
    }
  }
  const graceDeadline = Date.now() + graceMs;
  await Promise.all(nodes.map(async (node) => {
    await waitForNodeExit(node, graceDeadline);
    if (isNodeProcessRunning(node)) {
      node.process.kill(SIGNAL_KILL);
    }
  }));
  const reapDeadline = Date.now() + FORCE_KILL_REAP_MS;
  await Promise.all(nodes.map(async (node) => {
    await waitForNodeExit(node, reapDeadline);
    closeNodeLogStream(node);
  }));
  if (options.removeDataRoot === true && options.dataRoot) {
    await rm(options.dataRoot, {recursive: true, force: true});
  }
}

function resolveOptionalPositiveInt(value, defaultValue) {
  return Number.isInteger(value) && value > 0 ? value : defaultValue;
}

function resolveDataRoot(suppliedDataRoot) {
  if (typeof suppliedDataRoot === 'string' && suppliedDataRoot.length > 0) {
    return {dataRoot: suppliedDataRoot, ownsDataRoot: false};
  }
  return {
    dataRoot: mkdtempSync(join(tmpdir(), TEMP_DATA_ROOT_PREFIX)),
    ownsDataRoot: true,
  };
}

function normalizeObjectLocalClusterRequest(opts) {
  const nodeCount = resolveOptionalPositiveInt(
    opts.nodeCount,
    DEFAULT_NODE_COUNT,
  );
  const ephemeralPorts = opts.ephemeralPorts === true;
  const defaultHost = ephemeralPorts ? LOOPBACK_HOST : DEFAULT_LOCAL_HOST;
  const host = opts.host || defaultHost;
  const {dataRoot, ownsDataRoot} = resolveDataRoot(opts.dataRoot);
  const portAssignments = ephemeralPorts ?
    allocateEphemeralNodePorts(nodeCount, opts.allocatorScopeId) :
    Array.from({length: nodeCount}, (_unused, idx) => nodePorts(idx));
  return {
    nodeCount,
    dataRoot,
    ownsDataRoot,
    target: opts.target || buildNodeUrls(host, portAssignments[0]).adminUrl,
    host,
    portAssignments,
    env: opts.env || {},
    seedEnv: opts.seedEnv || {},
    nodeHostIds: opts.nodeHostIds || null,
    onStartupFailure: opts.onStartupFailure || null,
    adminTimeoutMs: resolveOptionalPositiveInt(
      opts.adminTimeoutMs,
      ADMIN_WAIT_TIMEOUT_MS,
    ),
    clusterFormTimeoutMs: resolveOptionalPositiveInt(
      opts.clusterFormTimeoutMs,
      CLUSTER_FORM_TIMEOUT_MS,
    ),
    stopGraceMs: resolveOptionalPositiveInt(opts.stopGraceMs, STOP_GRACE_MS),
    dependencies: opts.dependencies || {},
  };
}

function normalizePositionalLocalClusterRequest(
  nodeCountArg,
  dataRootArg,
  targetArg,
  dependenciesArg,
) {
  const nodeCount = resolveOptionalPositiveInt(
    nodeCountArg,
    DEFAULT_NODE_COUNT,
  );
  const {dataRoot, ownsDataRoot} = resolveDataRoot(dataRootArg);
  const portAssignments = Array.from(
    {length: nodeCount},
    (_unused, idx) => nodePorts(idx),
  );
  return {
    nodeCount,
    dataRoot,
    ownsDataRoot,
    target: targetArg || DEFAULT_TARGET,
    host: DEFAULT_LOCAL_HOST,
    portAssignments,
    env: {},
    seedEnv: {},
    nodeHostIds: null,
    onStartupFailure: null,
    adminTimeoutMs: ADMIN_WAIT_TIMEOUT_MS,
    clusterFormTimeoutMs: CLUSTER_FORM_TIMEOUT_MS,
    stopGraceMs: STOP_GRACE_MS,
    dependencies: dependenciesArg || {},
  };
}

function normalizeLocalClusterRequest(
  nodeCountOrOptions,
  dataRoot,
  target,
  dependencies,
) {
  if (nodeCountOrOptions !== null && typeof nodeCountOrOptions === 'object') {
    return normalizeObjectLocalClusterRequest(nodeCountOrOptions);
  }
  return normalizePositionalLocalClusterRequest(
    nodeCountOrOptions,
    dataRoot,
    target,
    dependencies,
  );
}

function toPublicNodeDescriptor(node) {
  return Object.freeze({
    index: node.index,
    nodeId: node.nodeId,
    restPort: node.restPort,
    adminPort: node.adminPort,
    transportPort: node.transportPort,
    restUrl: node.restUrl,
    adminUrl: node.adminUrl,
    dataDir: node.dataDir,
    logPath: node.logPath,
  });
}

function buildNodeLaunchOptions(request, index) {
  return {
    host: request.host,
    ports: request.portAssignments[index],
    seedRestPort: request.portAssignments[0].restPort,
    env: request.env,
    seedEnv: request.seedEnv,
    nodeHostIds: request.nodeHostIds,
  };
}

async function rollbackLocalCluster(stopNodes, nodes, request) {
  try {
    await stopNodes(nodes);
    if (request.onStartupFailure) {
      const logs = await readLocalNodeLogs(nodes, request.dataRoot);
      request.onStartupFailure(logs);
    }
    if (request.ownsDataRoot) {
      await rm(request.dataRoot, {recursive: true, force: true});
    }
  } catch {
    // Never decorate the primary failure here. It may be frozen, sealed, a
    // hostile proxy, or even a primitive; attempting to mutate it can replace
    // the acquisition cause with a TypeError. Cleanup remains best-effort and
    // the ownership boundary always rethrows the original value unchanged.
    process.stderr.write(LOCAL_CLUSTER_ROLLBACK_FAILURE_NOTICE);
  }
}

async function startLocalCluster(
  nodeCountOrOptions,
  dataRoot,
  target,
  dependencies = {},
) {
  const request = normalizeLocalClusterRequest(
    nodeCountOrOptions,
    dataRoot,
    target,
    dependencies,
  );
  const deps = request.dependencies;
  const startNode = deps.startNode || startLocalNode;
  const awaitAdmin = deps.waitForAdmin || waitForAdmin;
  const awaitClusterSize = deps.waitForClusterSize || waitForClusterSize;
  const stopNodes = deps.stopNodes || ((items) => stopLocalNodes(items, {
    graceMs: request.stopGraceMs,
    dataRoot: request.dataRoot,
    removeDataRoot: false,
  }));

  console.log(`Starting ${request.nodeCount}-node local Lagrange cluster...`);
  if (!request.ownsDataRoot) {
    await rm(request.dataRoot, {recursive: true, force: true});
    await mkdir(request.dataRoot, {recursive: true});
  }

  const nodes = [];
  try {
    nodes.push(await startNode(
      0,
      request.dataRoot,
      buildNodeLaunchOptions(request, 0),
    ));
    console.log('Waiting for seed admin endpoint...');
    const adminWaitStartedAt = Date.now();
    await awaitAdmin(request.target, request.adminTimeoutMs);
    const adminReadyMs = Date.now() - adminWaitStartedAt;

    for (let index = 1; index < request.nodeCount; index += 1) {
      nodes.push(await startNode(
        index,
        request.dataRoot,
        buildNodeLaunchOptions(request, index),
      ));
    }
    console.log('Waiting for cluster formation...');
    const clusterFormationMs = await awaitClusterSize(
      request.target,
      request.nodeCount,
      request.clusterFormTimeoutMs,
      nodes,
    );
    console.log(`Cluster formed in ${clusterFormationMs}ms.`);

    let stopped = false;
    const stop = async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      await stopNodes(nodes);
      if (request.ownsDataRoot) {
        await rm(request.dataRoot, {recursive: true, force: true});
      }
    };

    return {
      mode: HARNESS_MODE_LOCAL,
      target: request.target,
      dataRoot: request.dataRoot,
      ownsDataRoot: request.ownsDataRoot,
      nodes: Object.freeze(nodes.map(toPublicNodeDescriptor)),
      adminReadyMs,
      clusterFormationMs,
      getNodeLogs: () => readLocalNodeLogs(nodes, request.dataRoot),
      stop,
    };
  } catch (error) {
    await rollbackLocalCluster(stopNodes, nodes, request);
    throw error;
  }
}

/**
 * Read the per-node log files a local cluster writes (plain text). One
 * unreadable log must not fail the whole harvest - the entry degrades to
 * empty text with a readError the consumer can surface.
 * @param {Object[]} nodes
 * @param {string} dataRoot
 * @return {Promise<Array<{nodeId: string, text: string,
 *   readError?: string}>>}
 */
async function readLocalNodeLogs(nodes, dataRoot) {
  return Promise.all(nodes.map(async (node) => {
    const label = `${NODE_PREFIX}${node.index}`;
    const logPath =
      node.logPath || resolve(dataRoot, `${label}${LOG_EXTENSION}`);
    try {
      return {
        nodeId: label,
        text: await readFile(logPath, UTF8_ENCODING),
      };
    } catch (error) {
      return {
        nodeId: label,
        text: '',
        readError: error?.message || String(error),
      };
    }
  }));
}

async function startDockerCluster(nodeCount) {
  const {mergeWithDefaults} =
    await import('../../test/distributed/harness/config-parser.js');
  const {CLUSTER_FACTORY_LAYER} =
    await import('../../test/distributed/harness/cluster-factory-layer.js');
  const {createCluster} = CLUSTER_FACTORY_LAYER;
  const {buildImage} = await import('../../test/distributed/run.js');
  const {applySourceFingerprintConfig} = await import(
    '../../test/distributed/source-fingerprint-config.js'
  );

  console.log(`Starting ${nodeCount}-node Lagrange cluster in Docker...`);
  const config = await applySourceFingerprintConfig(
    mergeWithDefaults({size: nodeCount}),
  );
  console.log(`Ensuring image ${config.image} is current...`);
  await buildImage(config, false);

  const cluster = createCluster(config);
  if (typeof cluster.setScenarioName === 'function') {
    cluster.setScenarioName(DOCKER_SCENARIO_NAME);
  }
  const formationStart = Date.now();
  await cluster.start();
  const clusterFormationMs = Date.now() - formationStart;
  console.log(`Cluster formed in ${clusterFormationMs}ms.`);

  const seed = cluster.getNodes()[0];
  return {
    mode: HARNESS_MODE_DOCKER,
    target: `${WS_PROTOCOL}${seed.ip}:${DOCKER_ADMIN_PORT}${ADMIN_STREAM_PATH}`,
    clusterFormationMs,
    getNodeLogs: () => Promise.all(cluster.getNodes().map(async (node) => {
      try {
        return {nodeId: node.id, text: await node.getLogs()};
      } catch (error) {
        return {
          nodeId: node.id,
          text: '',
          readError: error?.message || String(error),
        };
      }
    })),
    stop: () => cluster.stop(),
  };
}

function hasLocalClusterOptions(options) {
  return Boolean(
    options.ephemeralPorts === true ||
    options.host ||
    options.env ||
    options.nodeHostIds,
  );
}

/**
 * Start (or attach to) a demo cluster using the demo's mode selection:
 * noStart attaches to a running cluster, local starts local node
 * processes, and the default is the Docker harness.
 * @param {Object} options
 * @param {boolean} [options.noStart]
 * @param {boolean} [options.local]
 * @param {boolean} [options.ephemeralPorts]
 * @param {string} [options.host]
 * @param {Object} [options.env]
 * @param {string[]} [options.nodeHostIds]
 * @param {number} [options.nodeCount]
 * @param {string} [options.dataDir]
 * @param {string} [options.target]
 * @return {Promise<Object>} handle {mode, target, clusterFormationMs,
 *   nodes?, dataRoot?, ownsDataRoot?, getNodeLogs?, stop?}
 */
async function startCluster(options = {}) {
  const nodeCount = options.nodeCount || DEFAULT_NODE_COUNT;
  if (options.noStart === true) {
    console.log('Using already-running cluster (--no-start).');
    const target = options.target || DEFAULT_TARGET;
    await waitForAdmin(target);
    return {mode: HARNESS_MODE_EXTERNAL, target, clusterFormationMs: null};
  }
  if (options.local === true) {
    if (hasLocalClusterOptions(options)) {
      return startLocalCluster({
        nodeCount,
        dataRoot: options.dataDir,
        target: options.target,
        ephemeralPorts: options.ephemeralPorts === true,
        host: options.host,
        env: options.env,
        nodeHostIds: options.nodeHostIds,
        adminTimeoutMs: options.adminTimeoutMs,
        clusterFormTimeoutMs: options.clusterFormTimeoutMs,
        stopGraceMs: options.stopGraceMs,
        allocatorScopeId: options.allocatorScopeId,
        dependencies: options.dependencies,
      });
    }
    return startLocalCluster(
      nodeCount,
      options.dataDir || CLUSTER_DATA_ROOT,
      options.target || DEFAULT_TARGET,
    );
  }
  return startDockerCluster(nodeCount);
}

export {
  allocateEphemeralNodePorts,
  buildLocalNodeConfig,
  queryRows,
  startCluster,
  startDockerCluster,
  startLocalCluster,
  stopLocalNodes,
  waitForAdmin,
  waitForClusterSize,
};
