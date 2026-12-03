#!/usr/bin/env node
/**
 * Canonical pre-tag & post-publish non-root Docker consumer qualification.
 * Usage: node scripts/release-docker-smoke.js --image <ref> --version <semver>
 *   [--revision <sha>] [--mode local|registry] [--platform linux/amd64] [--json] [--dry-run]
 */

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

import {refuseUnderProbe} from '../src/test-helpers/probe-guard.js';

const DOCKER_COMMAND = 'docker';
const EXPECTED_USER = '10001:10001';
const EXPECTED_DATA_DIR_ENV = 'DATA_DIR=/data';
const LIMITS = Object.freeze({
  OUTPUT_MAX_BYTES: 16 * 1024 * 1024, COMMAND_TIMEOUT_MS: 120000, READINESS_TIMEOUT_MS: 90000,
  REFUSAL_TIMEOUT_MS: 30000, READINESS_POLL_MS: 500, SQL_TIMEOUT_MS: 60000,
  STOP_GRACE_SECONDS: '15', LOG_TAIL_LINES: '60', ARGV_OFFSET: 2, JSON_INDENT: 2,
  SUFFIX_LENGTH: 12, HTTP_OK: 200, HTTP_UNAVAILABLE: 503,
});
const CFG = Object.freeze({
  ERROR_NAME: 'DockerSmokeError', TEXT_ENCODING: 'utf8',
  PROBE_ACTION: 'Docker consumer qualification', RECEIPT_SCHEMA: 'docker-consumer-qualification/1',
  LOOPBACK: '127.0.0.1', DATA_MOUNT: '/data', DEFAULT_PLATFORM: 'linux/amd64',
  PRODUCT: 'lagrange', ENTRYPOINT: 'src/index.js', VERSION_FLAG: '--version',
});
const CLUSTER = Object.freeze({
  HOST_1: 'docker-consumer-smoke-host-1', HOST_2: 'docker-consumer-smoke-host-2',
  HOST_3: 'docker-consumer-smoke-host-3', SEED_ALIAS: 'seed', PEER2_ALIAS: 'node2',
  PEER3_ALIAS: 'node3', SEED_ADDR: 'seed:8080', SEED_WS: 'seed:8082', PEER2_ADDR: 'node2:8080',
  PEER2_WS: 'node2:8082', PEER3_ADDR: 'node3:8080', PEER3_WS: 'node3:8082',
  SEED_URL: 'http://seed:8080',
});
const PORTS = Object.freeze({
  REST_CONTAINER: '8080/tcp', ADMIN_CONTAINER: '8081/tcp',
  REST_PUBLISH: '127.0.0.1::8080', ADMIN_PUBLISH: '127.0.0.1::8081',
});
const PATHS = Object.freeze({
  READYZ: '/readyz', HEALTH: '/health', ADMIN_STREAM: '/api/admin/stream',
});
const OCI_LABEL = Object.freeze({
  VERSION: 'org.opencontainers.image.version', REVISION: 'org.opencontainers.image.revision',
});
const DOCKER_ARG = Object.freeze({
  RUN: 'run', RM: '--rm', DETACH: '-d', NAME: '--name', NETWORK: '--network',
  NET_ALIAS: '--network-alias', VOLUME_FLAG: '-v', ENV: '-e', PUBLISH: '-p',
  INSPECT: 'inspect', IMAGE: 'image', FORMAT: '--format', LOGS: 'logs', TAIL: '--tail',
  STOP: 'stop', STOP_TIME: '-t', REMOVE: 'rm', FORCE: '-f', PORT: 'port',
  NETWORK_CMD: 'network', VOLUME_CMD: 'volume', CREATE: 'create',
  FMT_RUNNING_EXIT: '{{.State.Running}} {{.State.ExitCode}}', FMT_EXIT_CODE: '{{.State.ExitCode}}',
  ENV_TRANSPORT_ALL: 'TRANSPORT_WS_HOST=0.0.0.0', ENV_ADMIN_ALL: 'ADMIN_WS_HOST=0.0.0.0',
  ENV_ADMIN_INSECURE: 'ADMIN_ALLOW_INSECURE_EXTERNAL_BIND=true', MOUNT_TYPE_VOLUME: 'volume',
  MOUNT_TYPE_BIND: 'bind', BOOL_TRUE: 'true', EXIT_ZERO: '0',
});
const HASH_SPEC = Object.freeze({
  ALG: 'sha256', ENCODING: 'hex', NEWLINE: '\n', SPACE: ' ', SEMICOLON: '; ', UNKNOWN: 'unknown',
});
const MSG = Object.freeze({
  IMAGE_REQ: '--image is required', VERSION_REQ: '--version is required',
  MODE_BAD: '--mode must be local or registry',
  REV_BAD: '--revision must be a 40-character commit SHA',
  REG_PIN: 'registry mode requires digest-pinned image (repo@sha256:...)',
  ROOTFS_EMPTY: 'OCI image RootFS.Layers must be non-empty',
  TIMED_OUT_CODE: 'ETIMEDOUT', REFUSAL_HOST: 'NODE_HOST_ID',
  REFUSAL_ADMIN: 'allowInsecureExternalBind',
  NO_HOST_ID: 'container did not cleanly refuse missing NODE_HOST_ID',
  UNOPTED_ADMIN: 'container did not cleanly refuse unopted ADMIN_WS_HOST=0.0.0.0',
  DOCKER_INSPECT: 'docker inspect', IMAGE_INSPECT: 'docker image inspect',
  NO_BIND_MOUNTS: 'container must not use host bind mounts',
  HANDSHAKE_TIMEOUT: 'admin stream handshake timed out',
  READBACK_MISMATCH: 'SQL readback mismatch',
  RESTART_DATA_LOSS: 'persisted SQL state lost across restart',
});
const DRY_RUN_STEPS = Object.freeze([
  'inspect-oci-metadata-uid10001-datadir-labels', 'verify-version-cli',
  'verify-negative-controls-host-id-and-admin-bind', 'create-isolated-network-and-volumes',
  'run1-seed-and-peers-default-cmd-sql-commit-rollback-fresh-client',
  'stop-remove-seed-and-verify-clean-exit',
  'run2-restart-seed-same-volume-auto-rejoin-readback-and-node-id',
  'cleanup-and-verify-resource-absence',
]);
const PROBE_STATE = Object.freeze({READY: 'ready', RETRY: 'retry'});
const PATTERNS = Object.freeze({
  DIGEST_PIN: /@(sha256:[0-9a-f]{64})$/u, REVISION: /^[0-9a-f]{40}$/u,
  SHA256: /^sha256:[0-9a-f]{64}$/u, PORT_LINE: /:(\d+)\s*$/u,
});
const RETRYABLE_FETCH_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']);
const MODE = Object.freeze({LOCAL: 'local', REGISTRY: 'registry'});
const OUTCOME = Object.freeze({
  QUALIFIED: 'DOCKER_QUALIFIED', DRY_RUN_PLANNED: 'DRY_RUN_PLANNED',
  INVALID_ARGUMENTS: 'INVALID_ARGUMENTS', METADATA_FAILED: 'METADATA_FAILED',
  NEGATIVE_CONTROL_FAILED: 'NEGATIVE_CONTROL_FAILED', RUNTIME_FAILED: 'RUNTIME_FAILED',
  SQL_FAILED: 'SQL_FAILED', RESTART_FAILED: 'RESTART_FAILED', CLEANUP_FAILED: 'CLEANUP_FAILED',
});
const FLAG = Object.freeze({
  IMAGE: '--image', VERSION: '--version', REVISION: '--revision', MODE: '--mode',
  PLATFORM: '--platform', JSON: '--json', DRY_RUN: '--dry-run',
});
const ADMIN_MSG = Object.freeze({
  QUERY: 'query', ERROR: 'error', INITIAL_STATE: 'cache_dump', QUERY_RESULT: 'query_result',
});
const RESOURCE_TAG = Object.freeze({
  NET: 'net', VOLS: Object.freeze(['seed-vol', 'peer2-vol', 'peer3-vol']),
  CTRS: Object.freeze(['seed-r1', 'peer2', 'peer3', 'seed-r2', 'neg-host', 'neg-admin']),
});
const SQL_STATEMENTS = Object.freeze({
  CREATE_TABLE: 'CREATE TABLE docker_smoke (id INTEGER PRIMARY KEY, label TEXT)', BEGIN: 'BEGIN',
  COMMIT: 'COMMIT', ROLLBACK: 'ROLLBACK',
  SELECT_ALL: 'SELECT id, label FROM docker_smoke ORDER BY id',
  INVALID_TABLE: 'SELECT id FROM nonexistent_docker_smoke_table',
});

class DockerSmokeError extends Error {
  constructor(code, message, cause = undefined) {
    super(message, {cause});
    this.code = code;
    this.name = CFG.ERROR_NAME;
  }
}

function parseDockerSmokeArgs(argv) {
  const options = {
    image: '', version: '', revision: '', mode: MODE.LOCAL,
    platform: CFG.DEFAULT_PLATFORM, json: false, dryRun: false,
  };
  const valueFlags = new Map([
    [FLAG.IMAGE, 'image'], [FLAG.VERSION, 'version'], [FLAG.REVISION, 'revision'],
    [FLAG.MODE, 'mode'], [FLAG.PLATFORM, 'platform'],
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === FLAG.JSON) options.json = true;
    else if (token === FLAG.DRY_RUN) options.dryRun = true;
    else if (valueFlags.has(token) && index + 1 < argv.length) {
      options[valueFlags.get(token)] = argv[index + 1];
      index += 1;
    } else throw new DockerSmokeError(OUTCOME.INVALID_ARGUMENTS, `invalid argument: ${token}`);
  }
  validateParsedArgs(options);
  return options;
}

function validateParsedArgs(options) {
  const fail = (msg) => {
    throw new DockerSmokeError(OUTCOME.INVALID_ARGUMENTS, msg);
  };
  if (!options.image) fail(MSG.IMAGE_REQ);
  if (!options.version) fail(MSG.VERSION_REQ);
  if (options.mode !== MODE.LOCAL && options.mode !== MODE.REGISTRY) fail(MSG.MODE_BAD);
  if (options.revision && !PATTERNS.REVISION.test(options.revision)) fail(MSG.REV_BAD);
  if (options.mode === MODE.REGISTRY && !PATTERNS.DIGEST_PIN.test(options.image)) fail(MSG.REG_PIN);
}

function defaultRunDocker(args, options = {}) {
  const res = spawnSync(DOCKER_COMMAND, args, {
    encoding: CFG.TEXT_ENCODING, maxBuffer: LIMITS.OUTPUT_MAX_BYTES,
    timeout: options.timeoutMs || LIMITS.COMMAND_TIMEOUT_MS,
  });
  return {
    exitCode: res.status === null ? -1 : res.status, status: res.status,
    signal: res.signal || null, timedOut: res.error?.code === MSG.TIMED_OUT_CODE,
    stdout: res.stdout || '', stderr: res.stderr || '',
  };
}

function runDockerChecked(runDocker, args, errorCode) {
  const result = runDocker(args);
  if (result.exitCode === 0) return result.stdout;
  throw new DockerSmokeError(
    errorCode,
    `docker ${args.join(HASH_SPEC.SPACE)} failed (${result.exitCode})\n` +
    `${result.stdout}\n${result.stderr}`,
  );
}

function parseSingleInspectJson(rawOutput, label, errorCode) {
  let parsed;
  try {
    parsed = JSON.parse(rawOutput);
  } catch (error) {
    throw new DockerSmokeError(errorCode, `${label} invalid JSON: ${error.message}`, error);
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new DockerSmokeError(errorCode, `${label} must return exactly one object`);
  }
  return parsed[0];
}

function computeRootFsDigest(layers) {
  const body = layers.join(HASH_SPEC.NEWLINE);
  return `sha256:${createHash(HASH_SPEC.ALG).update(body).digest(HASH_SPEC.ENCODING)}`;
}

function assertMetadata(condition, message) {
  if (!condition) throw new DockerSmokeError(OUTCOME.METADATA_FAILED, message);
}

function resolveRegistryManifestDigest(imageRef, mode, repoDigests) {
  const pinMatch = PATTERNS.DIGEST_PIN.exec(imageRef);
  const pinnedDigest = pinMatch ? pinMatch[1] : null;
  const matched = pinnedDigest ? repoDigests.some((e) => e.endsWith(`@${pinnedDigest}`)) : false;
  if (mode === MODE.REGISTRY) {
    assertMetadata(matched, `RepoDigests do not confirm pinned digest ${pinnedDigest}`);
    return pinnedDigest;
  }
  return matched ? pinnedDigest : null;
}

function verifyOciPlatformAndUser(inspected, config, expectedPlatform) {
  const actualPlatform = `${inspected?.Os || ''}/${inspected?.Architecture || ''}`;
  assertMetadata(actualPlatform === expectedPlatform,
    `expected platform ${expectedPlatform}, got ${actualPlatform}`);
  assertMetadata(config.User === EXPECTED_USER,
    `expected non-root Config.User ${EXPECTED_USER}, got ${String(config.User || '')}`);
  const envEntries = Array.isArray(config.Env) ? config.Env : [];
  assertMetadata(envEntries.includes(EXPECTED_DATA_DIR_ENV),
    `expected Config.Env to contain ${EXPECTED_DATA_DIR_ENV}`);
  return actualPlatform;
}

function verifyOciLabels(labels, options) {
  const actualVersion = labels[OCI_LABEL.VERSION] || '';
  assertMetadata(actualVersion === options.version,
    `expected label ${OCI_LABEL.VERSION}=${options.version}, got ${actualVersion}`);
  if (options.revision) {
    const actualRevision = labels[OCI_LABEL.REVISION] || '';
    assertMetadata(actualRevision === options.revision,
      `expected label ${OCI_LABEL.REVISION}=${options.revision}, got ${actualRevision}`);
  }
}

function extractOciLayersAndDigests(inspected) {
  const imageId = String(inspected?.Id || '');
  assertMetadata(PATTERNS.SHA256.test(imageId), `missing or invalid OCI image Id: ${imageId}`);
  const layers = Array.isArray(inspected?.RootFS?.Layers) ? inspected.RootFS.Layers : [];
  assertMetadata(layers.length > 0, MSG.ROOTFS_EMPTY);
  return {
    imageId, layers,
    repoDigests: Array.isArray(inspected?.RepoDigests) ? inspected.RepoDigests : [],
  };
}

function verifyOciMetadata(inspected, options) {
  const config = inspected?.Config || {};
  const labels = config.Labels || {};
  const actualPlatform = verifyOciPlatformAndUser(inspected, config, options.platform);
  verifyOciLabels(labels, options);
  const {imageId, layers, repoDigests} = extractOciLayersAndDigests(inspected);
  const registryManifestDigest = resolveRegistryManifestDigest(
    options.image, options.mode, repoDigests,
  );
  const imageIdDistinctFromManifestDigest =
    !registryManifestDigest || registryManifestDigest !== imageId;
  return {
    imageId, rootFsDigest: computeRootFsDigest(layers), rootFsLayerCount: layers.length,
    platform: actualPlatform, user: config.User, dataDir: CFG.DATA_MOUNT,
    version: labels[OCI_LABEL.VERSION], revision: labels[OCI_LABEL.REVISION] || null,
    defaultCmd: Array.isArray(config.Cmd) ? config.Cmd : [],
    repoDigests, registryManifestDigest, imageIdDistinctFromManifestDigest,
  };
}

function verifyImageVersionCli(runDocker, imageRef, version) {
  const args = [DOCKER_ARG.RUN, DOCKER_ARG.RM, imageRef, CFG.ENTRYPOINT, CFG.VERSION_FLAG];
  const actual = runDockerChecked(runDocker, args, OUTCOME.METADATA_FAILED).trim();
  const expected = `${CFG.PRODUCT} v${version}`;
  if (actual !== expected) {
    throw new DockerSmokeError(OUTCOME.METADATA_FAILED, `expected "${expected}", got "${actual}"`);
  }
}

function isCleanNonZeroExit(result) {
  return Boolean(result) && result.timedOut !== true && !result.signal &&
    result.status !== null && result.exitCode > 0;
}

function assertStartupRefused(result, expectedText, failureMsg) {
  const output = `${result?.stdout || ''}${HASH_SPEC.NEWLINE}${result?.stderr || ''}`;
  if (!isCleanNonZeroExit(result) || !output.includes(expectedText)) {
    throw new DockerSmokeError(OUTCOME.NEGATIVE_CONTROL_FAILED,
      `${failureMsg} (exit=${result?.exitCode}): ${output}`);
  }
}

function verifyNegativeStartupControls(runDocker, imageRef, negHostName, negAdminName) {
  const runOpts = {timeoutMs: LIMITS.REFUSAL_TIMEOUT_MS};
  const hostResult = runDocker([DOCKER_ARG.RUN, DOCKER_ARG.NAME, negHostName, imageRef], runOpts);
  assertStartupRefused(hostResult, MSG.REFUSAL_HOST, MSG.NO_HOST_ID);
  const adminArgs = [
    DOCKER_ARG.RUN, DOCKER_ARG.NAME, negAdminName, DOCKER_ARG.ENV, `NODE_HOST_ID=${CLUSTER.HOST_1}`,
    DOCKER_ARG.ENV, DOCKER_ARG.ENV_ADMIN_ALL, imageRef,
  ];
  assertStartupRefused(runDocker(adminArgs, runOpts), MSG.REFUSAL_ADMIN, MSG.UNOPTED_ADMIN);
  return {missingHostIdRefused: true, unoptedExternalAdminBindRefused: true};
}

function buildContainerRunArgs({
  containerName, networkName, networkAlias = CLUSTER.SEED_ALIAS, volumeName, imageRef,
  hostId = CLUSTER.HOST_1, nodeAddress = CLUSTER.SEED_ADDR, wsAddress = CLUSTER.SEED_WS,
  seedNodeAddress = null,
}) {
  const args = [
    DOCKER_ARG.RUN, DOCKER_ARG.DETACH, DOCKER_ARG.NAME, containerName, DOCKER_ARG.NETWORK,
    networkName, DOCKER_ARG.NET_ALIAS, networkAlias, DOCKER_ARG.VOLUME_FLAG,
    `${volumeName}:${CFG.DATA_MOUNT}`, DOCKER_ARG.ENV, `NODE_HOST_ID=${hostId}`,
    DOCKER_ARG.ENV, DOCKER_ARG.ENV_TRANSPORT_ALL, DOCKER_ARG.ENV, DOCKER_ARG.ENV_ADMIN_ALL,
    DOCKER_ARG.ENV, DOCKER_ARG.ENV_ADMIN_INSECURE, DOCKER_ARG.ENV, `NODE_ADDRESS=${nodeAddress}`,
    DOCKER_ARG.ENV, `NODE_ADVERTISED_WS_ADDRESS=${wsAddress}`,
  ];
  if (seedNodeAddress) args.push(DOCKER_ARG.ENV, `SEED_NODE_ADDRESS=${seedNodeAddress}`);
  args.push(
    DOCKER_ARG.PUBLISH, PORTS.REST_PUBLISH, DOCKER_ARG.PUBLISH, PORTS.ADMIN_PUBLISH, imageRef,
  );
  return args;
}

function parseMappedHostPort(portOutput, containerPort) {
  const match = PATTERNS.PORT_LINE.exec((portOutput.trim().split(HASH_SPEC.NEWLINE)[0]) || '');
  if (!match) {
    throw new DockerSmokeError(OUTCOME.RUNTIME_FAILED, `unmapped port ${containerPort}`);
  }
  return Number(match[1]);
}

function isExpectedDataVolumeMount(mount, expectedVolumeName) {
  return mount.Type === DOCKER_ARG.MOUNT_TYPE_VOLUME &&
    mount.Name === expectedVolumeName && mount.Destination === CFG.DATA_MOUNT;
}

function verifyRunningContainerComposition(runDocker, containerName, expectedVolumeName) {
  const raw = runDockerChecked(runDocker, [DOCKER_ARG.INSPECT, containerName],
    OUTCOME.RUNTIME_FAILED);
  const inspected = parseSingleInspectJson(raw, MSG.DOCKER_INSPECT, OUTCOME.RUNTIME_FAILED);
  const runningUser = inspected?.Config?.User || '';
  if (runningUser !== EXPECTED_USER) {
    throw new DockerSmokeError(OUTCOME.RUNTIME_FAILED, `running user mismatch: ${runningUser}`);
  }
  const mounts = Array.isArray(inspected?.Mounts) ? inspected.Mounts : [];
  if (mounts.some((mount) => mount.Type === DOCKER_ARG.MOUNT_TYPE_BIND)) {
    throw new DockerSmokeError(OUTCOME.RUNTIME_FAILED, MSG.NO_BIND_MOUNTS);
  }
  if (!mounts.some((mount) => isExpectedDataVolumeMount(mount, expectedVolumeName))) {
    throw new DockerSmokeError(OUTCOME.RUNTIME_FAILED, `missing volume ${expectedVolumeName}`);
  }
}

function checkContainerStillRunning(runDocker, containerName) {
  const inspect = runDocker([
    DOCKER_ARG.INSPECT, DOCKER_ARG.FORMAT, DOCKER_ARG.FMT_RUNNING_EXIT, containerName,
  ]);
  if (inspect.exitCode !== 0) {
    throw new DockerSmokeError(OUTCOME.RUNTIME_FAILED, `failed to inspect ${containerName}`);
  }
  const [runningFlag, exitCode] = inspect.stdout.trim().split(HASH_SPEC.SPACE);
  if (runningFlag !== DOCKER_ARG.BOOL_TRUE) {
    const logArgs = [DOCKER_ARG.LOGS, DOCKER_ARG.TAIL, LIMITS.LOG_TAIL_LINES, containerName];
    const logs = runDocker(logArgs);
    throw new DockerSmokeError(
      OUTCOME.RUNTIME_FAILED,
      `container ${containerName} exited early (${exitCode})\n${logs.stdout}\n${logs.stderr}`,
    );
  }
}

async function fetchReadyResponse(baseUrl, fetchFn) {
  try {
    return {state: PROBE_STATE.READY, response: await fetchFn(`${baseUrl}${PATHS.READYZ}`)};
  } catch (error) {
    const code = error?.cause?.code || error?.code;
    if (RETRYABLE_FETCH_ERROR_CODES.has(code) || error instanceof TypeError) {
      return {state: PROBE_STATE.RETRY};
    }
    throw error;
  }
}

async function verifyReadyHealthIdentity(baseUrl, fetchFn) {
  const healthResponse = await fetchFn(`${baseUrl}${PATHS.HEALTH}`);
  const healthBody = await healthResponse.json();
  const isHealthy = healthResponse.ok && healthBody?.ready === true && Boolean(healthBody?.nodeId);
  if (!isHealthy) {
    throw new DockerSmokeError(
      OUTCOME.RUNTIME_FAILED, `health missing ready nodeId: ${JSON.stringify(healthBody)}`,
    );
  }
  return {state: PROBE_STATE.READY, nodeId: String(healthBody.nodeId)};
}

async function probeReadyAndHealth(baseUrl, fetchFn) {
  const fetched = await fetchReadyResponse(baseUrl, fetchFn);
  let verdict = {state: PROBE_STATE.RETRY};
  if (fetched.state === PROBE_STATE.READY) {
    const {response} = fetched;
    const readyBody = await response.json();
    if (response.status === LIMITS.HTTP_OK && readyBody?.ready === true) {
      verdict = await verifyReadyHealthIdentity(baseUrl, fetchFn);
    } else if (response.status !== LIMITS.HTTP_UNAVAILABLE || readyBody?.ready !== false) {
      throw new DockerSmokeError(
        OUTCOME.RUNTIME_FAILED,
        `unexpected /readyz response: HTTP ${response.status} ${JSON.stringify(readyBody)}`,
      );
    }
  }
  return verdict;
}

async function waitForContainerReadiness({
  runDocker, containerName, restPort, fetchFn, sleepFn, timeoutMs = LIMITS.READINESS_TIMEOUT_MS,
}) {
  const baseUrl = `http://${CFG.LOOPBACK}:${restPort}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    checkContainerStillRunning(runDocker, containerName);
    const probed = await probeReadyAndHealth(baseUrl, fetchFn);
    if (probed.state === PROBE_STATE.READY) return {nodeId: probed.nodeId};
    await sleepFn(LIMITS.READINESS_POLL_MS);
  }
  const logs = runDocker([DOCKER_ARG.LOGS, DOCKER_ARG.TAIL, LIMITS.LOG_TAIL_LINES, containerName]);
  throw new DockerSmokeError(
    OUTCOME.RUNTIME_FAILED,
    `container ${containerName} not ready in ${timeoutMs}ms\n${logs.stdout}\n${logs.stderr}`,
  );
}

function handleAdminSocketMessage(state, rawData) {
  const message = JSON.parse(String(rawData));
  if (!state.readySettled && message.type === ADMIN_MSG.INITIAL_STATE) {
    clearTimeout(state.readyTimer);
    if (message.nodeId !== state.expectedNodeId) {
      state.rejectReady(
        new DockerSmokeError(OUTCOME.SQL_FAILED, `admin stream nodeId mismatch: ${message.nodeId}`),
      );
      return;
    }
    state.readySettled = true;
    state.resolveReady();
    return;
  }
  const isResponse = message.type === ADMIN_MSG.QUERY_RESULT || message.type === ADMIN_MSG.ERROR;
  if (!isResponse || state.pending.size === 0) return;
  const hasQueryId = message.queryId !== undefined && message.queryId !== null;
  const key = hasQueryId ? message.queryId : state.pending.keys().next().value;
  if (!state.pending.has(key)) return;
  const entry = state.pending.get(key);
  state.pending.delete(key);
  entry.resolve(message);
}

function rejectActiveSocketOperation(state, err) {
  clearTimeout(state.readyTimer);
  if (!state.readySettled) return state.rejectReady(err);
  for (const [key, entry] of state.pending) {
    state.pending.delete(key);
    entry.reject(err);
  }
}

function runQueryOnSocket(socket, state, sql, queryId) {
  return new Promise((resolveQuery, rejectQuery) => {
    const timer = setTimeout(() => {
      state.pending.delete(queryId);
      rejectQuery(new DockerSmokeError(OUTCOME.SQL_FAILED, `SQL query timed out: ${sql}`));
    }, LIMITS.SQL_TIMEOUT_MS);
    const settle = (fn) => (val) => {
      clearTimeout(timer); fn(val);
    };
    state.pending.set(queryId, {resolve: settle(resolveQuery), reject: settle(rejectQuery)});
    const payload = {type: ADMIN_MSG.QUERY, queryId, sql, timeoutMs: LIMITS.SQL_TIMEOUT_MS};
    socket.send(JSON.stringify(payload));
  });
}

function createAdminWebSocketSession(adminPort, expectedNodeId) {
  const socket = new globalThis.WebSocket(`ws://${CFG.LOOPBACK}:${adminPort}${PATHS.ADMIN_STREAM}`);
  const state = {
    expectedNodeId, readySettled: false, readyTimer: null,
    resolveReady: null, rejectReady: null, pending: new Map(),
  };
  const readyPromise = new Promise((resolveReady, rejectReady) => {
    Object.assign(state, {resolveReady, rejectReady});
    state.readyTimer = setTimeout(() => rejectReady(
      new DockerSmokeError(OUTCOME.SQL_FAILED, MSG.HANDSHAKE_TIMEOUT),
    ), LIMITS.SQL_TIMEOUT_MS);
    socket.onerror = (e) => rejectActiveSocketOperation(
      state, new DockerSmokeError(OUTCOME.SQL_FAILED, `WS error: ${e.message || HASH_SPEC.UNKNOWN}`),
    );
    socket.onclose = (e) => rejectActiveSocketOperation(
      state, new DockerSmokeError(OUTCOME.SQL_FAILED, `WS closed: ${e.code} ${e.reason}`),
    );
    socket.onmessage = ({data}) => handleAdminSocketMessage(state, data);
  });
  return {
    waitReady: () => readyPromise,
    query: async (sql, id = randomUUID()) => {
      await readyPromise; return runQueryOnSocket(socket, state, sql, id);
    },
    close: () => {
      socket.onclose = socket.onerror = null; socket.close();
    },
  };
}

function assertQuerySucceeded(message, sql) {
  if (!message || message.type === ADMIN_MSG.ERROR || message.error || message.errorCode) {
    throw new DockerSmokeError(OUTCOME.SQL_FAILED, `SQL failed (${sql}): ${JSON.stringify(message)}`);
  }
}

function assertExpectedRows(actual, expected, errorCode, label) {
  try {
    assert.deepEqual(actual, expected);
  } catch (error) {
    const detail = `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
    throw new DockerSmokeError(errorCode, detail, error);
  }
}

async function execSql(client, sql, sessionId = randomUUID()) {
  const result = await client.query(sql, sessionId);
  assertQuerySucceeded(result, sql);
  return result;
}

async function runWriteAndTransactionJourney(adminPort, nodeId, runToken, sqlSessionFactory) {
  const writer = sqlSessionFactory(adminPort, nodeId);
  const committedLabel = `committed-${runToken}`;
  const [commitSession, rollbackSession] = [randomUUID(), randomUUID()];
  try {
    await writer.waitReady();
    await execSql(writer, SQL_STATEMENTS.CREATE_TABLE);
    await execSql(writer, SQL_STATEMENTS.BEGIN, commitSession);
    const inserted = await execSql(writer,
      `INSERT INTO docker_smoke (id, label) VALUES (1, '${committedLabel}')`, commitSession);
    assert.equal(inserted.affectedRows, 1);
    await execSql(writer, SQL_STATEMENTS.COMMIT, commitSession);
    await execSql(writer, SQL_STATEMENTS.BEGIN, rollbackSession);
    const rolledBack = await execSql(writer,
      `INSERT INTO docker_smoke (id, label) VALUES (2, 'rolled-back-${runToken}')`, rollbackSession);
    assert.equal(rolledBack.affectedRows, 1);
    await execSql(writer, SQL_STATEMENTS.ROLLBACK, rollbackSession);
  } finally {
    writer.close();
  }
  return [{id: 1, label: committedLabel}];
}

async function verifySqlReadback({
  adminPort, nodeId, expectedRows, sqlSessionFactory, errorCode, label, checkInvalidSql = false,
}) {
  const reader = sqlSessionFactory(adminPort, nodeId);
  try {
    await reader.waitReady();
    const readback = await execSql(reader, SQL_STATEMENTS.SELECT_ALL);
    assertExpectedRows(readback.results, expectedRows, errorCode, label);
    if (checkInvalidSql) {
      const invalid = await reader.query(SQL_STATEMENTS.INVALID_TABLE);
      if (invalid?.type !== ADMIN_MSG.ERROR && !invalid?.error && !invalid?.errorCode) {
        throw new DockerSmokeError(OUTCOME.NEGATIVE_CONTROL_FAILED,
          `invalid SQL succeeded: ${JSON.stringify(invalid)}`);
      }
    }
  } finally {
    reader.close();
  }
}

function stopAndRemoveContainer(runDocker, containerName) {
  const stopArgs = [
    DOCKER_ARG.STOP, DOCKER_ARG.STOP_TIME, LIMITS.STOP_GRACE_SECONDS, containerName,
  ];
  runDockerChecked(runDocker, stopArgs, OUTCOME.RESTART_FAILED);
  const exitArgs = [
    DOCKER_ARG.INSPECT, DOCKER_ARG.FORMAT, DOCKER_ARG.FMT_EXIT_CODE, containerName,
  ];
  const exitRaw = runDockerChecked(runDocker, exitArgs, OUTCOME.RESTART_FAILED).trim();
  if (exitRaw !== DOCKER_ARG.EXIT_ZERO) {
    throw new DockerSmokeError(OUTCOME.RESTART_FAILED, `${containerName} exit code ${exitRaw}`);
  }
  runDockerChecked(runDocker, [DOCKER_ARG.REMOVE, containerName], OUTCOME.RESTART_FAILED);
}

async function startAndAwaitContainer({
  runDocker, runArgs, containerName, volumeName, errorCode, fetchFn, sleepFn, readinessTimeoutMs,
}) {
  runDockerChecked(runDocker, runArgs, errorCode);
  verifyRunningContainerComposition(runDocker, containerName, volumeName);
  const portOf = (p) => parseMappedHostPort(
    runDockerChecked(runDocker, [DOCKER_ARG.PORT, containerName, p], errorCode), p,
  );
  const restPort = portOf(PORTS.REST_CONTAINER);
  const adminPort = portOf(PORTS.ADMIN_CONTAINER);
  const ready = await waitForContainerReadiness({
    runDocker, containerName, restPort, fetchFn, sleepFn, timeoutMs: readinessTimeoutMs,
  });
  return {restPort, adminPort, nodeId: ready.nodeId};
}

function removeAndConfirmAbsent(runDocker, rmArgs, inspectArgs, label, errors) {
  runDocker(rmArgs);
  if (runDocker(inspectArgs).exitCode === 0) errors.push(`${label} still exists`);
}

function cleanupAndVerifyResources(runDocker, resources) {
  const errors = [];
  for (const name of resources.containers) {
    removeAndConfirmAbsent(runDocker, [DOCKER_ARG.REMOVE, DOCKER_ARG.FORCE, name],
      [DOCKER_ARG.INSPECT, name], `container ${name}`, errors);
  }
  removeAndConfirmAbsent(runDocker,
    [DOCKER_ARG.NETWORK_CMD, DOCKER_ARG.REMOVE, resources.networkName],
    [DOCKER_ARG.NETWORK_CMD, DOCKER_ARG.INSPECT, resources.networkName],
    `network ${resources.networkName}`, errors);
  for (const vol of resources.volumes) {
    removeAndConfirmAbsent(runDocker, [DOCKER_ARG.VOLUME_CMD, DOCKER_ARG.REMOVE, vol],
      [DOCKER_ARG.VOLUME_CMD, DOCKER_ARG.INSPECT, vol], `volume ${vol}`, errors);
  }
  if (errors.length > 0) {
    throw new DockerSmokeError(OUTCOME.CLEANUP_FAILED, errors.join(HASH_SPEC.SEMICOLON));
  }
}

function buildDryRunPlan(options) {
  return {
    schema: CFG.RECEIPT_SCHEMA, outcome: OUTCOME.DRY_RUN_PLANNED, mode: options.mode,
    imageRef: options.image, version: options.version, revision: options.revision || null,
    platform: options.platform, plannedSteps: [...DRY_RUN_STEPS],
  };
}

function createIsolatedResources(runDocker, resources) {
  runDockerChecked(runDocker, [DOCKER_ARG.NETWORK_CMD, DOCKER_ARG.CREATE, resources.networkName],
    OUTCOME.RUNTIME_FAILED);
  for (const vol of resources.volumes) {
    runDockerChecked(runDocker, [DOCKER_ARG.VOLUME_CMD, DOCKER_ARG.CREATE, vol],
      OUTCOME.RUNTIME_FAILED);
  }
}

async function startClusterPeers({
  options, resources, runDocker, fetchFn, sleepFn, readinessTimeoutMs,
}) {
  const peerSpecs = [
    [resources.containers[1], resources.volumes[1], CLUSTER.PEER2_ALIAS,
      CLUSTER.HOST_2, CLUSTER.PEER2_ADDR, CLUSTER.PEER2_WS],
    [resources.containers[2], resources.volumes[2], CLUSTER.PEER3_ALIAS,
      CLUSTER.HOST_3, CLUSTER.PEER3_ADDR, CLUSTER.PEER3_WS],
  ];
  await Promise.all(peerSpecs.map(([name, vol, alias, hostId, addr, ws]) => startAndAwaitContainer({
    runDocker, containerName: name, volumeName: vol,
    runArgs: buildContainerRunArgs({
      containerName: name, networkName: resources.networkName, networkAlias: alias, volumeName: vol,
      imageRef: options.image, hostId, nodeAddress: addr, wsAddress: ws,
      seedNodeAddress: CLUSTER.SEED_URL,
    }),
    errorCode: OUTCOME.RUNTIME_FAILED, fetchFn, sleepFn, readinessTimeoutMs,
  })));
}

async function executeContainerJourney({
  options, resources, runToken, runDocker, fetchFn, sqlSessionFactory, sleepFn, readinessTimeoutMs,
}) {
  const [seedRun1Name, , , seedRun2Name, negHostName, negAdminName] = resources.containers;
  const startupNegativeControls = verifyNegativeStartupControls(
    runDocker, options.image, negHostName, negAdminName);
  createIsolatedResources(runDocker, resources);
  const [seedVolume] = resources.volumes;
  const seedBase = {
    networkName: resources.networkName, networkAlias: CLUSTER.SEED_ALIAS, volumeName: seedVolume,
    imageRef: options.image, hostId: CLUSTER.HOST_1, nodeAddress: CLUSTER.SEED_ADDR,
    wsAddress: CLUSTER.SEED_WS,
  };
  const seedRun1 = await startAndAwaitContainer({
    runDocker, containerName: seedRun1Name, volumeName: seedVolume,
    runArgs: buildContainerRunArgs({...seedBase, containerName: seedRun1Name}),
    errorCode: OUTCOME.RUNTIME_FAILED, fetchFn, sleepFn, readinessTimeoutMs,
  });
  await startClusterPeers({options, resources, runDocker, fetchFn, sleepFn, readinessTimeoutMs});
  const expectedRows = await runWriteAndTransactionJourney(
    seedRun1.adminPort, seedRun1.nodeId, runToken, sqlSessionFactory);
  await verifySqlReadback({
    adminPort: seedRun1.adminPort, nodeId: seedRun1.nodeId, expectedRows, sqlSessionFactory,
    errorCode: OUTCOME.SQL_FAILED, label: MSG.READBACK_MISMATCH, checkInvalidSql: true,
  });
  stopAndRemoveContainer(runDocker, seedRun1Name);
  const seedRun2 = await startAndAwaitContainer({
    runDocker, containerName: seedRun2Name, volumeName: seedVolume,
    runArgs: buildContainerRunArgs({...seedBase, containerName: seedRun2Name}),
    errorCode: OUTCOME.RESTART_FAILED, fetchFn, sleepFn, readinessTimeoutMs,
  });
  if (seedRun2.nodeId !== seedRun1.nodeId) {
    throw new DockerSmokeError(OUTCOME.RESTART_FAILED,
      `durable nodeId changed: ${seedRun1.nodeId} -> ${seedRun2.nodeId}`);
  }
  await verifySqlReadback({
    adminPort: seedRun2.adminPort, nodeId: seedRun2.nodeId, expectedRows, sqlSessionFactory,
    errorCode: OUTCOME.RESTART_FAILED, label: MSG.RESTART_DATA_LOSS,
  });
  stopAndRemoveContainer(runDocker, seedRun2Name);
  return {persistedNodeId: seedRun1.nodeId, startupNegativeControls};
}

function resolveQualificationDeps(deps) {
  return {
    runDocker: deps.runDocker || defaultRunDocker, fetchFn: deps.fetchFn || globalThis.fetch,
    sqlSessionFactory: deps.sqlSessionFactory || createAdminWebSocketSession,
    sleepFn: deps.sleepFn || delay,
    readinessTimeoutMs: deps.readinessTimeoutMs || LIMITS.READINESS_TIMEOUT_MS,
  };
}

async function runJourneyWithCleanup(context, resources) {
  let [primaryError, cleanupError, journeyResult] = [null, null, null];
  try {
    journeyResult = await executeContainerJourney(context);
  } catch (error) {
    primaryError = error;
  } finally {
    try {
      cleanupAndVerifyResources(context.runDocker, resources);
    } catch (error) {
      cleanupError = error;
    }
  }
  if (primaryError && cleanupError) {
    throw new AggregateError([primaryError, cleanupError], primaryError.message);
  }
  if (primaryError) throw primaryError;
  if (cleanupError) throw cleanupError;
  return journeyResult;
}

function buildQualificationReceipt({
  options, artifactIdentity, persistedNodeId, startupNegativeControls,
}) {
  return {
    schema: CFG.RECEIPT_SCHEMA, outcome: OUTCOME.QUALIFIED, mode: options.mode,
    imageRef: options.image, version: options.version, revision: artifactIdentity.revision,
    platform: artifactIdentity.platform, user: artifactIdentity.user,
    dataDir: artifactIdentity.dataDir, nodeId: persistedNodeId, artifactIdentity,
    journeySteps: {
      ociMetadataVerified: true, versionCliVerified: true, negativeControlsVerified: true,
      run1Ready: true, sqlCommitAndRollbackVerified: true, freshClientVerified: true,
      run1CleanStop: true, run2RestartReadbackVerified: true,
      nodeIdPersisted: true, resourcesCleaned: true,
    },
    negativeControls: {...startupNegativeControls, invalidSqlRejected: true},
  };
}

function buildSmokeResources(runToken) {
  const tag = (kind) => `lagrange-docker-smoke-${kind}-${runToken}`;
  return {
    networkName: tag(RESOURCE_TAG.NET),
    volumes: RESOURCE_TAG.VOLS.map(tag),
    containers: RESOURCE_TAG.CTRS.map(tag),
  };
}

async function qualifyDockerImage(options, deps = {}) {
  if (options.dryRun) return buildDryRunPlan(options);
  if (!deps.runDocker) refuseUnderProbe(CFG.PROBE_ACTION);
  const resolvedDeps = resolveQualificationDeps(deps);
  const inspectRaw = runDockerChecked(resolvedDeps.runDocker,
    [DOCKER_ARG.IMAGE, DOCKER_ARG.INSPECT, options.image], OUTCOME.METADATA_FAILED);
  const inspected = parseSingleInspectJson(inspectRaw, MSG.IMAGE_INSPECT, OUTCOME.METADATA_FAILED);
  const artifactIdentity = verifyOciMetadata(inspected, options);
  verifyImageVersionCli(resolvedDeps.runDocker, options.image, options.version);
  const runToken = randomUUID().replace(/-/gu, '').slice(0, LIMITS.SUFFIX_LENGTH);
  const resources = buildSmokeResources(runToken);
  const {persistedNodeId, startupNegativeControls} = await runJourneyWithCleanup(
    {options, resources, runToken, ...resolvedDeps}, resources);
  return buildQualificationReceipt({
    options, artifactIdentity, persistedNodeId, startupNegativeControls,
  });
}

const isMainModule = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMainModule) {
  Promise.resolve()
    .then(() => qualifyDockerImage(parseDockerSmokeArgs(process.argv.slice(LIMITS.ARGV_OFFSET))))
    .then((receipt) => console.log(JSON.stringify(receipt, null, LIMITS.JSON_INDENT)))
    .catch((error) => {
      console.error(JSON.stringify({
        outcome: error.code || OUTCOME.RUNTIME_FAILED, message: error.message,
      }, null, LIMITS.JSON_INDENT));
      process.exitCode = 1;
    });
}

export {
  DockerSmokeError, EXPECTED_DATA_DIR_ENV, EXPECTED_USER, MODE, OUTCOME,
  buildContainerRunArgs, parseDockerSmokeArgs, qualifyDockerImage, verifyOciMetadata,
};
