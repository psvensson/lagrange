// Capture of one physical OLTP attempt on the wire, beneath the canonical
// adapters: every statement the attempt sends and the product's answer to it
// (rows, affected rows, SQLSTATE), the endpoint and server connection id,
// and whether COMMIT was sent. Connections are owned here: a connection whose
// transaction ended unresolved or on a transport failure is destroyed and is
// never reused; the next transaction on that worker opens a fresh one.
import {AsyncLocalStorage} from 'node:async_hooks';
import net from 'node:net';
import {performance} from 'node:perf_hooks';

import {
  FAILURE_CLASS,
  OPERATION_OUTCOME,
  classifyBenchmarkAttemptFailure,
  createBenchmarkHarnessFault,
} from './benchmark-operation-outcome.js';
import {
  isOltpTransportError,
  resolveOltpErrorSqlState,
} from './oltp-error-classification.js';

const arrayMap = Function.call.bind(Array.prototype.map);
const arrayPush = Function.call.bind(Array.prototype.push);
const mapGet = Function.call.bind(Map.prototype.get);
const mapSet = Function.call.bind(Map.prototype.set);
const stringToUpperCase = Function.call.bind(String.prototype.toUpperCase);
const stringTrim = Function.call.bind(String.prototype.trim);

const STATEMENT_STATUS = Object.freeze({
  PENDING: 'pending',
  OK: 'ok',
  ERROR: 'error',
});
const TRANSACTION_CONTROL = Object.freeze({
  BEGIN: 'BEGIN',
  COMMIT: 'COMMIT',
  ROLLBACK: 'ROLLBACK',
});
const DESTROYED_CONNECTION_MESSAGE =
  'Connection destroyed after an unresolved or failed transaction';
const DESTROYING_FAILURE_CLASSES = Object.freeze(new Set([
  FAILURE_CLASS.TRANSPORT_FAILURE,
  FAILURE_CLASS.AMBIGUOUS_COMMIT,
]));

const attemptStorage = new AsyncLocalStorage();

const END_INDEX = 2;
const STATUS_INDEX = 3;

const WIRE_FAMILY = Object.freeze({
  PGWIRE: 'pgwire',
  MYSQL: 'mysql',
  VALKEY_RESP: 'valkey-resp',
});
// The product's acknowledgement of one statement as the client received it.
// A receipt is recorded, never read as a durability witness (ledger D30):
// durability evidence is the final-state reconciliation.
const RECEIPT_KIND = Object.freeze({
  PGWIRE_COMMAND_COMPLETE: 'pgwire-command-complete',
  MYSQL_OK_PACKET: 'mysql-ok-packet',
  MYSQL_RESULT_SET: 'mysql-result-set',
  MYSQL_TRANSACTION_CONTROL: 'mysql-transaction-control',
  VALKEY_RESP_REPLY: 'valkey-resp-reply',
});
// How a returned column value was encoded on the wire: a recorded dialect
// fact (Lagrange's PG wire returns integers as decimal text).
const COLUMN_ENCODING = Object.freeze({
  NUMBER: 'number',
  DECIMAL_TEXT: 'decimal-text',
  TEXT: 'text',
  OTHER: 'other',
});
const CANONICAL_DECIMAL_TEXT = /^-?(0|[1-9][0-9]*)$/u;
const STATEMENT_VERB = /^\s*([A-Za-z]+)/u;

// The catalog index of a statement text within the run: the distinct SQL texts
// of the run, each once, in order of first use.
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
    statements: [],
    // [catalogIndex, startedMs, endedMs, status] per statement, on the clock of
    // the open-loop step owner (performance.now()), so every entry lies inside
    // its attempt's interval.
    timeline: [],
    connections: new Set(),
    commitSent: false,
    commitAcknowledged: false,
    productAnsweredError: false,
    endpoint: null,
    serverConnectionId: null,
    sessionId: null,
    transactionId: null,
  };
}

function controlWord(sql) {
  return stringToUpperCase(stringTrim(String(sql)));
}

function destroyedConnectionError() {
  const error = new Error(DESTROYED_CONNECTION_MESSAGE);
  error.code = 'ECONNRESET';
  return error;
}

function rowsOfResult(result) {
  if (Array.isArray(result?.rows)) return result.rows;
  return Array.isArray(result) ? result : null;
}

function commandReceiptOf(kind, raw) {
  return Object.freeze({
    kind,
    command: typeof raw?.command === 'string' ? raw.command : null,
    rowCount: Number.isInteger(raw?.rowCount) ? raw.rowCount : null,
  });
}

function receiptOf(family, raw, sql) {
  if (family === WIRE_FAMILY.VALKEY_RESP) {
    return commandReceiptOf(RECEIPT_KIND.VALKEY_RESP_REPLY, raw);
  }
  if (family === WIRE_FAMILY.PGWIRE) {
    return commandReceiptOf(RECEIPT_KIND.PGWIRE_COMMAND_COMPLETE, raw);
  }
  if (raw === null) {
    return Object.freeze({kind: RECEIPT_KIND.MYSQL_TRANSACTION_CONTROL,
      statementVerb: controlWord(sql)});
  }
  if (Array.isArray(raw)) {
    return Object.freeze({kind: RECEIPT_KIND.MYSQL_RESULT_SET, rowCount: raw.length});
  }
  return Object.freeze({kind: RECEIPT_KIND.MYSQL_OK_PACKET,
    statementVerb: STATEMENT_VERB.exec(sql)[1],
    affectedRows: Number.isInteger(raw.affectedRows) ? raw.affectedRows : null,
    changedRows: Number.isInteger(raw.changedRows) ? raw.changedRows : null});
}

function encodingOf(value) {
  if (typeof value === 'number') return COLUMN_ENCODING.NUMBER;
  if (typeof value === 'string') {
    return CANONICAL_DECIMAL_TEXT.test(value) ? COLUMN_ENCODING.DECIMAL_TEXT :
      COLUMN_ENCODING.TEXT;
  }
  return COLUMN_ENCODING.OTHER;
}

// Per column, the set of encodings observed across the returned rows.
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
  if (Number.isInteger(result?.affectedRows)) return result.affectedRows;
  return null;
}

function syncTraceIds(connection, trace) {
  if (connection.serverSessionId && !trace.sessionId) {
    trace.sessionId = connection.serverSessionId;
  }
  if (connection.currentTransactionId && !trace.transactionId) {
    trace.transactionId = connection.currentTransactionId;
  }
}

function isCommitLikeExchange(word, family) {
  return word === TRANSACTION_CONTROL.COMMIT || family === WIRE_FAMILY.VALKEY_RESP;
}

function extractDriverProv(source) {
  if (!source) return null;
  if (source.isFakeProductDriver === true) return 'fake-oltp-product-fixture';
  return typeof source.driverProvenance === 'string' ? source.driverProvenance : null;
}

function recordDriverProvenance(registry, factory, inner = null) {
  const prov = extractDriverProv(inner) || extractDriverProv(inner?.connection) ||
    extractDriverProv(factory);
  if (!prov) return;
  if (prov === 'fake-oltp-product-fixture') {
    registry.emulatedProduct = true;
  }
  registry.driverProvenance = prov;
}

function extractRawResultProv(result) {
  return extractDriverProv(result?.value) || extractDriverProv(result?.raw);
}

function recordRawResultProvenance(connection, result) {
  const rawProv = extractRawResultProv(result);
  if (!rawProv) return;
  recordDriverProvenance(connection.registry, null, {
    isFakeProductDriver: rawProv === 'fake-oltp-product-fixture',
    driverProvenance: rawProv,
  });
  connection.emulatedProduct = connection.registry.emulatedProduct;
  connection.driverProvenance = connection.registry.driverProvenance;
}

// One statement's exchange, appended to the attempt that sent it. Statements
// sent outside an attempt (dataset load, snapshots) are not traced.
async function traceStatement(connection, sql, send) {
  const trace = attemptStorage.getStore();
  if (!trace) {
    const untraced = await send();
    recordRawResultProvenance(connection, untraced);
    return untraced;
  }
  trace.connections.add(connection);
  trace.endpoint = connection.endpoint;
  trace.serverConnectionId = connection.serverConnectionId;
  syncTraceIds(connection, trace);
  const commitLike = isCommitLikeExchange(controlWord(sql), connection.family);
  if (commitLike) trace.commitSent = true;
  const statement = {sql: String(sql), status: STATEMENT_STATUS.PENDING};
  trace.statements.push(statement);
  const entry = [catalogIndexOf(connection.registry, statement.sql), performance.now(), null,
    STATEMENT_STATUS.PENDING];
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
    statement.status = STATEMENT_STATUS.OK;
    statement.affectedRows = affectedRowsOfResult(result.raw);
    statement.rows = rowsOfResult(result.raw);
    statement.receipt = receiptOf(connection.family, result.raw, sql);
    statement.columnEncodings = columnEncodingsOf(statement.rows);
    if (commitLike) trace.commitAcknowledged = true;
    return result;
  } catch (error) {
    settle(STATEMENT_STATUS.ERROR);
    statement.status = STATEMENT_STATUS.ERROR;
    statement.sqlState = resolveOltpErrorSqlState(error);
    statement.code = typeof error?.code === 'string' ? error.code : null;
    statement.message = String(error?.message || error);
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

function createConnectionRegistry() {
  return {
    connections: new Set(),
    inFlight: new Set(),
    statementCatalog: [],
    statementIndex: new Map(),
    destroyed: 0,
    destroyFailures: [],
    emulatedProduct: false,
    driverProvenance: null,
  };
}

// The connection lifecycle shared by both wire families: a destroyed
// connection reopens only at a transaction start, never mid-transaction.
function createLifecycle(registry, family, open, closeInner, destroyInner) {
  const connection = {
    family,
    registry,
    inner: null,
    destroyed: false,
    inTransaction: false,
    endpoint: null,
    serverConnectionId: null,
    serverSessionId: null,
    currentTransactionId: null,
    emulatedProduct: false,
    driverProvenance: null,
    async ensureOpen(word) {
      if (connection.inner && !connection.destroyed) return;
      if (connection.destroyed && word !== TRANSACTION_CONTROL.BEGIN) {
        throw destroyedConnectionError();
      }
      await open(connection);
      connection.destroyed = false;
    },
    track(word) {
      if (word === TRANSACTION_CONTROL.BEGIN) connection.inTransaction = true;
      if (word === TRANSACTION_CONTROL.COMMIT || word === TRANSACTION_CONTROL.ROLLBACK) {
        connection.inTransaction = false;
      }
    },
    destroy() {
      if (connection.destroyed || !connection.inner) return;
      connection.destroyed = true;
      connection.inTransaction = false;
      connection.serverSessionId = null;
      connection.currentTransactionId = null;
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

// pg has no destroy(): the socket is destroyed, then end() releases the
// client; a failure of either is recorded on the registry.
function destroyPgInner(inner, registry) {
  try {
    inner.connection.stream.destroy();
  } catch (error) {
    recordDestroyFailure(registry, error);
  }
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

// pg-protocol clients (Lagrange public PG wire, PostgreSQL).
function createTrackedPgClientFactory(baseFactory, registry) {
  recordDriverProvenance(registry, baseFactory, null);
  return (options) => {
    const connection = createLifecycle(registry, WIRE_FAMILY.PGWIRE, async (target) => {
      const inner = baseFactory(options);
      recordDriverProvenance(registry, baseFactory, inner);
      attachPgParameterStatusListener(inner, target);
      await inner.connect();
      attachPgParameterStatusListener(inner, target);
      target.inner = inner;
      target.endpoint = endpointLabel(options);
      target.serverConnectionId = Number.isInteger(inner.processID) ? inner.processID : null;
      target.emulatedProduct = registry.emulatedProduct;
      target.driverProvenance = registry.driverProvenance;
    }, (inner) => inner.end(), destroyPgInner);
    return {
      async connect() {
        await connection.ensureOpen(TRANSACTION_CONTROL.BEGIN);
      },
      async query(sql, parameters) {
        const word = controlWord(sql);
        return (await traceStatement(connection, sql, async () => {
          await connection.ensureOpen(word);
          if (word === TRANSACTION_CONTROL.BEGIN) connection.currentTransactionId = null;
          const result = await connection.inner.query(sql, parameters);
          connection.track(word);
          return {raw: result, value: result};
        })).value;
      },
      async end() {
        await connection.end();
      },
    };
  };
}

function destroyMysqlInner(inner, registry) {
  try {
    inner.destroy();
  } catch (error) {
    recordDestroyFailure(registry, error);
  }
}

// mysql2 connections (TiDB).
function createTrackedMysqlConnectionFactory(baseFactory, registry) {
  recordDriverProvenance(registry, baseFactory, null);
  return async (options) => {
    const connection = createLifecycle(registry, WIRE_FAMILY.MYSQL, async (target) => {
      const inner = await baseFactory(options);
      recordDriverProvenance(registry, baseFactory, inner);
      target.inner = inner;
      target.endpoint = endpointLabel(options);
      target.serverConnectionId = Number.isInteger(inner.threadId) ? inner.threadId : null;
      target.emulatedProduct = registry.emulatedProduct;
      target.driverProvenance = registry.driverProvenance;
    }, (inner) => inner.end(), destroyMysqlInner);
    await connection.ensureOpen(TRANSACTION_CONTROL.BEGIN);
    const send = (word, sql, invoke) => traceStatement(connection, sql, async () => {
      await connection.ensureOpen(word);
      const result = await invoke(connection.inner);
      connection.track(word);
      return result;
    });
    const wrapped = (result) => ({raw: result[0], value: result});
    return {
      async beginTransaction() {
        await send(TRANSACTION_CONTROL.BEGIN, TRANSACTION_CONTROL.BEGIN,
          async (inner) => ({raw: null, value: await inner.beginTransaction()}));
      },
      async commit() {
        await send(TRANSACTION_CONTROL.COMMIT, TRANSACTION_CONTROL.COMMIT,
          async (inner) => ({raw: null, value: await inner.commit()}));
      },
      async rollback() {
        await send(TRANSACTION_CONTROL.ROLLBACK, TRANSACTION_CONTROL.ROLLBACK,
          async (inner) => ({raw: null, value: await inner.rollback()}));
      },
      async execute(sql, parameters) {
        return (await send(controlWord(sql), sql,
          async (inner) => wrapped(await inner.execute(sql, parameters)))).value;
      },
      async query(sql, parameters) {
        return (await send(controlWord(sql), sql,
          async (inner) => wrapped(await inner.query(sql, parameters)))).value;
      },
      async end() {
        await connection.end();
      },
      destroy() {
        connection.destroy();
      },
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
    while (pendingQueue.length > 0) {
      pendingQueue.shift().reject(err);
    }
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
        reject(Object.assign(new Error(`Valkey connect timeout to ${host}:${port}`), {
          code: 'ETIMEDOUT',
        }));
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
      sock.on('error', (err) => {
        connected = false;
        rejectAllPending(err);
      });
      sock.on('close', () => {
        connected = false;
        rejectAllPending(Object.assign(new Error('Valkey connection closed'), {
          code: 'ECONNRESET',
        }));
      });
    });
  };

  const sendCommand = async (args) => {
    if (!connected || !socket || socket.destroyed) {
      await connect();
    }
    return new Promise((resolve, reject) => {
      const waiter = {resolve, reject};
      pendingQueue.push(waiter);
      socket.write(encodeResp2Command(args), (err) => {
        if (err) {
          for (let i = 0; i < pendingQueue.length; i += 1) {
            if (pendingQueue[i] === waiter) {
              pendingQueue.splice(i, 1);
              break;
            }
          }
          reject(err);
        }
      });
    });
  };

  return {
    host,
    port,
    connect,
    sendCommand,
    command: (...args) => sendCommand(args),
    ping: () => sendCommand(['PING']),
    flushdb: () => sendCommand(['FLUSHDB']),
    rpush: (key, ...values) => sendCommand(['RPUSH', key, ...values]),
    lrange: (key, start = 0, stop = -1) =>
      sendCommand(['LRANGE', key, String(start), String(stop)]),
    set: (key, value) => sendCommand(['SET', key, String(value)]),
    get: (key) => sendCommand(['GET', key]),
    del: (...keys) => sendCommand(['DEL', ...keys]),
    dbsize: () => sendCommand(['DBSIZE']),
    async quit() {
      if (connected && socket && !socket.destroyed) {
        try {
          await sendCommand(['QUIT']);
        } catch {
          // Socket may already be closing.
        }
        socket.end();
      }
      connected = false;
    },
    async end() {
      if (socket && !socket.destroyed) {
        socket.end();
        socket.destroy();
      }
      connected = false;
    },
    destroy() {
      if (socket && !socket.destroyed) {
        socket.destroy();
      }
      connected = false;
    },
  };
}

function destroyValkeyInner(inner, registry) {
  try {
    if (typeof inner.destroy === 'function') inner.destroy();
  } catch (error) {
    recordDestroyFailure(registry, error);
  }
}

function createTrackedValkeyClientFactory(baseFactory, registry) {
  const effectiveFactory = baseFactory || createValkeyRespClient;
  recordDriverProvenance(registry, effectiveFactory, null);
  return (options) => {
    const connection = createLifecycle(registry, WIRE_FAMILY.VALKEY_RESP, async (target) => {
      const inner = effectiveFactory(options);
      recordDriverProvenance(registry, effectiveFactory, inner);
      if (typeof inner.connect === 'function') await inner.connect();
      target.inner = inner;
      target.endpoint = endpointLabel(options);
      target.serverConnectionId = Number.isInteger(inner.connectionId) ? inner.connectionId : null;
      target.emulatedProduct = registry.emulatedProduct;
      target.driverProvenance = registry.driverProvenance;
    }, (inner) => (typeof inner.end === 'function' ? inner.end() : Promise.resolve()),
    destroyValkeyInner);

    const traceValkeyCommand = async (args) => {
      const verb = stringToUpperCase(String(args[0] || 'CMD'));
      const keyPart = args.length > 1 ? ` ${String(args[1])}` : '';
      const label = `VALKEY ${verb}${keyPart}`;
      return (await traceStatement(connection, label, async () => {
        await connection.ensureOpen(TRANSACTION_CONTROL.BEGIN);
        const reply = typeof connection.inner.sendCommand === 'function' ?
          await connection.inner.sendCommand(args) :
          await connection.inner.command(...args);
        const rowCount = Array.isArray(reply) ?
          reply.length :
          (typeof reply === 'number' ? reply : (reply === null || reply === undefined ? 0 : 1));
        return {
          raw: {command: verb, reply, rowCount},
          value: reply,
        };
      })).value;
    };

    return {
      async connect() {
        await connection.ensureOpen(TRANSACTION_CONTROL.BEGIN);
      },
      sendCommand: (args) => traceValkeyCommand(args),
      command: (...args) => traceValkeyCommand(args),
      ping: () => traceValkeyCommand(['PING']),
      flushdb: () => traceValkeyCommand(['FLUSHDB']),
      rpush: (key, ...values) => traceValkeyCommand(['RPUSH', key, ...values]),
      lrange: (key, start = 0, stop = -1) =>
        traceValkeyCommand(['LRANGE', key, String(start), String(stop)]),
      set: (key, value) => traceValkeyCommand(['SET', key, String(value)]),
      get: (key) => traceValkeyCommand(['GET', key]),
      del: (...keys) => traceValkeyCommand(['DEL', ...keys]),
      dbsize: () => traceValkeyCommand(['DBSIZE']),
      async quit() {
        await connection.end();
      },
      async end() {
        await connection.end();
      },
      destroy() {
        connection.destroy();
      },
    };
  };
}

function attemptEvidenceOf(trace, registry = null) {
  return Object.freeze({
    endpoint: trace.endpoint,
    serverConnectionId: trace.serverConnectionId,
    sessionId: trace.sessionId ?? null,
    transactionId: trace.transactionId ?? null,
    commitSent: trace.commitSent,
    productAnsweredError: trace.productAnsweredError,
    ...(registry?.emulatedProduct ? {emulatedProduct: true} : {}),
    ...(registry?.driverProvenance ? {driverProvenance: registry.driverProvenance} : {}),
    statements: Object.freeze(arrayMap(trace.statements, (statement) =>
      Object.freeze({...statement}))),
    timeline: Object.freeze(arrayMap(trace.timeline, (entry) => Object.freeze([...entry]))),
  });
}

function destroyTraceConnections(trace) {
  for (const connection of trace.connections) connection.destroy();
}

// Wraps a canonical adapter: an attempt is committed only when the executor
// returned (its success invariants held) and the product acknowledged COMMIT.
function createBenchmarkOutcomeAdapter(adapter, registry) {
  return Object.freeze({
    async executeTransaction(operation) {
      const trace = createAttemptTrace();
      registry.inFlight.add(trace);
      try {
        const result = await attemptStorage.run(trace,
          () => adapter.executeTransaction(operation));
        if (!trace.commitAcknowledged) {
          throw createBenchmarkHarnessFault(
            'OLTP adapter returned without an acknowledged COMMIT');
        }
        return Object.freeze({
          outcome: OPERATION_OUTCOME.COMMITTED,
          result,
          attemptEvidence: attemptEvidenceOf(trace, registry),
        });
      } catch (error) {
        const failure = error && typeof error === 'object' ? error : new Error(String(error));
        const classified = classifyBenchmarkAttemptFailure(failure, trace);
        if (DESTROYING_FAILURE_CLASSES.has(classified.failureClass)) {
          destroyTraceConnections(trace);
        }
        failure.benchmarkAttemptEvidence = attemptEvidenceOf(trace, registry);
        throw failure;
      } finally {
        registry.inFlight.delete(trace);
      }
    },
    // Watchdog: every request it stopped is never retried and its connection
    // is destroyed, whether an attempt was in flight or the request waited
    // between attempts; returns the number of attempts that were in flight.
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
  return {async connect() {}, async query() {
    return {rows: [], rowCount: 0, command: CALIBRATION_SQL};
  }, async end() {}};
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

/**
 * The measured cost of the statement timeline: traced statements against an
 * in-process client that answers immediately, set against the same calls
 * untraced. A trial reports `statements x meanCost / summed statement time`
 * against `boundShare`; there is no untraced variant of a real run.
 * @param {{statements?: number}} options
 * @return {Promise<Object>} {statements, clockResolutionMs, meanCostMs, p99CallMs, boundShare}
 */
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
    statements,
    clockResolutionMs: smallestClockStepMs(),
    meanCostMs: Math.max(0, tracedMs - untracedMs) / statements,
    p99CallMs: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * P99))],
    boundShare: CALIBRATION_BOUND,
  });
}

/**
 * The share of the summed statement time the timeline capture itself cost:
 * calibrated mean cost per traced statement times the traced statements, over
 * the summed statement time. null where no statement completed.
 * @param {Array<Object>} requests the run's request records
 * @param {number} meanCostMs the calibrated mean cost per traced statement
 * @return {{tracedStatements: number, summedStatementMs: number, share: (number|null)}}
 */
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
  return Object.freeze({tracedStatements, summedStatementMs,
    share: summedStatementMs > 0 ? (meanCostMs * tracedStatements) / summedStatementMs : null});
}

export {
  RECEIPT_KIND,
  WIRE_FAMILY,
  createBenchmarkOutcomeAdapter,
  createConnectionRegistry as createBenchmarkConnectionRegistry,
  createTrackedMysqlConnectionFactory,
  createTrackedPgClientFactory,
  createTrackedValkeyClientFactory,
  createValkeyRespClient,
  encodeResp2Command,
  measureStatementTraceCalibration,
  parseResp2Frame,
  statementTraceOverhead,
};
