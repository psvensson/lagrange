// Copied into the fresh consumer directory by the npm packaging proof owner.
// Only the installed public facade and Node built-ins are available here.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createConnection, createServer} from 'node:net';
import {createEmbeddedLagrange} from 'lagrange-server';

const CONFIG_ARGUMENT = 2;
const PORT_COUNT = 3;
const LOOPBACK = '127.0.0.1';
const LOG_LEVEL = 'error';
const NODE_ID = '550e8400-e29b-41d4-a716-446655440037';
const HOST_ID = 'npm-runtime-smoke-host';
const PEER2_HOST_ID = 'npm-runtime-smoke-peer-2';
const PEER3_HOST_ID = 'npm-runtime-smoke-peer-3';
const ERROR_EVENT = 'error';
const CLEANUP_FAILURE = 'cleanup failure';
const CONNECT_EVENT = 'connect';
const READYZ_PATH = '/readyz';
const HEALTH_PATH = '/health';
const ADMIN_STREAM_PATH = '/api/admin/stream';
const CONNECTION_REFUSED_CODE = 'ECONNREFUSED';
const HTTP_STATUS_OK = 200;
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503;
const READINESS_POLL_MS = 250;
const HEALTH_IDENTITY_MISMATCH = 'foreground health did not identify the installed seed';
const SOCKET_NODE_MISMATCH = 'SQL socket must belong to the fresh foreground seed';
const SIGINT_NOT_DELIVERED = 'foreground CLI did not receive SIGINT';
const ADMIN_HANDSHAKE_TIMEOUT = 'admin stream handshake timed out';
const ADMIN_STREAM_ERROR = 'admin stream error';
const INSERT_COMMITTED_LABEL = 'INSERT committed';
const INSERT_ROLLED_BACK_LABEL = 'INSERT rolled-back';
const PROBE_STATE = Object.freeze({READY: 'ready', RETRY: 'retry'});
const SETTLED_STATUS = Object.freeze({FULFILLED: 'fulfilled', REJECTED: 'rejected'});
const LOG_SQL_SUBMITTING = 'Installed foreground SQL submitting';
const LOG_SQL_RESULT = 'Installed foreground SQL result';
const LOG_CLI_VERIFIED =
  'Installed foreground CLI verified tx commit/rollback, fresh client, restart readback, SIGINT';
const SQL_CREATE_TABLE = 'CREATE TABLE npm_smoke (id INTEGER PRIMARY KEY, value TEXT)';
const SQL_BEGIN = 'BEGIN';
const SQL_COMMIT = 'COMMIT';
const SQL_ROLLBACK = 'ROLLBACK';
const SQL_SELECT_ALL = 'SELECT id, value FROM npm_smoke ORDER BY id';
const SQL_INVALID_TABLE = 'SELECT id FROM nonexistent_npm_smoke_table';
const ADMIN_MESSAGE = Object.freeze({
  QUERY: 'query',
  ERROR: 'error',
  // The first frame the admin stream sends; it carries the serving node's id. The product
  // names this message type ADMIN_MESSAGE_TYPE.CACHE_DUMP (src/admin/admin-constants.js).
  INITIAL_STATE: 'cache_dump',
  QUERY_RESULT: 'query_result',
});
const DATA_DIR_PREFIX = 'single-node-data-';
const NODE_MODULES_DIR = 'node_modules';
const BIN_DIR = '.bin';
const LAGRANGE_BIN_NAME = 'lagrange';
const DATA_DIR_FLAG = '--data-dir';
const STDIO_INHERIT = 'inherit';
const CLOSE_EVENT = 'close';
const SIGNAL_INTERRUPT = 'SIGINT';
const SIGNAL_KILL = 'SIGKILL';
const DEFAULT_RECEIPT_PREFIX = 'LAGRANGE_NPM_JOURNEY_RECEIPT=';

function resolveSqlTimeoutMs(rawConfig) {
  const timeoutMs = rawConfig?.sqlTimeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`sqlTimeoutMs must be a positive safe integer, got: ${timeoutMs}`);
  }
  return timeoutMs;
}

const config = JSON.parse(process.argv[CONFIG_ARGUMENT]);
const SQL_TIMEOUT_MS = resolveSqlTimeoutMs(config);
let runtime;
let failure;

async function reservePort(localReservations) {
  const server = createServer();
  localReservations.push(server);
  await new Promise((resolve, reject) => {
    server.once(ERROR_EVENT, reject);
    server.listen(0, LOOPBACK, resolve);
  });
  return server.address().port;
}

async function releasePorts(localReservations) {
  const active = localReservations.splice(0, localReservations.length);
  await Promise.all(active.map((server) => new Promise((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close((error) => error ? reject(error) : resolve());
  })));
}

async function freshListenerPorts() {
  const localReservations = [];
  const ports = [];
  try {
    for (let index = 0; index < PORT_COUNT; index += 1) {
      ports.push(await reservePort(localReservations));
    }
    return ports;
  } finally {
    // Hold the whole distinct set until it is known, including on partial failure.
    await releasePorts(localReservations);
  }
}

async function fetchReadyState(baseUrl, signal) {
  try {
    return {state: PROBE_STATE.READY, response: await fetch(baseUrl + READYZ_PATH, {signal})};
  } catch (error) {
    if (error.cause?.code === CONNECTION_REFUSED_CODE) return {state: PROBE_STATE.RETRY};
    throw error;
  }
}

async function verifyHealthIdentity(baseUrl, nodeId, signal) {
  const health = await fetch(baseUrl + HEALTH_PATH, {signal});
  const identity = await health.json();
  const valid = health.ok && identity.nodeId === nodeId && identity.ready === true;
  if (!valid) throw new Error(HEALTH_IDENTITY_MISMATCH);
  return identity;
}

async function waitForCliReadiness(baseUrl, nodeId, signal) {
  for (;;) {
    const probed = await fetchReadyState(baseUrl, signal);
    if (probed.state === PROBE_STATE.READY) {
      const {response} = probed;
      const state = await response.json();
      if (response.status === HTTP_STATUS_OK && state.ready === true) {
        return verifyHealthIdentity(baseUrl, nodeId, signal);
      }
      if (response.status !== HTTP_STATUS_SERVICE_UNAVAILABLE || state.ready !== false) {
        throw new Error(`unexpected foreground readiness response: ${response.status}`);
      }
    }
    await delay(READINESS_POLL_MS, undefined, {signal});
  }
}

function handleAdminMessage(state, rawData) {
  const message = JSON.parse(String(rawData));
  if (!state.readySettled && message.type === ADMIN_MESSAGE.INITIAL_STATE) {
    clearTimeout(state.readyTimer);
    try {
      assert.equal(message.nodeId, state.expectedNodeId, SOCKET_NODE_MISMATCH);
      state.readySettled = true;
      state.resolveReady();
    } catch (error) {
      state.rejectReady(error);
    }
    return;
  }
  const isReply = message.type === ADMIN_MESSAGE.QUERY_RESULT ||
    message.type === ADMIN_MESSAGE.ERROR;
  if (!isReply || state.pending.size === 0) return;
  const hasQueryId = message.queryId !== undefined && message.queryId !== null;
  const key = hasQueryId ? message.queryId : state.pending.keys().next().value;
  if (!state.pending.has(key)) return;
  const entry = state.pending.get(key);
  state.pending.delete(key);
  entry.resolve(message);
}

function failPendingClient(state, error) {
  clearTimeout(state.readyTimer);
  if (!state.readySettled) {
    state.rejectReady(error);
    return;
  }
  for (const [key, entry] of state.pending) {
    state.pending.delete(key);
    entry.reject(error);
  }
}

function createAdminClient(adminPort, expectedNodeId) {
  const socket = new globalThis.WebSocket(`ws://${LOOPBACK}:${adminPort}${ADMIN_STREAM_PATH}`);
  const state = {
    expectedNodeId,
    readySettled: false,
    readyTimer: null,
    resolveReady: null,
    rejectReady: null,
    pending: new Map(),
  };
  const readyPromise = new Promise((resolve, reject) => {
    state.resolveReady = resolve;
    state.rejectReady = reject;
    state.readyTimer = setTimeout(() => {
      reject(new Error(ADMIN_HANDSHAKE_TIMEOUT));
    }, SQL_TIMEOUT_MS);
    socket.onerror = (event) => failPendingClient(
      state, event.error ?? new Error(event.message || ADMIN_STREAM_ERROR),
    );
    socket.onclose = (event) => failPendingClient(
      state, new Error(`SQL socket closed unexpectedly: ${event.code} ${event.reason}`),
    );
    socket.onmessage = ({data}) => handleAdminMessage(state, data);
  });

  return {
    async waitReady() {
      await readyPromise;
    },
    async query(sql, queryId = randomUUID()) {
      await readyPromise;
      console.log(LOG_SQL_SUBMITTING, sql);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          state.pending.delete(queryId);
          reject(new Error(`SQL query timed out: ${sql}`));
        }, SQL_TIMEOUT_MS);
        state.pending.set(queryId, {
          resolve: (message) => {
            clearTimeout(timer);
            console.log(LOG_SQL_RESULT, JSON.stringify(message));
            resolve(message);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        socket.send(JSON.stringify({
          type: ADMIN_MESSAGE.QUERY,
          queryId,
          sql,
          timeoutMs: SQL_TIMEOUT_MS,
        }));
      });
    },
    close() {
      socket.onclose = null;
      socket.onerror = null;
      socket.close();
    },
  };
}

function assertSqlOk(message, label) {
  if (!message || message.type === ADMIN_MESSAGE.ERROR || message.error || message.errorCode) {
    throw new Error(`foreground SQL failed (${label}): ${JSON.stringify(message)}`);
  }
}

async function runForegroundWritesAndTx(adminPort, nodeId) {
  const committedValue = `committed-${nodeId}`;
  const rolledBackValue = `rolled-back-${nodeId}`;
  const commitSession = randomUUID();
  const rollbackSession = randomUUID();
  const client = createAdminClient(adminPort, nodeId);
  try {
    await client.waitReady();
    assertSqlOk(await client.query(SQL_CREATE_TABLE), SQL_CREATE_TABLE);
    assertSqlOk(await client.query(SQL_BEGIN, commitSession), SQL_BEGIN);
    const inserted = await client.query(
      `INSERT INTO npm_smoke (id, value) VALUES (1, '${committedValue}')`,
      commitSession,
    );
    assertSqlOk(inserted, INSERT_COMMITTED_LABEL);
    assert.equal(inserted.affectedRows, 1);
    assertSqlOk(await client.query(SQL_COMMIT, commitSession), SQL_COMMIT);

    assertSqlOk(await client.query(SQL_BEGIN, rollbackSession), SQL_BEGIN);
    const rolledBackInserted = await client.query(
      `INSERT INTO npm_smoke (id, value) VALUES (2, '${rolledBackValue}')`,
      rollbackSession,
    );
    assertSqlOk(rolledBackInserted, INSERT_ROLLED_BACK_LABEL);
    assert.equal(rolledBackInserted.affectedRows, 1);
    assertSqlOk(await client.query(SQL_ROLLBACK, rollbackSession), SQL_ROLLBACK);
  } finally {
    client.close();
  }
  return [{id: 1, value: committedValue}];
}

async function verifyForegroundReadback(adminPort, nodeId, expectedRows, checkInvalidSql) {
  const freshClient = createAdminClient(adminPort, nodeId);
  try {
    await freshClient.waitReady();
    const selected = await freshClient.query(SQL_SELECT_ALL);
    assertSqlOk(selected, SQL_SELECT_ALL);
    assert.deepEqual(selected.results, expectedRows);
    if (checkInvalidSql) {
      const invalid = await freshClient.query(SQL_INVALID_TABLE);
      const rejected = invalid?.type === ADMIN_MESSAGE.ERROR ||
        Boolean(invalid?.error || invalid?.errorCode);
      assert.equal(rejected, true, `invalid SQL must fail loudly: ${JSON.stringify(invalid)}`);
    }
  } finally {
    freshClient.close();
  }
}

function buildForegroundEnv({
  ports, hostId, nodeId, passNodeIdEnv, seedNodeAddress,
}) {
  const [rest, admin, transport] = ports;
  const env = {
    ...process.env,
    NODE_HOST_ID: hostId,
    REST_API_PORT: String(rest),
    ADMIN_WS_PORT: String(admin),
    TRANSPORT_WS_PORT: String(transport),
    NODE_ADDRESS: `${LOOPBACK}:${rest}`,
    NODE_ADVERTISED_WS_ADDRESS: `${LOOPBACK}:${transport}`,
    TRANSPORT_WS_HOST: LOOPBACK,
  };
  if (passNodeIdEnv && nodeId) env.NODE_ID = nodeId;
  else delete env.NODE_ID;
  if (seedNodeAddress) env.SEED_NODE_ADDRESS = seedNodeAddress;
  else delete env.SEED_NODE_ADDRESS;
  delete env.NODE_PATH;
  return env;
}

async function probeTcpPortOnce(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({host: LOOPBACK, port});
    socket.once(CONNECT_EVENT, () => {
      socket.destroy();
      resolve(PROBE_STATE.READY);
    });
    socket.once(ERROR_EVENT, (error) => {
      socket.destroy();
      if (error?.code === CONNECTION_REFUSED_CODE) resolve(PROBE_STATE.RETRY);
      else reject(error);
    });
  });
}

async function waitForAdminPortReady(port, signal) {
  for (;;) {
    if (signal?.aborted) throw signal.reason ?? new Error(ADMIN_STREAM_ERROR);
    if (await probeTcpPortOnce(port) === PROBE_STATE.READY) return;
    await delay(READINESS_POLL_MS, undefined, {signal});
  }
}

async function startForegroundNode({
  dataDir, expectedNodeId, passNodeIdEnv, hostId, seedNodeAddress = null,
}) {
  const ports = await freshListenerPorts();
  const [rest, admin] = ports;
  const env = buildForegroundEnv({
    ports, hostId, nodeId: expectedNodeId, passNodeIdEnv, seedNodeAddress,
  });
  const child = spawn(join(process.cwd(), NODE_MODULES_DIR, BIN_DIR, LAGRANGE_BIN_NAME),
    [DATA_DIR_FLAG, dataDir], {env, stdio: STDIO_INHERIT});
  const stopProbe = new AbortController();
  const closed = once(child, CLOSE_EVENT);
  const earlyExit = closed.then(([code, signal]) => {
    throw new Error(`foreground CLI exited before completing public SQL: ${code} (${signal})`);
  });
  try {
    await Promise.race([earlyExit, (async () => {
      await waitForCliReadiness(`http://${LOOPBACK}:${rest}`, expectedNodeId, stopProbe.signal);
      await waitForAdminPortReady(admin, stopProbe.signal);
    })()]);
  } catch (error) {
    stopProbe.abort();
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill(SIGNAL_KILL);
      await closed;
    }
    throw error;
  }
  stopProbe.abort();
  return {
    restPort: rest,
    adminPort: admin,
    earlyExit,
    async stopCleanly() {
      if (!child.kill(SIGNAL_INTERRUPT)) throw new Error(SIGINT_NOT_DELIVERED);
      const [code, signal] = await closed;
      if (code !== 0 || signal !== null) {
        throw new Error(`foreground CLI did not shut down cleanly: ${code} (${signal})`);
      }
    },
    async forceKillIfRunning() {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        child.kill(SIGNAL_KILL);
        await closed;
      }
    },
  };
}

async function verifyForegroundCli() {
  const [seedDataDir, peer2DataDir, peer3DataDir] = await Promise.all([
    mkdtemp(join(process.cwd(), DATA_DIR_PREFIX)),
    mkdtemp(join(process.cwd(), DATA_DIR_PREFIX)),
    mkdtemp(join(process.cwd(), DATA_DIR_PREFIX)),
  ]);
  const seedNodeId = randomUUID();
  const peer2NodeId = randomUUID();
  const peer3NodeId = randomUUID();
  const active = {seed: null, peer2: null, peer3: null, restartedSeed: null};
  try {
    active.seed = await startForegroundNode({
      dataDir: seedDataDir, expectedNodeId: seedNodeId,
      passNodeIdEnv: true, hostId: HOST_ID,
    });
    const seedUrl = `http://${LOOPBACK}:${active.seed.restPort}`;
    const peerResults = await Promise.allSettled([
      startForegroundNode({
        dataDir: peer2DataDir, expectedNodeId: peer2NodeId,
        passNodeIdEnv: true, hostId: PEER2_HOST_ID, seedNodeAddress: seedUrl,
      }),
      startForegroundNode({
        dataDir: peer3DataDir, expectedNodeId: peer3NodeId,
        passNodeIdEnv: true, hostId: PEER3_HOST_ID, seedNodeAddress: seedUrl,
      }),
    ]);
    if (peerResults[0].status === SETTLED_STATUS.FULFILLED) active.peer2 = peerResults[0].value;
    if (peerResults[1].status === SETTLED_STATUS.FULFILLED) active.peer3 = peerResults[1].value;
    const failedPeer = peerResults.find((result) => result.status === SETTLED_STATUS.REJECTED);
    if (failedPeer) throw failedPeer.reason;
    const expectedRows = await Promise.race([
      active.seed.earlyExit,
      runForegroundWritesAndTx(active.seed.adminPort, seedNodeId),
    ]);
    await Promise.race([
      active.seed.earlyExit,
      verifyForegroundReadback(active.seed.adminPort, seedNodeId, expectedRows, true),
    ]);
    await active.seed.stopCleanly();
    active.seed = null;

    active.restartedSeed = await startForegroundNode({
      dataDir: seedDataDir, expectedNodeId: seedNodeId,
      passNodeIdEnv: false, hostId: HOST_ID,
    });
    await Promise.race([
      active.restartedSeed.earlyExit,
      verifyForegroundReadback(active.restartedSeed.adminPort, seedNodeId, expectedRows, false),
    ]);
    await active.restartedSeed.stopCleanly();
    active.restartedSeed = null;
  } finally {
    await Promise.all(
      Object.values(active).filter(Boolean).map((node) => node.forceKillIfRunning()),
    );
  }
  console.log(LOG_CLI_VERIFIED);
  const receiptPrefix = config.journeyReceiptPrefix || DEFAULT_RECEIPT_PREFIX;
  console.log(`${receiptPrefix}${JSON.stringify({
    embeddedStartStop: true,
    foregroundSqlCommitRollback: true,
    foregroundFreshClient: true,
    foregroundRestartReadback: true,
    nodeIdPersisted: true,
    invalidSqlRejected: true,
  })}`);
}

try {
  const ports = await freshListenerPorts();
  runtime = createEmbeddedLagrange({configuration: {
    logging: {level: LOG_LEVEL, prettyPrint: false},
    node: {id: NODE_ID, hostId: HOST_ID, restApiPort: ports[0], wsPort: ports[2]},
    admin: {websocketPort: ports[1]},
    storage: {dataDir: config.dataDir},
    worker: {maxThreads: 2, minThreads: 2},
  }});
  await runtime.start();
  console.log(config.startedMarker);
} catch (error) {
  failure = error;
} finally {
  try {
    await runtime?.stop();
    if (!failure) {
      await verifyForegroundCli();
      console.log(config.stoppedMarker);
    }
  } catch (error) {
    if (failure) console.error(CLEANUP_FAILURE, error);
    else failure = error;
  }
}
if (failure) {
  console.error(failure);
  process.exitCode = 1;
}
