import http from 'node:http';
import {createBenchmarkHarnessFault} from './benchmark-operation-outcome.js';
import {
  arrayFilter, arrayIncludes, arrayIsArray, arrayMap, arrayPush,
  jsonParse, jsonStringify, mapGet, mapSet, numberIsFinite, numberIsInteger, objectFreeze,
} from './real-product-captured-intrinsics.js';

const HTTP_CLIENT_LIFECYCLE_ERROR_CODE = objectFreeze({
  RETIRE_WITH_IN_FLIGHT_REQUESTS: 'BENCHMARK_HTTP_RETIRE_IN_FLIGHT',
});
const DEFAULT_HTTP_HOST = '127.0.0.1';
const DEFAULT_HTTP_PORT = 8080;
const DEFAULT_HTTP_USER = 'bench';
const DEFAULT_HTTP_PASSWORD = 'bench';
const DEFAULT_HTTP_MAX_SOCKETS = 16;
const DEFAULT_HTTP_TIMEOUT_MS = 15000;
const DEFAULT_HTTP_IDLE_SOCKET_TIMEOUT_MS = 30000;
const DEFAULT_HTTP_RETIRE_WAIT_TIMEOUT_MS = 1000;
const HTTP_STATUS_OK_MIN = 200;
const HTTP_STATUS_OK_MAX = 300;
const HTTP_STATUS_FALLBACK = 500;
const UTF8_ENCODING = 'utf8';
const BASE64_ENCODING = 'base64';

function createRetireInFlightFault(message, detail = {}) {
  return Object.assign(createBenchmarkHarnessFault(message), {
    code: HTTP_CLIENT_LIFECYCLE_ERROR_CODE.RETIRE_WITH_IN_FLIGHT_REQUESTS,
    ...detail,
  });
}

function listAgentPoolEntries(poolMap) {
  if (!poolMap || typeof poolMap !== 'object') return [];
  const entries = [];
  for (const list of Object.values(poolMap)) {
    if (!arrayIsArray(list)) continue;
    for (const item of list) arrayPush(entries, item);
  }
  return entries;
}

function activeAgentSockets(agent) {
  return arrayFilter(
    listAgentPoolEntries(agent.sockets),
    (socket) => Boolean(socket && !socket.destroyed),
  );
}

function resolvePositiveMs(value, fallback) {
  return numberIsFinite(value) && value > 0 ? value : fallback;
}

function resolveIdleSocketTimeoutMs(options) {
  if (options.idleSocketTimeoutMs === null || options.idleSocketTimeoutMs === 0) return null;
  return resolvePositiveMs(options.idleSocketTimeoutMs, DEFAULT_HTTP_IDLE_SOCKET_TIMEOUT_MS);
}

function awaitSocketCloseBounded(socket, waitTimeoutMs) {
  if (!socket || socket.closed === true) return Promise.resolve({closed: true});
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    function finish(closed) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.removeListener('close', onClose);
      resolve({closed});
    }
    function onClose() {
      finish(true);
    }
    socket.once('close', onClose);
    timer = setTimeout(() => finish(Boolean(socket.closed)), waitTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    if (!socket.destroyed) socket.destroy();
  });
}

function serializePayload(bodyObj) {
  if (bodyObj === null || bodyObj === undefined) return null;
  return typeof bodyObj === 'string' ? bodyObj : jsonStringify(bodyObj);
}

function buildRequestHeaders(basicAuth, payloadText, extraHeaders) {
  return {
    authorization: basicAuth,
    accept: 'application/json',
    ...(payloadText !== null ? {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payloadText, UTF8_ENCODING),
    } : {}),
    ...extraHeaders,
  };
}

function parseHttpResponseBody(method, pathText, res, chunks) {
  const bodyText = Buffer.concat(chunks).toString(UTF8_ENCODING);
  const statusCode = res.statusCode || HTTP_STATUS_FALLBACK;
  if (statusCode < HTTP_STATUS_OK_MIN || statusCode >= HTTP_STATUS_OK_MAX) {
    const msg = `HTTP ${method} ${pathText} failed (${statusCode}): ${bodyText}`;
    return {error: Object.assign(new Error(msg), {statusCode}), value: null};
  }
  try {
    const json = bodyText ? jsonParse(bodyText) : null;
    return {error: null, value: {statusCode, bodyText, headers: res.headers || {}, json}};
  } catch (parseErr) {
    return {error: parseErr, value: null};
  }
}

function destroyClientRequestSocket(req, isCompleted) {
  if (typeof isCompleted === 'function' && isCompleted()) return;
  const sock = req.socket;
  if (sock && !sock.destroyed && sock._httpMessage === req) sock.destroy();
  if (!req.destroyed) req.destroy();
}

function detachCloseListener(socket, onClose) {
  if (socket && typeof socket.removeListener === 'function') {
    socket.removeListener('close', onClose);
  }
}

function createIdleTimerController(agent, idleSocketTimeoutMs) {
  const idleTimers = new Map();
  let stopped = false;
  const clear = (socket) => {
    const entry = mapGet(idleTimers, socket);
    if (!entry) return;
    clearTimeout(entry.timer);
    detachCloseListener(socket, entry.onClose);
    idleTimers.delete(socket);
  };
  const clearAll = () => {
    stopped = true;
    for (const [socket, entry] of idleTimers.entries()) {
      clearTimeout(entry.timer);
      detachCloseListener(socket, entry.onClose);
    }
    idleTimers.clear();
  };
  const schedule = (socket) => {
    if (stopped || idleSocketTimeoutMs === null || !socket || socket.destroyed) return;
    if (arrayIncludes(activeAgentSockets(agent), socket)) return;
    if (!arrayIncludes(listAgentPoolEntries(agent.freeSockets), socket)) return;
    clear(socket);
    const onClose = () => clear(socket);
    const timer = setTimeout(() => {
      clear(socket);
      if (stopped || socket.destroyed) return;
      if (arrayIncludes(activeAgentSockets(agent), socket)) return;
      if (arrayIncludes(listAgentPoolEntries(agent.freeSockets), socket)) socket.destroy();
    }, idleSocketTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    if (typeof socket.once === 'function') socket.once('close', onClose);
    mapSet(idleTimers, socket, {timer, onClose});
  };
  if (idleSocketTimeoutMs !== null) {
    agent.on('free', (socket) => schedule(socket));
  }
  return {clear, clearAll};
}

function createHttpServiceClient(options = {}) {
  const host = options.host || DEFAULT_HTTP_HOST;
  const port = numberIsInteger(options.port) ? options.port : DEFAULT_HTTP_PORT;
  const user = options.user || DEFAULT_HTTP_USER;
  const password = options.password ?? DEFAULT_HTTP_PASSWORD;
  const timeoutMs = resolvePositiveMs(options.timeoutMs, DEFAULT_HTTP_TIMEOUT_MS);
  const maxSockets = numberIsInteger(options.maxSockets) && options.maxSockets >= 1 ?
    options.maxSockets : DEFAULT_HTTP_MAX_SOCKETS;
  const idleSocketTimeoutMs = resolveIdleSocketTimeoutMs(options);
  const defaultRetireWaitMs = resolvePositiveMs(
    options.retireWaitTimeoutMs, DEFAULT_HTTP_RETIRE_WAIT_TIMEOUT_MS,
  );
  const basicAuth = `Basic ${Buffer.from(`${user}:${password}`, UTF8_ENCODING).toString(BASE64_ENCODING)}`;
  const agent = new http.Agent({keepAlive: true, maxSockets});
  const inFlightRequests = new Set();
  const idleTimers = createIdleTimerController(agent, idleSocketTimeoutMs);
  let closed = false;

  const getInFlightSnapshot = () => {
    const activeRequests = inFlightRequests.size;
    const activeSockets = activeAgentSockets(agent).length;
    const queuedRequests = listAgentPoolEntries(agent.requests).length;
    return {
      activeRequests, activeSockets, queuedRequests,
      total: Math.max(activeRequests, activeSockets, queuedRequests),
    };
  };
  const getInFlightCount = () => getInFlightSnapshot().total;

  const requestJson = (method, pathText, bodyObj = null, extraHeaders = {}, requestHooks = null) =>
    new Promise((resolve, reject) => {
      const payloadText = serializePayload(bodyObj);
      const headers = buildRequestHeaders(basicAuth, payloadText, extraHeaders);
      let settled = false;
      let completedCleanly = false;
      let req = null;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        if (req) inFlightRequests.delete(req);
        if (err) reject(err);
        else resolve(value);
      };
      req = http.request({
        agent, host, port, method, path: pathText, headers, timeout: timeoutMs,
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => arrayPush(chunks, chunk));
        res.on('error', (err) => finish(err, null));
        res.on('end', () => {
          completedCleanly = true;
          if (typeof requestHooks?.onRequestComplete === 'function') {
            requestHooks.onRequestComplete();
          }
          const parsed = parseHttpResponseBody(method, pathText, res, chunks);
          finish(parsed.error, parsed.value);
        });
      });
      inFlightRequests.add(req);
      req.on('socket', (socket) => idleTimers.clear(socket));
      if (typeof requestHooks?.onRequestStart === 'function') {
        requestHooks.onRequestStart(() => destroyClientRequestSocket(req, () => completedCleanly));
      }
      req.on('timeout', () => req.destroy(Object.assign(
        new Error(`HTTP timeout to ${host}:${port}${pathText}`), {code: 'ETIMEDOUT'},
      )));
      req.on('error', (err) => finish(err, null));
      req.on('close', () => {
        if (!settled) finish(Object.assign(new Error('socket hang up'), {code: 'ECONNRESET'}), null);
      });
      if (payloadText !== null) req.write(payloadText);
      req.end();
    });

  const retireIdleSockets = async (retireOptions = {}) => {
    const inFlight = getInFlightSnapshot();
    if (inFlight.total > 0) {
      throw createRetireInFlightFault(
        `Cannot retire idle HTTP sockets for ${host}:${port} while ${inFlight.total} request(s) are unsettled`,
        {...inFlight, endpoint: `${host}:${port}`},
      );
    }
    if (closed) return objectFreeze({retiredSockets: 0, timedOutSockets: 0});
    const waitMs = resolvePositiveMs(retireOptions?.waitTimeoutMs, defaultRetireWaitMs);
    const idleSockets = listAgentPoolEntries(agent.freeSockets);
    for (const socket of idleSockets) idleTimers.clear(socket);
    const results = await Promise.all(
      arrayMap(idleSockets, (socket) => awaitSocketCloseBounded(socket, waitMs)),
    );
    const timedOutSockets = arrayFilter(results, (entry) => !entry.closed).length;
    return objectFreeze({retiredSockets: idleSockets.length, timedOutSockets});
  };

  const shutdown = () => {
    closed = true;
    idleTimers.clearAll();
    agent.destroy();
  };

  return {
    host, port, supportsRequestScopedDestroy: true,
    async connect() {}, requestJson, getInFlightCount, retireIdleSockets,
    getJson: (pathText, headers) => requestJson('GET', pathText, null, headers),
    postJson: (pathText, body, headers) => requestJson('POST', pathText, body, headers),
    end: async () => shutdown(), destroy: () => shutdown(),
  };
}

function assertNoHttpClientInFlight(httpClients) {
  for (let i = 0; i < httpClients.length; i += 1) {
    const client = httpClients[i];
    const active = typeof client?.getInFlightCount === 'function' ? client.getInFlightCount() : 0;
    if (active > 0) {
      throw createRetireInFlightFault(
        `Cannot retire idle HTTP sockets on httpClients[${i}] ` +
          `while ${active} request(s) are unsettled`,
        {activeRequests: active, clientIndex: i},
      );
    }
  }
}

async function retireHttpClientsIdleSockets(httpClients, options = {}) {
  if (!arrayIsArray(httpClients) || httpClients.length === 0) {
    return objectFreeze({retiredClients: 0, retiredSockets: 0, timedOutSockets: 0});
  }
  assertNoHttpClientInFlight(httpClients);
  let retiredClients = 0;
  let retiredSockets = 0;
  let timedOutSockets = 0;
  for (const client of httpClients) {
    if (typeof client?.retireIdleSockets !== 'function') continue;
    const receipt = await client.retireIdleSockets(options);
    retiredClients += 1;
    retiredSockets += Number(receipt?.retiredSockets ?? 0);
    timedOutSockets += Number(receipt?.timedOutSockets ?? 0);
  }
  return objectFreeze({retiredClients, retiredSockets, timedOutSockets});
}

export {
  HTTP_CLIENT_LIFECYCLE_ERROR_CODE,
  createHttpServiceClient,
  createRetireInFlightFault,
  retireHttpClientsIdleSockets,
};
