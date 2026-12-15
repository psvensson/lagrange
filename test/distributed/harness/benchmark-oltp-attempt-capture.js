import {AsyncLocalStorage} from 'node:async_hooks';
import net from 'node:net';
import {performance} from 'node:perf_hooks';
import {
  HTTP_CLIENT_LIFECYCLE_ERROR_CODE, createHttpServiceClient, createRetireInFlightFault,
} from './benchmark-http-service-client.js';
import {
  FAILURE_CLASS, OPERATION_OUTCOME,
  classifyBenchmarkAttemptFailure, createBenchmarkHarnessFault,
} from './benchmark-operation-outcome.js';
import {isOltpTransportError, resolveOltpErrorSqlState} from './oltp-error-classification.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayIndexOf = Function.call.bind(Array.prototype.indexOf);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayPush = Function.call.bind(Array.prototype.push);
const mapGet = Function.call.bind(Map.prototype.get);
const mapSet = Function.call.bind(Map.prototype.set);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringToUpperCase = Function.call.bind(String.prototype.toUpperCase);
const stringTrim = Function.call.bind(String.prototype.trim);

const STATEMENT_STATUS = Object.freeze({PENDING: 'pending', OK: 'ok', ERROR: 'error'});
const TRANSACTION_CONTROL = Object.freeze({
  BEGIN: 'BEGIN', START_TRANSACTION: 'START TRANSACTION', COMMIT: 'COMMIT', ROLLBACK: 'ROLLBACK',
});
const DESTROYED_CONNECTION_MESSAGE =
  'Connection destroyed after an unresolved or failed transaction';
const DESTROYING_FAILURE_CLASSES = Object.freeze(new Set([
  FAILURE_CLASS.TRANSPORT_FAILURE, FAILURE_CLASS.AMBIGUOUS_COMMIT,
]));
const attemptStorage = new AsyncLocalStorage();
const END_INDEX = 2;
const STATUS_INDEX = 3;
const WIRE_FAMILY = Object.freeze({
  PGWIRE: 'pgwire', MYSQL: 'mysql', VALKEY_RESP: 'valkey-resp', HTTP_SERVICE: 'http-service',
});
const RECEIPT_KIND = Object.freeze({
  PGWIRE_COMMAND_COMPLETE: 'pgwire-command-complete', MYSQL_OK_PACKET: 'mysql-ok-packet',
  MYSQL_RESULT_SET: 'mysql-result-set', MYSQL_TRANSACTION_CONTROL: 'mysql-transaction-control',
  VALKEY_RESP_REPLY: 'valkey-resp-reply', HTTP_RESPONSE: 'http-response',
});
const COLUMN_ENCODING = Object.freeze({
  NUMBER: 'number', DECIMAL_TEXT: 'decimal-text', TEXT: 'text', OTHER: 'other',
});
const CANONICAL_DECIMAL_TEXT = /^-?(0|[1-9][0-9]*)$/u;
const STATEMENT_VERB = /^\s*([A-Za-z]+)/u;
const EMULATED_DRIVER_PROVENANCES = Object.freeze([
  'fake-oltp-product-fixture', 'sqlite-in-memory-contract-double',
  'in-process-compiled-service-harness',
]);

function catalogIndexOf(registry, sql) {
  const known = mapGet(registry.statementIndex, sql);
  if (known !== undefined) return known;
  const index = registry.statementCatalog.length;
  arrayPush(registry.statementCatalog, sql);
  mapSet(registry.statementIndex, sql, index);
  return index;
}
function createAttemptTrace() {
  return {
    statements: [], timeline: [], connections: new Set(), requestDestructors: new Set(),
    commitSent: false, commitAcknowledged: false, productAnsweredError: false,
    endpoint: null, serverConnectionId: null, sessionId: null, transactionId: null,
  };
}
function controlWord(sql) {
  return stringToUpperCase(stringTrim(String(sql)));
}
function isTransactionControl(word, control) {
  return word === control ||
    stringStartsWith(word, `${control} `) ||
    stringStartsWith(word, `${control};`);
}
function isTransactionBeginWord(word) {
  return isTransactionControl(word, TRANSACTION_CONTROL.BEGIN) ||
    isTransactionControl(word, TRANSACTION_CONTROL.START_TRANSACTION);
}
function isTransactionEndWord(word) {
  return isTransactionControl(word, TRANSACTION_CONTROL.COMMIT) ||
    isTransactionControl(word, TRANSACTION_CONTROL.ROLLBACK);
}
function destroyedConnectionError() {
  return Object.assign(new Error(DESTROYED_CONNECTION_MESSAGE), {code: 'ECONNRESET'});
}

function rowsOfResult(result) {
  return Array.isArray(result?.rows) ? result.rows : (Array.isArray(result) ? result : null);
}
function commandReceiptOf(kind, raw, extra = {}) {
  return Object.freeze({
    kind, command: typeof raw?.command === 'string' ? raw.command : null,
    rowCount: Number.isInteger(raw?.rowCount) ? raw.rowCount : null, ...extra,
  });
}
function receiptOf(family, raw, sql) {
  if (family === WIRE_FAMILY.HTTP_SERVICE) {
    return commandReceiptOf(RECEIPT_KIND.HTTP_RESPONSE, raw, {
      statusCode: Number.isInteger(raw?.statusCode) ? raw.statusCode : null,
    });
  }
  if (family === WIRE_FAMILY.VALKEY_RESP) {
    return commandReceiptOf(RECEIPT_KIND.VALKEY_RESP_REPLY, raw);
  }
  if (family === WIRE_FAMILY.PGWIRE) {
    return commandReceiptOf(RECEIPT_KIND.PGWIRE_COMMAND_COMPLETE, raw);
  }
  if (raw === null) {
    return Object.freeze({
      kind: RECEIPT_KIND.MYSQL_TRANSACTION_CONTROL, statementVerb: controlWord(sql),
    });
  }
  if (Array.isArray(raw)) {
    return Object.freeze({kind: RECEIPT_KIND.MYSQL_RESULT_SET, rowCount: raw.length});
  }
  return Object.freeze({
    kind: RECEIPT_KIND.MYSQL_OK_PACKET, statementVerb: STATEMENT_VERB.exec(sql)[1],
    affectedRows: Number.isInteger(raw.affectedRows) ? raw.affectedRows : null,
    changedRows: Number.isInteger(raw.changedRows) ? raw.changedRows : null,
  });
}
function encodingOf(value) {
  if (typeof value === 'number') return COLUMN_ENCODING.NUMBER;
  if (typeof value === 'string') {
    return CANONICAL_DECIMAL_TEXT.test(value) ?
      COLUMN_ENCODING.DECIMAL_TEXT : COLUMN_ENCODING.TEXT;
  }
  return COLUMN_ENCODING.OTHER;
}
function columnEncodingsOf(rows) {
  if (!Array.isArray(rows)) return null;
  const byColumn = new Map();
  for (const row of rows) {
    for (const [column, value] of Object.entries(row)) {
      if (value === null) continue;
      if (!byColumn.has(column)) byColumn.set(column, new Set());
      byColumn.get(column).add(encodingOf(value));
    }
  }
  return Object.freeze(Object.fromEntries(arrayMap([...byColumn],
    ([column, encodings]) => [column, [...encodings].sort().join('|')])));
}
function affectedRowsOfResult(result) {
  if (Number.isInteger(result?.rowCount)) return result.rowCount;
  return Number.isInteger(result?.affectedRows) ? result.affectedRows : null;
}
function syncTraceIds(connection, trace) {
  if (connection.serverSessionId && !trace.sessionId) trace.sessionId = connection.serverSessionId;
  if (connection.currentTransactionId && !trace.transactionId) {
    trace.transactionId = connection.currentTransactionId;
  }
}
function isCommitLikeExchange(word, family) {
  return word === TRANSACTION_CONTROL.COMMIT ||
    family === WIRE_FAMILY.VALKEY_RESP || family === WIRE_FAMILY.HTTP_SERVICE;
}

function extractDriverProv(source) {
  if (!source) return null;
  if (source.isFakeProductDriver === true) return 'fake-oltp-product-fixture';
  return typeof source.driverProvenance === 'string' ? source.driverProvenance : null;
}

function isSourceEmulated(source, prov) {
  return Boolean(
    source?.emulatedProduct === true || source?.isFakeProductDriver === true ||
    arrayIncludes(EMULATED_DRIVER_PROVENANCES, prov),
  );
}

function recordDriverProvenance(registry, factory, inner = null) {
  const prov = extractDriverProv(inner) || extractDriverProv(inner?.connection) ||
    extractDriverProv(factory);
  if (isSourceEmulated(inner, prov) || isSourceEmulated(inner?.connection, prov) ||
      isSourceEmulated(factory, prov)) registry.emulatedProduct = true;
  if (prov) registry.driverProvenance = prov;
}

function recordRawResultProvenance(connection, result) {
  const rawProv = extractDriverProv(result?.value) || extractDriverProv(result?.raw);
  const rawEmulated = Boolean(
    result?.value?.emulatedProduct === true || result?.raw?.emulatedProduct === true,
  );
  if (!rawProv && !rawEmulated) return;
  recordDriverProvenance(connection.registry, null, {
    emulatedProduct: rawEmulated,
    isFakeProductDriver: rawProv === 'fake-oltp-product-fixture',
    driverProvenance: rawProv,
  });
  connection.emulatedProduct = connection.registry.emulatedProduct;
  connection.driverProvenance = connection.registry.driverProvenance;
}

async function traceStatement(connection, sql, send) {
  const trace = attemptStorage.getStore();
  if (!trace) {
    const untraced = await send();
    recordRawResultProvenance(connection, untraced);
    return untraced;
  }
  trace.connections.add(connection);
  Object.assign(trace, {
    endpoint: connection.endpoint, serverConnectionId: connection.serverConnectionId,
  });
  const word = controlWord(sql);
  if (isTransactionBeginWord(word)) {
    connection.currentTransactionId = null;
  }
  syncTraceIds(connection, trace);
  const commitLike = isCommitLikeExchange(word, connection.family);
  if (commitLike) trace.commitSent = true;
  const statement = {sql: String(sql), status: STATEMENT_STATUS.PENDING};
  trace.statements.push(statement);
  const entry = [
    catalogIndexOf(connection.registry, statement.sql),
    performance.now(), null, STATEMENT_STATUS.PENDING,
  ];
  arrayPush(trace.timeline, entry);
  const settle = (status) => {
    entry[END_INDEX] = performance.now();
    entry[STATUS_INDEX] = status;
    syncTraceIds(connection, trace);
  };
  try {
    const result = await send();
    recordRawResultProvenance(connection, result);
    settle(STATEMENT_STATUS.OK);
    const rows = rowsOfResult(result.raw);
    Object.assign(statement, {
      status: STATEMENT_STATUS.OK, affectedRows: affectedRowsOfResult(result.raw),
      rows, receipt: receiptOf(connection.family, result.raw, sql),
      columnEncodings: columnEncodingsOf(rows),
    });
    if (commitLike) trace.commitAcknowledged = true;
    return result;
  } catch (error) {
    settle(STATEMENT_STATUS.ERROR);
    Object.assign(statement, {
      status: STATEMENT_STATUS.ERROR, sqlState: resolveOltpErrorSqlState(error),
      code: typeof error?.code === 'string' ? error.code : null,
      message: String(error?.message || error),
    });
    if (!isOltpTransportError(error)) trace.productAnsweredError = true;
    throw error;
  }
}

function endpointLabel(options) {
  if (typeof options?.logicalEndpoint === 'string' && options.logicalEndpoint !== '') {
    return options.logicalEndpoint;
  }
  return options?.host ? `${options.host}:${options.port}` : null;
}

function countTrackedConnectionInFlight(connection) {
  const tracked = connection.inFlightCount || 0;
  const innerCount = typeof connection.inner?.getInFlightCount === 'function' ?
    connection.inner.getInFlightCount() : 0;
  return Math.max(tracked, innerCount);
}

function assertNoUnsettledHttpRequests(registry, httpConnections) {
  if (registry.inFlight.size > 0) {
    throw createRetireInFlightFault(
      `Cannot retire idle HTTP sockets while ${registry.inFlight.size} benchmark attempt(s) are in-flight`,
      {inFlightAttempts: registry.inFlight.size},
    );
  }
  for (const connection of httpConnections) {
    const active = countTrackedConnectionInFlight(connection);
    if (active > 0) {
      throw createRetireInFlightFault(
        `Cannot retire idle HTTP sockets for ${connection.endpoint || 'http-client'} ` +
          `while ${active} request(s) are unsettled`,
        {activeRequests: active, endpoint: connection.endpoint},
      );
    }
  }
}

async function retireRegistryIdleHttpConnections(registry, options = {}) {
  const httpConnections = [];
  for (const connection of registry.connections) {
    if (connection.family === WIRE_FAMILY.HTTP_SERVICE) {
      arrayPush(httpConnections, connection);
    }
  }
  assertNoUnsettledHttpRequests(registry, httpConnections);
  let retiredClients = 0;
  let retiredSockets = 0;
  let timedOutSockets = 0;
  for (const connection of httpConnections) {
    if (!connection.inner || connection.destroyed) continue;
    if (typeof connection.inner.retireIdleSockets !== 'function') continue;
    const receipt = await connection.retireIdleSockets(options);
    retiredClients += 1;
    retiredSockets += receipt.retiredSockets;
    timedOutSockets += receipt.timedOutSockets;
  }
  return Object.freeze({retiredClients, retiredSockets, timedOutSockets});
}

function createConnectionRegistry() {
  const registry = {
    connections: new Set(), inFlight: new Set(),
    statementCatalog: [], statementIndex: new Map(),
    destroyed: 0, destroyFailures: [], emulatedProduct: false, driverProvenance: null,
    retireIdleHttpConnections: (options) => retireRegistryIdleHttpConnections(registry, options),
  };
  return registry;
}

function createLifecycle(registry, family, open, closeInner, destroyInner) {
  const connection = {
    family, registry, inner: null, destroyed: false, inTransaction: false, inFlightCount: 0,
    endpoint: null, serverConnectionId: null, serverSessionId: null,
    currentTransactionId: null, emulatedProduct: false, driverProvenance: null,
    async ensureOpen(word) {
      if (connection.inner && !connection.destroyed) return;
      if (connection.destroyed && !isTransactionBeginWord(word)) {
        throw destroyedConnectionError();
      }
      await open(connection);
      connection.destroyed = false;
    },
    track(word) {
      if (isTransactionBeginWord(word)) connection.inTransaction = true;
      if (isTransactionEndWord(word)) {
        connection.inTransaction = false;
        connection.currentTransactionId = null;
      }
    },
    getInFlightCount() {
      return Math.max(registry.inFlight.size, countTrackedConnectionInFlight(connection));
    },
    async retireIdleSockets(options = {}) {
      assertNoUnsettledHttpRequests(registry, [connection]);
      if (!connection.inner || connection.destroyed ||
          typeof connection.inner.retireIdleSockets !== 'function') {
        return Object.freeze({retiredSockets: 0, timedOutSockets: 0});
      }
      return connection.inner.retireIdleSockets(options);
    },
    destroy() {
      if (connection.destroyed || !connection.inner) return;
      Object.assign(connection, {
        destroyed: true, inTransaction: false, serverSessionId: null, currentTransactionId: null,
      });
      registry.destroyed += 1;
      destroyInner(connection.inner, registry);
      connection.inner = null;
    },
    async end() {
      registry.connections.delete(connection);
      if (connection.inner && !connection.destroyed) await closeInner(connection.inner);
      connection.inner = null;
    },
  };
  registry.connections.add(connection);
  return connection;
}

function recordDestroyFailure(registry, error) {
  registry.destroyFailures.push(String(error?.message || error));
}

function safeCallDestroy(fn, registry) {
  try {
    if (typeof fn === 'function') fn();
  } catch (error) {
    recordDestroyFailure(registry, error);
  }
}

function destroyPgInner(inner, registry) {
  safeCallDestroy(() => inner.connection.stream.destroy(), registry);
  Promise.resolve(inner.end()).catch((error) => recordDestroyFailure(registry, error));
}

function handlePgParameterStatus(target, msg) {
  const name = msg?.parameterName;
  const value = typeof msg?.parameterValue === 'string' && msg.parameterValue !== '' ?
    msg.parameterValue : null;
  const trace = attemptStorage.getStore();
  if (name === 'lagrange.session_id') {
    target.serverSessionId = value;
    if (trace && value) trace.sessionId = value;
  } else if (name === 'lagrange.transaction_id') {
    target.currentTransactionId = value;
    if (trace) trace.transactionId = value || trace.transactionId;
  }
}

function attachPgParameterStatusListener(inner, target) {
  const conn = inner?.connection;
  if (!conn || typeof conn.on !== 'function' || conn.lagrangeParamListenerAttached) return;
  conn.lagrangeParamListenerAttached = true;
  conn.on('parameterStatus', (msg) => handlePgParameterStatus(target, msg));
}

function attachTrackedClientMetadata(target, inner, options, registry, connIdKey = 'connectionId') {
  Object.assign(target, {
    inner, endpoint: endpointLabel(options),
    serverConnectionId: Number.isInteger(inner[connIdKey]) ? inner[connIdKey] : null,
    emulatedProduct: registry.emulatedProduct, driverProvenance: registry.driverProvenance,
  });
}

function createTrackedPgClientFactory(baseFactory, registry) {
  recordDriverProvenance(registry, baseFactory, null);
  return (options) => {
    const connection = createLifecycle(registry, WIRE_FAMILY.PGWIRE, async (target) => {
      const inner = baseFactory(options);
      recordDriverProvenance(registry, baseFactory, inner);
      attachPgParameterStatusListener(inner, target);
      await inner.connect();
      attachPgParameterStatusListener(inner, target);
      attachTrackedClientMetadata(target, inner, options, registry, 'processID');
    }, (inner) => inner.end(), destroyPgInner);
    return {
      connect: () => connection.ensureOpen(TRANSACTION_CONTROL.BEGIN),
      async query(sql, parameters) {
        const word = controlWord(sql);
        const isBegin = isTransactionBeginWord(word);
        if (isBegin) connection.currentTransactionId = null;
        return (await traceStatement(connection, sql, async () => {
          await connection.ensureOpen(word);
          if (isBegin) connection.currentTransactionId = null;
          const result = await connection.inner.query(sql, parameters);
          connection.track(word);
          return {raw: result, value: result};
        })).value;
      },
      end: () => connection.end(),
    };
  };
}

function destroyMysqlInner(inner, registry) {
  safeCallDestroy(() => inner.destroy(), registry);
}

function createTrackedMysqlConnectionFactory(baseFactory, registry) {
  recordDriverProvenance(registry, baseFactory, null);
  return async (options) => {
    const connection = createLifecycle(registry, WIRE_FAMILY.MYSQL, async (target) => {
      const inner = await baseFactory(options);
      recordDriverProvenance(registry, baseFactory, inner);
      attachTrackedClientMetadata(target, inner, options, registry, 'threadId');
    }, (inner) => inner.end(), destroyMysqlInner);
    await connection.ensureOpen(TRANSACTION_CONTROL.BEGIN);
    const send = (word, sql, invoke) => traceStatement(connection, sql, async () => {
      await connection.ensureOpen(word);
      const result = await invoke(connection.inner);
      connection.track(word);
      return result;
    });
    const wrapped = (result) => ({raw: result[0], value: result});
    const sendControl = (word, fn) => send(word, word,
      async (inner) => ({raw: null, value: await fn(inner)})).then(() => undefined);
    return {
      beginTransaction: () => sendControl(TRANSACTION_CONTROL.BEGIN, (c) => c.beginTransaction()),
      commit: () => sendControl(TRANSACTION_CONTROL.COMMIT, (c) => c.commit()),
      rollback: () => sendControl(TRANSACTION_CONTROL.ROLLBACK, (c) => c.rollback()),
      execute: async (sql, parameters) => (await send(controlWord(sql), sql,
        async (inner) => wrapped(await inner.execute(sql, parameters)))).value,
      query: async (sql, parameters) => (await send(controlWord(sql), sql,
        async (inner) => wrapped(await inner.query(sql, parameters)))).value,
      end: () => connection.end(),
      destroy: () => connection.destroy(),
    };
  };
}

function encodeResp2Command(args) {
  const parts = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (let i = 0; i < args.length; i += 1) {
    const body = Buffer.from(String(args[i] ?? ''), 'utf8');
    parts.push(Buffer.from(`$${body.byteLength}\r\n`, 'utf8'), body, Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

function parseResp2BulkString(buffer, lineEnd, headerText) {
  const byteLen = Number(headerText);
  if (byteLen < 0) return {value: null, nextOffset: lineEnd + 2};
  const bodyStart = lineEnd + 2;
  const bodyEnd = bodyStart + byteLen;
  if (buffer.length < bodyEnd + 2) return null;
  return {value: buffer.toString('utf8', bodyStart, bodyEnd), nextOffset: bodyEnd + 2};
}

function parseResp2Array(buffer, lineEnd, headerText) {
  const count = Number(headerText);
  if (count < 0) return {value: null, nextOffset: lineEnd + 2};
  const items = [];
  let cursor = lineEnd + 2;
  for (let i = 0; i < count; i += 1) {
    const elem = parseResp2Frame(buffer, cursor);
    if (!elem) return null;
    if (elem.error) return {error: elem.error, nextOffset: elem.nextOffset};
    items.push(elem.value);
    cursor = elem.nextOffset;
  }
  return {value: items, nextOffset: cursor};
}

function findResp2CrlfIndex(buffer, offset) {
  for (let i = offset; i + 1 < buffer.length; i += 1) {
    if (buffer[i] === 13 && buffer[i + 1] === 10) return i;
  }
  return -1;
}

function parseResp2Frame(buffer, offset = 0) {
  if (offset >= buffer.length) return null;
  const lineEnd = findResp2CrlfIndex(buffer, offset);
  if (lineEnd < 0) return null;
  const prefix = String.fromCharCode(buffer[offset]);
  const headerText = buffer.toString('utf8', offset + 1, lineEnd);
  if (prefix === '+') return {value: headerText, nextOffset: lineEnd + 2};
  if (prefix === '-') return {error: new Error(headerText), nextOffset: lineEnd + 2};
  if (prefix === ':') return {value: Number(headerText), nextOffset: lineEnd + 2};
  if (prefix === '$') return parseResp2BulkString(buffer, lineEnd, headerText);
  if (prefix === '*') return parseResp2Array(buffer, lineEnd, headerText);
  return {error: new Error(`Invalid RESP2 frame prefix: ${prefix}`), nextOffset: buffer.length};
}

function buildValkeyCommandSurface(sendFn, lifecycle) {
  return {
    sendCommand: (args) => sendFn(args), command: (...args) => sendFn(args),
    ping: () => sendFn(['PING']), flushdb: () => sendFn(['FLUSHDB']),
    rpush: (key, ...values) => sendFn(['RPUSH', key, ...values]),
    lrange: (key, start = 0, stop = -1) => sendFn(['LRANGE', key, String(start), String(stop)]),
    set: (key, value) => sendFn(['SET', key, String(value)]),
    get: (key) => sendFn(['GET', key]), del: (...keys) => sendFn(['DEL', ...keys]),
    dbsize: () => sendFn(['DBSIZE']), ...lifecycle,
  };
}

function createValkeyRespClient(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = Number.isInteger(options.port) ? options.port : 6379;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ?
    options.timeoutMs : 10000;
  let socket = null;
  let connected = false;
  let rxBuffer = Buffer.alloc(0);
  const pendingQueue = [];
  const rejectAllPending = (err) => {
    while (pendingQueue.length > 0) pendingQueue.shift().reject(err);
  };
  const drainFrames = () => {
    let offset = 0;
    while (pendingQueue.length > 0 && offset < rxBuffer.length) {
      const frame = parseResp2Frame(rxBuffer, offset);
      if (!frame) break;
      offset = frame.nextOffset;
      const waiter = pendingQueue.shift();
      if (frame.error) waiter.reject(frame.error);
      else waiter.resolve(frame.value);
    }
    if (offset > 0) rxBuffer = rxBuffer.subarray(offset);
  };
  const connect = async () => {
    if (connected && socket && !socket.destroyed) return;
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({host, port});
      sock.setNoDelay(true);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(Object.assign(new Error(`Valkey connect timeout to ${host}:${port}`),
          {code: 'ETIMEDOUT'}));
      }, timeoutMs);
      sock.once('connect', () => {
        clearTimeout(timer);
        socket = sock;
        connected = true;
        resolve();
      });
      sock.once('error', (err) => {
        clearTimeout(timer);
        if (!connected) reject(err);
      });
      sock.on('data', (chunk) => {
        rxBuffer = rxBuffer.length === 0 ? chunk : Buffer.concat([rxBuffer, chunk]);
        drainFrames();
      });
      const onDisconnect = (err) => {
        connected = false;
        rejectAllPending(err);
      };
      sock.on('error', onDisconnect);
      sock.on('close', () => onDisconnect(
        Object.assign(new Error('Valkey connection closed'), {code: 'ECONNRESET'}),
      ));
    });
  };
  const sendCommand = async (args) => {
    if (!connected || !socket || socket.destroyed) await connect();
    return new Promise((resolve, reject) => {
      const waiter = {resolve, reject};
      pendingQueue.push(waiter);
      socket.write(encodeResp2Command(args), (err) => {
        if (!err) return;
        const idx = arrayIndexOf(pendingQueue, waiter);
        if (idx >= 0) pendingQueue.splice(idx, 1);
        reject(err);
      });
    });
  };
  const closeSocket = (destroyOnly = false) => {
    if (socket && !socket.destroyed) {
      if (!destroyOnly) socket.end();
      socket.destroy();
    }
    connected = false;
  };
  return buildValkeyCommandSurface(sendCommand, {
    host, port, connect, end: async () => closeSocket(false), destroy: () => closeSocket(true),
    async quit() {
      if (connected && socket && !socket.destroyed) {
        await sendCommand(['QUIT']).catch(() => undefined);
        socket.end();
      }
      connected = false;
    },
  });
}

function destroyValkeyInner(inner, registry) {
  safeCallDestroy(() => inner?.destroy?.(), registry);
}

function closeOptionalInner(inner) {
  return typeof inner.end === 'function' ? inner.end() : Promise.resolve();
}

function createCustomWireConnection(registry, family, effectiveFactory, options) {
  return createLifecycle(registry, family, async (target) => {
    const inner = effectiveFactory(options);
    recordDriverProvenance(registry, effectiveFactory, inner);
    if (typeof inner.connect === 'function') await inner.connect();
    attachTrackedClientMetadata(target, inner, options, registry);
  }, closeOptionalInner, destroyValkeyInner);
}

function createTrackedValkeyClientFactory(baseFactory, registry) {
  const effectiveFactory = baseFactory || createValkeyRespClient;
  recordDriverProvenance(registry, effectiveFactory, null);
  return (options) => {
    const connection = createCustomWireConnection(
      registry, WIRE_FAMILY.VALKEY_RESP, effectiveFactory, options,
    );
    const traceValkeyCommand = async (args) => {
      const verb = stringToUpperCase(String(args[0] || 'CMD'));
      const label = `VALKEY ${verb}${args.length > 1 ? ` ${String(args[1])}` : ''}`;
      return (await traceStatement(connection, label, async () => {
        await connection.ensureOpen(TRANSACTION_CONTROL.BEGIN);
        const reply = typeof connection.inner.sendCommand === 'function' ?
          await connection.inner.sendCommand(args) : await connection.inner.command(...args);
        const rowCount = Array.isArray(reply) ? reply.length :
          (typeof reply === 'number' ? reply : (reply === null || reply === undefined ? 0 : 1));
        return {raw: {command: verb, reply, rowCount}, value: reply};
      })).value;
    };
    return buildValkeyCommandSurface(traceValkeyCommand, {
      connect: () => connection.ensureOpen(TRANSACTION_CONTROL.BEGIN),
      quit: () => connection.end(), end: () => connection.end(),
      destroy: () => connection.destroy(),
    });
  };
}

// The HTTP node the request physically entered, beside the logical
// deployment endpoint the attempt is bound to (an observation only).
function noteHttpIngressEndpoint(options) {
  const trace = attemptStorage.getStore();
  if (trace && typeof options?.host === 'string' && options.host !== '') {
    trace.ingressEndpoint = `${options.host}:${options.port}`;
  }
}

function sendTrackedHttpRequest(connection, verb, pathText, bodyObj, headers) {
  const trace = attemptStorage.getStore();
  const inner = connection.inner;
  if (!trace || inner?.supportsRequestScopedDestroy !== true) {
    return inner.requestJson(verb, pathText, bodyObj, headers);
  }
  let entry = null;
  const hooks = {
    onRequestStart(destroyRequestSocket) {
      entry = {connection, destroy: destroyRequestSocket, completed: false, destroyed: false};
      trace.requestDestructors.add(entry);
    },
    onRequestComplete() {
      if (entry) entry.completed = true;
    },
  };
  return inner.requestJson(verb, pathText, bodyObj, headers, hooks);
}

function createTrackedHttpServiceClientFactory(baseFactory, registry) {
  const effectiveFactory = baseFactory || createHttpServiceClient;
  recordDriverProvenance(registry, effectiveFactory, null);
  return (options) => {
    const connection = createCustomWireConnection(
      registry, WIRE_FAMILY.HTTP_SERVICE, effectiveFactory, options,
    );
    const traceHttp = async (method, pathText, bodyObj, headers) => {
      const verb = stringToUpperCase(String(method || 'POST'));
      noteHttpIngressEndpoint(options);
      connection.inFlightCount += 1;
      try {
        return (await traceStatement(connection, `HTTP ${verb} ${pathText}`, async () => {
          await connection.ensureOpen(TRANSACTION_CONTROL.BEGIN);
          const res = await sendTrackedHttpRequest(connection, verb, pathText, bodyObj, headers);
          return {
            raw: {
              command: `${verb} ${pathText}`, statusCode: res.statusCode ?? 200,
              rowCount: 1, rows: res.json ? [res.json] : [],
            },
            value: res,
          };
        })).value;
      } finally {
        connection.inFlightCount = Math.max(0, connection.inFlightCount - 1);
      }
    };
    return {
      async connect() {
        connection.inFlightCount += 1;
        try {
          return await connection.ensureOpen(TRANSACTION_CONTROL.BEGIN);
        } finally {
          connection.inFlightCount = Math.max(0, connection.inFlightCount - 1);
        }
      },
      requestJson: (method, pathText, body, headers) => traceHttp(method, pathText, body, headers),
      getJson: (pathText, headers) => traceHttp('GET', pathText, null, headers),
      postJson: (pathText, body, headers) => traceHttp('POST', pathText, body, headers),
      getInFlightCount: () => connection.getInFlightCount(),
      retireIdleSockets: (retireOptions) => connection.retireIdleSockets(retireOptions),
      end: () => connection.end(), destroy: () => connection.destroy(),
    };
  };
}

function attemptEvidenceOf(trace, registry = null) {
  return Object.freeze({
    endpoint: trace.endpoint, serverConnectionId: trace.serverConnectionId,
    ...(trace.ingressEndpoint ? {ingressEndpoint: trace.ingressEndpoint} : {}),
    sessionId: trace.sessionId ?? null, transactionId: trace.transactionId ?? null,
    commitSent: trace.commitSent, productAnsweredError: trace.productAnsweredError,
    ...(registry?.emulatedProduct ? {emulatedProduct: true} : {}),
    ...(registry?.driverProvenance ? {driverProvenance: registry.driverProvenance} : {}),
    statements: Object.freeze(arrayMap(trace.statements, (s) => Object.freeze({...s}))),
    timeline: Object.freeze(arrayMap(trace.timeline, (entry) => Object.freeze([...entry]))),
  });
}

function destroyTraceConnections(trace) {
  const handledConnections = new Set();
  for (const entry of trace.requestDestructors) {
    handledConnections.add(entry.connection);
    if (entry.completed || entry.destroyed) continue;
    entry.destroyed = true;
    entry.connection.registry.destroyed += 1;
    safeCallDestroy(entry.destroy, entry.connection.registry);
  }
  for (const connection of trace.connections) {
    if (handledConnections.has(connection)) continue;
    if (connection.inner?.supportsRequestScopedDestroy === true) continue;
    connection.destroy();
  }
}

function createBenchmarkOutcomeAdapter(adapter, registry) {
  return Object.freeze({
    async executeTransaction(operation) {
      const trace = createAttemptTrace();
      registry.inFlight.add(trace);
      try {
        const result = await attemptStorage.run(trace, () => adapter.executeTransaction(operation));
        if (!trace.commitAcknowledged) {
          throw createBenchmarkHarnessFault('OLTP adapter returned without an acknowledged COMMIT');
        }
        return Object.freeze({
          outcome: OPERATION_OUTCOME.COMMITTED, result,
          attemptEvidence: attemptEvidenceOf(trace, registry),
        });
      } catch (error) {
        const failure = error && typeof error === 'object' ? error : new Error(String(error));
        const classified = classifyBenchmarkAttemptFailure(failure, trace);
        if (DESTROYING_FAILURE_CLASSES.has(classified.failureClass)) destroyTraceConnections(trace);
        failure.benchmarkAttemptEvidence = attemptEvidenceOf(trace, registry);
        throw failure;
      } finally {
        for (const connection of trace.connections) {
          connection.inTransaction = false;
          connection.currentTransactionId = null;
        }
        registry.inFlight.delete(trace);
      }
    },
    retireIdleHttpConnections(options = {}) {
      return retireRegistryIdleHttpConnections(registry, options);
    },
    abortInFlight() {
      const aborted = registry.inFlight.size;
      for (const trace of registry.inFlight) destroyTraceConnections(trace);
      for (const connection of registry.connections) connection.destroy();
      return aborted;
    },
  });
}

const CALIBRATION_STATEMENTS = 10000;
const CALIBRATION_SQL = 'SELECT 1';
const CALIBRATION_ENDPOINT = Object.freeze({host: 'calibration', port: 0});
const CALIBRATION_BOUND = 0.001;
const P99 = 0.99;
const CLOCK_PROBES = 1000;

function immediatePgClient() {
  return {
    async connect() {}, async end() {},
    query: async () => ({rows: [], rowCount: 0, command: CALIBRATION_SQL}),
  };
}

function smallestClockStepMs() {
  let smallest = Infinity;
  let previous = performance.now();
  for (let probe = 0; probe < CLOCK_PROBES; probe += 1) {
    const now = performance.now();
    if (now > previous && now - previous < smallest) smallest = now - previous;
    previous = now;
  }
  return smallest;
}

async function measureStatementTraceCalibration({statements = CALIBRATION_STATEMENTS} = {}) {
  const registry = createConnectionRegistry();
  const client = createTrackedPgClientFactory(immediatePgClient, registry)(CALIBRATION_ENDPOINT);
  const bare = immediatePgClient();
  const trace = createAttemptTrace();
  const calls = [];
  let tracedMs = 0;
  await attemptStorage.run(trace, async () => {
    for (let index = 0; index < statements; index += 1) {
      const startedMs = performance.now();
      await client.query(CALIBRATION_SQL);
      const callMs = performance.now() - startedMs;
      tracedMs += callMs;
      arrayPush(calls, callMs);
    }
  });
  const untracedStartedMs = performance.now();
  for (let index = 0; index < statements; index += 1) await bare.query(CALIBRATION_SQL);
  const untracedMs = performance.now() - untracedStartedMs;
  const sorted = [...calls].sort((left, right) => left - right);
  return Object.freeze({
    statements, clockResolutionMs: smallestClockStepMs(),
    meanCostMs: Math.max(0, tracedMs - untracedMs) / statements,
    p99CallMs: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * P99))],
    boundShare: CALIBRATION_BOUND,
  });
}

function statementTraceOverhead(requests, meanCostMs) {
  let tracedStatements = 0;
  let summedStatementMs = 0;
  for (const request of requests) {
    for (const attempt of request.attempts) {
      for (const [, startedMs, endedMs] of attempt.timeline) {
        tracedStatements += 1;
        if (endedMs !== null) summedStatementMs += endedMs - startedMs;
      }
    }
  }
  const share = summedStatementMs > 0 ? (meanCostMs * tracedStatements) / summedStatementMs : null;
  return Object.freeze({tracedStatements, summedStatementMs, share});
}

export {
  HTTP_CLIENT_LIFECYCLE_ERROR_CODE,
  createBenchmarkOutcomeAdapter, createConnectionRegistry as createBenchmarkConnectionRegistry,
  createHttpServiceClient, createTrackedHttpServiceClientFactory,
  createTrackedMysqlConnectionFactory, createTrackedPgClientFactory,
  createTrackedValkeyClientFactory, createValkeyRespClient,
  measureStatementTraceCalibration, parseResp2Frame, statementTraceOverhead,
};
