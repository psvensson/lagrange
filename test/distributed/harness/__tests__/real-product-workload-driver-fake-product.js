// A controlled in-memory OLTP product behind fake `pg` clients and `mysql2`
// connections. It answers exactly the canonical statement set (looked up
// through the Lagrange adapter's statement table), the dataset load, the
// state snapshot and the TiDB administrative statements, with per-connection
// transactions and an undo log. Faults are armed after the driver's second
// state snapshot (dataset verification, then the pre-measurement snapshot),
// so warmup runs clean and the measured window exhibits the fault. A
// response delay (options.responseDelayMs) slows every workload statement of
// a healthy product, so a valid but slower arm can be measured.
// Evidence ceiling: proves the driver's classification and accounting of
// each response class; it is not a product.
import net from 'node:net';

import {
  LAGRANGE_OLTP_SQL,
} from '../../reference-client/lagrange-oltp-adapter.js';
import {
  parseResp2Frame,
} from '../benchmark-oltp-attempt-capture.js';
import {
  OLTP_SQL_STATEMENT as S,
} from '../oltp-baseline-transaction-executor.js';
import {
  executeDynamicInvestigationWorkflow,
  verifyAndAggregateV2StageRows,
} from '../scenario-b-dynamic-investigation-oracle.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayIndexOf = Function.call.bind(Array.prototype.indexOf);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySort = Function.call.bind(Array.prototype.sort);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringToUpperCase = Function.call.bind(String.prototype.toUpperCase);
const stringTrim = Function.call.bind(String.prototype.trim);

const FAULT = Object.freeze({
  NONE: 'ok',
  NEVER_OPEN: 'never-open',
  SILENT: 'silent',
  ERROR_ENVELOPE: 'error-envelope',
  ZERO_AFFECTED: 'zero-affected',
  // Every read answers with no row (the row the workload reads is missing).
  MISSING_ROW: 'missing-row',
  WRONG_VALUE: 'wrong-value',
  COMMIT_ACK_LOST: 'commit-ack-lost',
  // The dataset load is refused with 55P03, as Lagrange answers on the lab.
  LOAD_LOCK_NOT_AVAILABLE: 'load-lock-not-available',
  // Lab 2026-11-01, 5-node: CREATE TABLE answers 55P03 with a retry hint and
  // the table's partition then answers XX000 participant failures
  // ("Partition service not found") until it becomes routable.
  PROVISIONING_UNROUTABLE: 'provisioning-unroutable',
  // As above, but the poll answers an unrelated XX000.
  PROVISIONING_OTHER_INTERNAL_ERROR: 'provisioning-other-internal-error',
  // Lagrange's PG wire returns integer columns as decimal text.
  INTEGER_TEXT: 'integer-text',
  // Integer columns as non-canonical text ('5.0') once armed.
  NONCANONICAL_INTEGER_TEXT: 'noncanonical-integer-text',
  // The product disappears at the first workload statement of the measured
  // window: that statement, every later statement on any connection (the
  // post-run snapshot included) and every new connection fail.
  PRODUCT_REMOVED: 'product-removed',
});
const PROVISIONING_TABLE = 'warehouse';
const STATEMENT_VERB = /^\s*([A-Za-z]+)/u;
const UNROUTABLE_POLLS = 2;
const PROVISIONING_RETRY_HINT_MS = 5;
const TRANSACTION_WORDS = new Set(['BEGIN', 'COMMIT', 'ROLLBACK']);
const ARM_AFTER_HISTORY_SNAPSHOTS = 2;
const WRONG_INTEGER = 'garbage';
const WRONG_AFFECTED_ROWS = 2;

function normalizeSql(sql) {
  let text = stringReplace(String(sql), /\$\d+/gu, '?');
  text = stringReplace(text, /\s+FOR UPDATE\s*$/u, '');
  return stringTrim(stringReplace(text, /\s+/gu, ' '));
}

const STATEMENT_BY_SQL = new Map(arrayMap(Object.entries(LAGRANGE_OLTP_SQL),
  ([id, sql]) => [normalizeSql(sql), id]));
const WRITE_STATEMENTS = new Set([
  S.DISTRICT_SET_NEXT_ORDER, S.ORDER_INSERT, S.NEW_ORDER_INSERT, S.STOCK_UPDATE,
  S.ORDER_LINE_INSERT, S.WAREHOUSE_PAYMENT, S.DISTRICT_PAYMENT, S.CUSTOMER_PAYMENT,
  S.HISTORY_INSERT, S.DELIVERY_DELETE_NEW_ORDER, S.DELIVERY_SET_CARRIER,
  S.DELIVERY_MARK_LINES, S.DELIVERY_CUSTOMER_UPDATE,
]);

function systemError(code, syscall) {
  const error = new Error(`${syscall} ${code}`);
  error.code = code;
  error.syscall = syscall;
  return error;
}

function productError(dialect) {
  const error = new Error('relation "district" does not exist');
  if (dialect === 'mysql') {
    error.sqlState = '42S02';
    error.code = 'ER_NO_SUCH_TABLE';
    error.errno = 1146;
  } else {
    error.code = '42P01';
    error.severity = 'ERROR';
  }
  return error;
}

function createState() {
  return {tables: new Map(), indexes: new Map(), historySnapshots: 0, armed: false,
    removed: false, statements: [], connections: 0, destroyed: 0, lockHolder: null,
    lockReleased: null, releaseLock: null, valkeyKv: new Map(), valkeyLists: new Map(),
    valkeyCommands: []};
}

function rowsOf(state, table) {
  if (!state.tables.has(table)) state.tables.set(table, []);
  return state.tables.get(table);
}

function insert(state, tx, table, row) {
  const rows = rowsOf(state, table);
  rows.push(row);
  tx?.undo.push(() => rows.splice(arrayIndexOf(rows, row), 1));
  return {rows: [], rowCount: 1};
}

function update(tx, matched, apply) {
  for (const row of matched) {
    const before = {...row};
    apply(row);
    tx?.undo.push(() => Object.assign(row, before));
  }
  return {rows: [], rowCount: matched.length};
}

function where(state, table, predicate) {
  return arrayFilter(rowsOf(state, table), predicate);
}

const HANDLERS = Object.freeze({
  [S.DISTRICT_NEXT_ORDER_FOR_UPDATE]: (state, _tx, [w, d]) => ({
    rows: arrayMap(where(state, 'district', (r) => r.warehouse_id === w && r.district_id === d),
      (r) => ({next_order_id: r.next_order_id})),
  }),
  [S.DISTRICT_SET_NEXT_ORDER]: (state, tx, [next, w, d]) => update(tx,
    where(state, 'district', (r) => r.warehouse_id === w && r.district_id === d),
    (r) => {
      r.next_order_id = next;
    }),
  [S.ORDER_INSERT]: (state, tx, [w, d, o, c, lineCount, allLocal]) => insert(state, tx,
    'orders', {warehouse_id: w, district_id: d, order_id: o, customer_id: c,
      carrier_id: null, line_count: lineCount, all_local: allLocal}),
  [S.NEW_ORDER_INSERT]: (state, tx, [w, d, o]) => insert(state, tx, 'new_order',
    {warehouse_id: w, district_id: d, order_id: o}),
  [S.ITEM_PRICE]: (state, _tx, [item]) => ({
    rows: arrayMap(where(state, 'item', (r) => r.item_id === item),
      (r) => ({price_cents: r.price_cents})),
  }),
  [S.STOCK_QUANTITY_FOR_UPDATE]: (state, _tx, [w, item]) => ({
    rows: arrayMap(where(state, 'stock', (r) => r.warehouse_id === w && r.item_id === item),
      (r) => ({quantity: r.quantity})),
  }),
  [S.STOCK_UPDATE]: (state, tx, [quantity, ytd, remote, w, item]) => update(tx,
    where(state, 'stock', (r) => r.warehouse_id === w && r.item_id === item), (r) => {
      r.quantity = quantity;
      r.ytd_quantity += ytd;
      r.order_count += 1;
      r.remote_count += remote;
    }),
  [S.ORDER_LINE_INSERT]: (state, tx, [w, d, o, n, item, supply, quantity, amount]) =>
    insert(state, tx, 'order_line', {warehouse_id: w, district_id: d, order_id: o,
      line_number: n, item_id: item, supply_warehouse_id: supply, quantity,
      amount_cents: amount, delivered: 0}),
  [S.WAREHOUSE_PAYMENT]: (state, tx, [amount, w]) => update(tx,
    where(state, 'warehouse', (r) => r.id === w), (r) => {
      r.ytd_cents += amount;
    }),
  [S.DISTRICT_PAYMENT]: (state, tx, [amount, w, d]) => update(tx,
    where(state, 'district', (r) => r.warehouse_id === w && r.district_id === d),
    (r) => {
      r.ytd_cents += amount;
    }),
  [S.CUSTOMER_PAYMENT]: (state, tx, [amount, ytd, w, d, c]) => update(tx,
    where(state, 'customer', (r) => r.warehouse_id === w && r.district_id === d &&
      r.customer_id === c), (r) => {
      r.balance_cents -= amount;
      r.ytd_payment_cents += ytd;
      r.payment_count += 1;
    }),
  [S.HISTORY_INSERT]: (state, tx, values) => insert(state, tx, 'history', Object.fromEntries(
    arrayMap(['phase', 'worker_id', 'sequence_id', 'customer_warehouse_id',
      'customer_district_id', 'customer_id', 'home_warehouse_id', 'home_district_id',
      'amount_cents'], (column, index) => [column, values[index]]))),
  [S.ORDER_STATUS_LATEST]: (state, _tx, [w, d, c]) => ({
    rows: arraySort(where(state, 'orders', (r) => r.warehouse_id === w &&
      r.district_id === d && r.customer_id === c), (a, b) => b.order_id - a.order_id)
      .slice(0, 1),
  }),
  [S.ORDER_STATUS_LINES]: (state, _tx, [w, d, o]) => ({
    rows: where(state, 'order_line', (r) => r.warehouse_id === w && r.district_id === d &&
      r.order_id === o),
  }),
  [S.DELIVERY_OLDEST_NEW_ORDER_FOR_UPDATE]: (state, _tx, [w, d]) => ({
    rows: arraySort(where(state, 'new_order', (r) => r.warehouse_id === w &&
      r.district_id === d), (a, b) => a.order_id - b.order_id).slice(0, 1),
  }),
  [S.DELIVERY_DELETE_NEW_ORDER]: (state, tx, [w, d, o]) => {
    const rows = rowsOf(state, 'new_order');
    const row = arrayFind(rows, (r) => r.warehouse_id === w && r.district_id === d &&
      r.order_id === o);
    if (!row) return {rows: [], rowCount: 0};
    rows.splice(arrayIndexOf(rows, row), 1);
    tx?.undo.push(() => rows.push(row));
    return {rows: [], rowCount: 1};
  },
  [S.DELIVERY_ORDER_FOR_UPDATE]: (state, _tx, [w, d, o]) => ({
    rows: arrayMap(where(state, 'orders', (r) => r.warehouse_id === w &&
      r.district_id === d && r.order_id === o), (r) => ({customer_id: r.customer_id})),
  }),
  [S.DELIVERY_SET_CARRIER]: (state, tx, [carrier, w, d, o]) => update(tx,
    where(state, 'orders', (r) => r.warehouse_id === w && r.district_id === d &&
      r.order_id === o), (r) => {
      r.carrier_id = carrier;
    }),
  [S.DELIVERY_LINES_FOR_UPDATE]: (state, _tx, [w, d, o]) => ({
    rows: arrayMap(where(state, 'order_line', (r) => r.warehouse_id === w &&
      r.district_id === d && r.order_id === o), (r) => ({amount_cents: r.amount_cents})),
  }),
  [S.DELIVERY_MARK_LINES]: (state, tx, [w, d, o]) => update(tx,
    where(state, 'order_line', (r) => r.warehouse_id === w && r.district_id === d &&
      r.order_id === o), (r) => {
      r.delivered = 1;
    }),
  [S.DELIVERY_CUSTOMER_UPDATE]: (state, tx, [amount, w, d, c]) => update(tx,
    where(state, 'customer', (r) => r.warehouse_id === w && r.district_id === d &&
      r.customer_id === c), (r) => {
      r.balance_cents += amount;
      r.delivery_count += 1;
    }),
  [S.STOCK_LEVEL_DISTRICT]: (state, _tx, [w, d]) => ({
    rows: arrayMap(where(state, 'district', (r) => r.warehouse_id === w && r.district_id === d),
      (r) => ({next_order_id: r.next_order_id})),
  }),
  [S.STOCK_LEVEL_COUNT]: (state, _tx, [w, w2, d, first, next, threshold]) => {
    const items = new Set(arrayMap(where(state, 'order_line', (r) => r.warehouse_id === w2 &&
      r.district_id === d && r.order_id >= first && r.order_id < next), (r) => r.item_id));
    const low = arrayFilter([...items], (item) => arrayFind(rowsOf(state, 'stock'),
      (s) => s.warehouse_id === w && s.item_id === item && s.quantity < threshold));
    return {rows: [{low_stock: low.length}]};
  },
});

function corrupt(statementId, result) {
  if (WRITE_STATEMENTS.has(statementId)) return {...result, rowCount: WRONG_AFFECTED_ROWS};
  return {...result, rows: arrayMap(result.rows, (row) => Object.fromEntries(
    arrayMap(Object.entries(row), ([key]) => [key, WRONG_INTEGER])))};
}

function applyFault(state, fault, statementId, result, dialect) {
  if (!state.armed) return result;
  switch (fault) {
  case FAULT.SILENT:
    return new Promise(() => {});
  case FAULT.ERROR_ENVELOPE:
    throw productError(dialect);
  case FAULT.ZERO_AFFECTED:
    return WRITE_STATEMENTS.has(statementId) ? {...result, rowCount: 0} : result;
  case FAULT.MISSING_ROW:
    return WRITE_STATEMENTS.has(statementId) ? result : {...result, rows: []};
  case FAULT.WRONG_VALUE:
    return corrupt(statementId, result);
  default:
    return result;
  }
}

const SNAPSHOT_PATTERN = /^SELECT ([a-z_, ]+) FROM ([a-z_]+) ORDER BY ([a-z_, ]+?)(?: ASC)?$/u;
const COUNT_PATTERN = /^SELECT COUNT\(\*\) AS row_count FROM ([a-z_]+)$/u;
const INSERT_BATCH_PATTERN = /^INSERT INTO ([a-z_]+) \(([a-z_, ]+)\) VALUES /u;

function snapshotRows(state, sql) {
  const [, columnText, table, orderText] = SNAPSHOT_PATTERN.exec(sql);
  const columns = stringSplit(columnText, ', ');
  const order = stringSplit(orderText, ', ');
  const rows = arraySort([...rowsOf(state, table)], (a, b) => {
    for (const column of order) {
      if (a[column] < b[column]) return -1;
      if (a[column] > b[column]) return 1;
    }
    return 0;
  });
  if (table === 'history') {
    state.historySnapshots += 1;
    if (state.historySnapshots === ARM_AFTER_HISTORY_SNAPSHOTS) state.armed = true;
  }
  return arrayMap(rows, (row) => Object.fromEntries(arrayMap(columns,
    (column) => [column, row[column]])));
}

function loadBatch(state, sql, parameters) {
  const [, table, columnText] = INSERT_BATCH_PATTERN.exec(sql);
  const columns = arrayMap(stringSplit(columnText, ','), (c) => stringTrim(c));
  for (let offset = 0; offset < parameters.length; offset += columns.length) {
    rowsOf(state, table).push(Object.fromEntries(arrayMap(columns,
      (column, index) => [column, parameters[offset + index]])));
  }
  return {rows: [], rowCount: parameters.length / columns.length};
}

function provisioningPollError(fault) {
  if (fault === FAULT.PROVISIONING_OTHER_INTERNAL_ERROR) {
    return Object.assign(new Error('executor invariant broken'), {code: 'XX000',
      severity: 'ERROR'});
  }
  return Object.assign(new Error('Distributed operation failed due to participant failures'), {
    code: 'XX000',
    severity: 'ERROR',
    detail: JSON.stringify({participantFailuresOmittedCount: 0, firstFailedParticipant: {
      partitionId: 'tbl-fixture-p1', participantNodeId: null,
      error: 'Partition service not found', failedTable: PROVISIONING_TABLE}}),
  });
}

function renderIntegers(result, fault, armed) {
  const textual = fault === FAULT.INTEGER_TEXT ||
    (fault === FAULT.NONCANONICAL_INTEGER_TEXT && armed);
  if (!textual || !Array.isArray(result.rows)) return result;
  const render = fault === FAULT.INTEGER_TEXT ? (n) => String(n) : (n) => `${n}.0`;
  return {...result, rows: arrayMap(result.rows, (row) => Object.fromEntries(
    arrayMap(Object.entries(row), ([key, value]) =>
      [key, typeof value === 'number' ? render(value) : value])))};
}

// The fake's schema provisioning (lab 2026-11-01, D29): under a provisioning
// fault, CREATE TABLE of the provisioning table answers 55P03 with a retry
// hint, and the table's count polls answer the fault's error until
// UNROUTABLE_POLLS polls have passed.
const PROVISIONING_FAULTS = Object.freeze([FAULT.PROVISIONING_UNROUTABLE,
  FAULT.PROVISIONING_OTHER_INTERNAL_ERROR]);

function createTable(state, table) {
  rowsOf(state, table);
  if (table === PROVISIONING_TABLE && arrayIncludes(PROVISIONING_FAULTS, state.fault)) {
    state.provisioningPolls = 0;
    throw Object.assign(new Error('Schema provisioning remains active'), {
      code: '55P03', severity: 'ERROR',
      detail: JSON.stringify({job_id: 'schema-job-fixture',
        retry_after_ms: PROVISIONING_RETRY_HINT_MS}),
    });
  }
  return {rows: [], rowCount: 0};
}

function countTable(state, table) {
  if (!state.tables.has(table)) throw new Error(`Table not found: ${table}`);
  if (table === PROVISIONING_TABLE && state.provisioningPolls !== undefined &&
      state.provisioningPolls < UNROUTABLE_POLLS) {
    state.provisioningPolls += 1;
    throw provisioningPollError(state.fault);
  }
  return {rows: [{row_count: rowsOf(state, table).length}]};
}

function insertBatch(state, sql, parameters) {
  if (state.fault === FAULT.LOAD_LOCK_NOT_AVAILABLE) {
    throw Object.assign(new Error('Schema provisioning remains active'),
      {code: '55P03', severity: 'ERROR'});
  }
  return loadBatch(state, sql, parameters);
}

function handleIndexStatement(state, sql) {
  const createdIndex =
    /^CREATE INDEX(?: IF NOT EXISTS)? ([a-z0-9_]+) ON ([a-z0-9_]+) \(([^)]+)\)$/u.exec(sql);
  if (createdIndex) {
    const [, indexName, tableName, colText] = createdIndex;
    const cols = arrayMap(stringSplit(colText, ','), (c) => stringTrim(c));
    state.indexes.set(indexName, {
      index_name: indexName,
      table_name: tableName,
      column_names: JSON.stringify(cols),
      state: 'READY',
      indexdef: `CREATE INDEX ${indexName} ON public.${tableName} USING btree (${cols.join(', ')})`,
    });
    return {rows: [], rowCount: 0};
  }
  const indexCatalog =
    /^SELECT index_name, table_name, column_names, state FROM indices WHERE table_name = '([a-z0-9_]+)'$/u
      .exec(sql);
  if (indexCatalog) {
    const rows = arrayFilter([...state.indexes.values()],
      (entry) => entry.table_name === indexCatalog[1]);
    return {rows, rowCount: rows.length};
  }
  const pgIndexCatalog =
    /^SELECT indexname, tablename, indexdef FROM pg_indexes WHERE tablename = '([a-z0-9_]+)' AND indexname = '([a-z0-9_]+)'$/u
      .exec(sql);
  if (pgIndexCatalog) {
    const entry = state.indexes.get(pgIndexCatalog[2]);
    const rows = entry && entry.table_name === pgIndexCatalog[1] ?
      [{indexname: entry.index_name, tablename: entry.table_name, indexdef: entry.indexdef}] : [];
    return {rows, rowCount: rows.length};
  }
  return null;
}

function handleTableMaintenance(state, sql) {
  const truncated = /^TRUNCATE TABLE ([a-z_]+)$/u.exec(sql);
  if (truncated) {
    state.tables.set(truncated[1], []);
    return {rows: [], rowCount: 0};
  }
  const dropped = /^DROP TABLE(?: IF EXISTS)? ([a-z_]+)$/u.exec(sql);
  if (dropped) {
    state.tables.delete(dropped[1]);
    return {rows: [], rowCount: 0};
  }
  const schemaProbe = /^SELECT ([a-z_, ]+) FROM ([a-z_]+) LIMIT 1$/u.exec(sql);
  if (schemaProbe) {
    if (!state.tables.has(schemaProbe[2])) throw new Error(`Table not found: ${schemaProbe[2]}`);
    return {rows: rowsOf(state, schemaProbe[2]).slice(0, 1), rowCount: 0};
  }
  if (/^(CREATE INDEX|DROP |CREATE DATABASE|USE )/u.test(sql)) return {rows: [], rowCount: 0};
  return null;
}

function aggregateScenarioBTableRows(state, table, idCol, entityId, flagCol) {
  const matching = arrayFilter(rowsOf(state, table), (r) => r[idCol] === entityId);
  let bytesScanned = 0;
  let sumAmountCents = 0;
  let sumRiskPoints = 0;
  let flaggedCount = 0;
  let crossEntityAlertCount = 0;
  for (const r of matching) {
    bytesScanned += Number(r.byte_size || 0);
    sumAmountCents += Number(r.amount_cents || 0);
    sumRiskPoints += Number(r.risk_points || 0);
    if (Number(r[flagCol] || 0) > 0) flaggedCount += 1;
    if (Number(r.cross_entity_alert || 0) > 0) crossEntityAlertCount += 1;
  }
  return {
    rows_scanned: matching.length,
    bytes_scanned: bytesScanned,
    sum_amount_cents: sumAmountCents,
    sum_risk_points: sumRiskPoints,
    flagged_count: flaggedCount,
    cross_entity_alert_count: crossEntityAlertCount,
  };
}

function toPlpgsqlStageObject(stageName, entityId, agg) {
  return {
    stageName,
    entityId,
    rowsScanned: agg.rows_scanned,
    bytesScanned: agg.bytes_scanned,
    sumAmountCents: agg.sum_amount_cents,
    sumRiskPoints: agg.sum_risk_points,
    flaggedCount: agg.flagged_count,
    crossEntityAlertCount: agg.cross_entity_alert_count,
  };
}

function handleScenarioBPlpgsqlInvoke(state, rawSql, parameters) {
  state.statements.push(rawSql);
  const [reqId, accId, merId, devId, relId] = parameters;
  const acc = aggregateScenarioBTableRows(state, 'account_events', 'account_id', accId, 'flagged');
  const accScore = acc.sum_risk_points + acc.flagged_count * 25;
  const stages = [toPlpgsqlStageObject('account', accId, acc)];
  let actualGraphShape;
  if (accScore < 1000) {
    actualGraphShape = 'local-only';
  } else if (accScore >= 5000 && acc.cross_entity_alert_count > 0) {
    actualGraphShape = 'fan-out';
    const mer = aggregateScenarioBTableRows(
      state, 'merchant_events', 'merchant_id', merId, 'chargeback_flag',
    );
    const dev = aggregateScenarioBTableRows(
      state, 'device_events', 'device_id', devId, 'failed_auth_count',
    );
    const rel = aggregateScenarioBTableRows(
      state, 'related_account_events', 'related_account_id', relId, 'flagged',
    );
    stages.push(
      toPlpgsqlStageObject('merchant', merId, mer),
      toPlpgsqlStageObject('device', devId, dev),
      toPlpgsqlStageObject('related-account', relId, rel),
    );
  } else {
    const mer = aggregateScenarioBTableRows(
      state, 'merchant_events', 'merchant_id', merId, 'chargeback_flag',
    );
    stages.push(toPlpgsqlStageObject('merchant', merId, mer));
    const merScore = mer.sum_risk_points + mer.flagged_count * 25;
    if (merScore >= 2000) {
      actualGraphShape = 'sequential';
      const dev = aggregateScenarioBTableRows(
        state, 'device_events', 'device_id', devId, 'failed_auth_count',
      );
      stages.push(toPlpgsqlStageObject('device', devId, dev));
    } else {
      actualGraphShape = 'one-remote-stage';
    }
  }
  return {
    rows: [{decision_json: {requestId: reqId, actualGraphShape, stages}}],
    rowCount: 1,
  };
}

const SCENARIO_B_PUSHDOWN_TABLES = Object.freeze({
  account_events: ['account_id', 'flagged'],
  merchant_events: ['merchant_id', 'chargeback_flag'],
  device_events: ['device_id', 'failed_auth_count'],
  related_account_events: ['related_account_id', 'flagged'],
});

const SCENARIO_B_V2_STAGE_TABLES = Object.freeze({
  'account': Object.freeze({idCol: 'account_id', table: 'account_events'}),
  'device': Object.freeze({idCol: 'device_id', table: 'device_events'}),
  'merchant': Object.freeze({idCol: 'merchant_id', table: 'merchant_events'}),
  'related-account': Object.freeze({idCol: 'related_account_id', table: 'related_account_events'}),
});

const SCENARIO_B_BATCHED_SELECT_PATTERN =
  /^SELECT ([a-z_, ]+) FROM (account_events|merchant_events|device_events|related_account_events) WHERE ([a-z_]+) IN \((?:\?(?:, \?)*)\) ORDER BY ([a-z_]+) ASC, event_id ASC$/u;

const STREAMING_KEYSET_READBACK_PATTERN =
  /^SELECT ([a-z_, ]+) FROM ([a-z_]+)(?: WHERE (.+))? ORDER BY ([a-z_]+)(?: COLLATE "C")? ASC(?:, ([a-z_]+)(?: COLLATE "C")? ASC)? LIMIT (\d+)$/u;

const KEYSET_WHERE_SINGLE_PK = /^([a-z_]+)(?: COLLATE "C")? > \?(?: COLLATE "C")?$/u;
const KEYSET_WHERE_PG_PAIR_PK =
  /^\(([a-z_]+) COLLATE "C", ([a-z_]+) COLLATE "C"\) > \(\? COLLATE "C", \? COLLATE "C"\)$/u;
const KEYSET_WHERE_BINARY_PAIR_PK =
  /^\(([a-z_]+) > \?\) OR \(([a-z_]+) = \? AND ([a-z_]+) > \?\)$/u;

function compareLexAsc(left, right) {
  return left < right ? -1 : (left > right ? 1 : 0);
}

function projectColumns(rows, cols) {
  return arrayMap(rows, (r) => Object.fromEntries(arrayMap(cols, (c) => [c, r[c]])));
}

async function handleScenarioBV2PlpgsqlInvoke(state, rawSql, parameters) {
  state.statements.push(rawSql);
  const [
    requestId, accountId, amountCents, maxDepth, maxChildCallsPerStage,
    maxTotalChildCalls, timeCutoffSec,
  ] = parameters;
  const {decision} = await executeDynamicInvestigationWorkflow({
    profileConfig: {
      maxChildCallsPerStage: Number(maxChildCallsPerStage),
      maxInvestigationDepth: Number(maxDepth),
      maxTotalChildCalls: Number(maxTotalChildCalls),
      timeCutoffEpochSeconds: Number(timeCutoffSec),
    },
    readStageWithLinks: async (stageName, entityId, _slotIndex, cutoffSec) => {
      const spec = SCENARIO_B_V2_STAGE_TABLES[stageName];
      if (!spec) throw new Error(`Unknown Scenario B stage: ${stageName}`);
      const matching = arraySort(
        [...where(state, spec.table, (r) => r[spec.idCol] === entityId)],
        (a, b) => compareLexAsc(a.event_id, b.event_id),
      );
      const reduced = verifyAndAggregateV2StageRows(stageName, entityId, matching, cutoffSec);
      return {discoveredLinks: reduced.discoveredLinks, stage: reduced.stage};
    },
    request: {accountId, amountCents: Number(amountCents), requestId},
  });
  return {rows: [{decision_json: JSON.parse(JSON.stringify(decision))}], rowCount: 1};
}

function handleScenarioBBatchedSelect(state, normalized, rawSql, parameters) {
  const match = SCENARIO_B_BATCHED_SELECT_PATTERN.exec(normalized);
  if (!match) return null;
  const [, colText, table, entityCol, orderCol] = match;
  if (entityCol !== orderCol) return null;
  state.statements.push(rawSql);
  const cols = arrayMap(stringSplit(colText, ','), (c) => stringTrim(c));
  const entitySet = new Set(parameters);
  const matching = arraySort(
    [...where(state, table, (r) => entitySet.has(r[entityCol]))],
    (a, b) => {
      const cmp = compareLexAsc(a[entityCol], b[entityCol]);
      return cmp !== 0 ? cmp : compareLexAsc(a.event_id, b.event_id);
    },
  );
  const projected = projectColumns(matching, cols);
  return {rows: projected, rowCount: projected.length};
}

function paramText(parameters, index) {
  return String(parameters[index] ?? '');
}

function parseSinglePkKeysetCursor(whereClause, pk1, parameters) {
  const single = KEYSET_WHERE_SINGLE_PK.exec(whereClause);
  if (!single || single[1] !== pk1) return {cursor: null, valid: false};
  return {cursor: [paramText(parameters, 0)], valid: true};
}

function parsePairPkKeysetCursor(whereClause, pk1, pk2, parameters) {
  const pgPair = KEYSET_WHERE_PG_PAIR_PK.exec(whereClause);
  if (pgPair && pgPair[1] === pk1 && pgPair[2] === pk2) {
    return {cursor: [paramText(parameters, 0), paramText(parameters, 1)], valid: true};
  }
  const binPair = KEYSET_WHERE_BINARY_PAIR_PK.exec(whereClause);
  if (binPair && binPair[1] === pk1 && binPair[2] === pk1 && binPair[3] === pk2) {
    return {cursor: [paramText(parameters, 0), paramText(parameters, 2)], valid: true};
  }
  return {cursor: null, valid: false};
}

function parseKeysetWhereCursor(whereClause, pk1, pk2, parameters) {
  if (!whereClause) return {cursor: null, valid: true};
  return pk2 ?
    parsePairPkKeysetCursor(whereClause, pk1, pk2, parameters) :
    parseSinglePkKeysetCursor(whereClause, pk1, parameters);
}

function rowAfterKeysetCursor(row, pk1, pk2, cursor) {
  if (!cursor) return true;
  const cmp1 = compareLexAsc(String(row[pk1] ?? ''), cursor[0]);
  if (!pk2) return cmp1 > 0;
  return cmp1 > 0 || (cmp1 === 0 && compareLexAsc(String(row[pk2] ?? ''), cursor[1]) > 0);
}

function handleStreamingKeysetReadback(state, normalized, parameters) {
  const match = STREAMING_KEYSET_READBACK_PATTERN.exec(normalized);
  if (!match) return null;
  const [, colText, table, whereClause, pk1, pk2, limitText] = match;
  const {cursor, valid} = parseKeysetWhereCursor(whereClause, pk1, pk2, parameters);
  if (!valid) return null;
  const cols = arrayMap(stringSplit(colText, ','), (c) => stringTrim(c));
  const filtered = where(state, table, (r) => rowAfterKeysetCursor(r, pk1, pk2, cursor));
  const sorted = arraySort([...filtered], (a, b) => {
    const cmp1 = compareLexAsc(String(a[pk1] ?? ''), String(b[pk1] ?? ''));
    return cmp1 !== 0 || !pk2 ? cmp1 : compareLexAsc(String(a[pk2] ?? ''), String(b[pk2] ?? ''));
  });
  const sliced = sorted.slice(0, Number(limitText));
  const projected = projectColumns(sliced, cols);
  return {rows: projected, rowCount: projected.length};
}

function handleScenarioBStageRowsSelect(state, normalized, rawSql, parameters) {
  const stageRowsSelect =
    /^SELECT event_id, ([a-z_, ]+) FROM (account_events|merchant_events|device_events|related_account_events) WHERE ([a-z_]+) = \? ORDER BY event_id ASC$/u
      .exec(normalized);
  if (!stageRowsSelect) return null;
  state.statements.push(rawSql);
  const [, restCols, table, idCol] = stageRowsSelect;
  const cols = ['event_id', ...arrayMap(stringSplit(restCols, ','), (c) => stringTrim(c))];
  const matching = arraySort(
    [...where(state, table, (r) => r[idCol] === parameters[0])],
    (a, b) => compareLexAsc(a.event_id, b.event_id),
  );
  const projected = projectColumns(matching, cols);
  return {rows: projected, rowCount: projected.length};
}

function handleScenarioBStatement(state, normalized, rawSql, parameters) {
  if (/^CREATE OR REPLACE FUNCTION scenario_b_(?:v2_)?evaluate_risk_decision/u.test(normalized) ||
      /^SELECT create_distributed_(?:table|function)\(/u.test(normalized)) {
    return {rows: [], rowCount: 0};
  }
  if (/^SELECT pg_current_wal_lsn\(\) AS lsn$/iu.test(normalized)) {
    return {rows: [{lsn: '0/16B3748'}], rowCount: 1};
  }
  if (/^SELECT scenario_b_v2_evaluate_risk_decision\(/u.test(normalized)) {
    return handleScenarioBV2PlpgsqlInvoke(state, rawSql, parameters);
  }
  if (/^SELECT scenario_b_evaluate_risk_decision\(/u.test(normalized)) {
    return handleScenarioBPlpgsqlInvoke(state, rawSql, parameters);
  }
  const batched = handleScenarioBBatchedSelect(state, normalized, rawSql, parameters);
  if (batched) return batched;
  const stageRows = handleScenarioBStageRowsSelect(state, normalized, rawSql, parameters);
  if (stageRows) return stageRows;
  const keyset = handleStreamingKeysetReadback(state, normalized, parameters);
  if (keyset) return keyset;
  const pushdown = /FROM (account_events|merchant_events|device_events|related_account_events) WHERE ([a-z_]+) = \?$/u
    .exec(normalized);
  if (pushdown) {
    state.statements.push(rawSql);
    const [idCol, flagCol] = SCENARIO_B_PUSHDOWN_TABLES[pushdown[1]];
    const agg = aggregateScenarioBTableRows(state, pushdown[1], idCol, parameters[0], flagCol);
    return {rows: [agg], rowCount: 1};
  }
  return null;
}

// Statements outside the canonical set: schema, load, snapshot, admin.
function administrative(state, sql, parameters, rawSql = sql) {
  const scenarioBResult = handleScenarioBStatement(state, sql, rawSql, parameters);
  if (scenarioBResult) return scenarioBResult;
  if (SNAPSHOT_PATTERN.test(sql)) return {rows: snapshotRows(state, sql)};
  const count = COUNT_PATTERN.exec(sql);
  if (count) return countTable(state, count[1]);
  if (INSERT_BATCH_PATTERN.test(sql)) return insertBatch(state, sql, parameters);
  const created = /^CREATE TABLE(?: IF NOT EXISTS)? ([a-z_]+)/u.exec(sql);
  if (created) return createTable(state, created[1]);
  const indexResult = handleIndexStatement(state, sql);
  if (indexResult) return indexResult;
  if (/^SELECT CONNECTION_ID\(\)/u.test(sql)) return {rows: [{connection_id: state.connections}]};
  const maintenanceResult = handleTableMaintenance(state, sql);
  if (maintenanceResult) return maintenanceResult;
  throw new Error(`fake product does not know statement: ${sql}`);
}

// Transactions are serialized by one product-wide lock held from BEGIN to
// COMMIT/ROLLBACK or connection loss, so the fake has no anomalies of its own.
async function acquireTransactionLock(state, session) {
  while (state.lockHolder) await state.lockReleased;
  state.lockHolder = session;
  state.lockReleased = new Promise((resolve) => {
    state.releaseLock = resolve;
  });
}

function releaseTransactionLock(state, session) {
  if (state.lockHolder !== session) return;
  state.lockHolder = null;
  state.releaseLock();
}

function breakSession(state, session) {
  session.broken = true;
  if (session.tx) {
    for (const undo of [...session.tx.undo].reverse()) undo();
    session.tx = null;
  }
  releaseTransactionLock(state, session);
}

function isWorkloadStatement(word, sql) {
  return TRANSACTION_WORDS.has(word) || STATEMENT_BY_SQL.has(normalizeSql(sql));
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// The removed product refuses the first workload statement of the measured
// window and everything after it.
async function admitStatement(state, fault, session, workload, responseDelayMs) {
  if (session.broken) throw systemError('ECONNRESET', 'read');
  if (state.armed && fault === FAULT.PRODUCT_REMOVED && workload) state.removed = true;
  if (state.removed) {
    breakSession(state, session);
    throw systemError('ECONNRESET', 'read');
  }
  if (workload && responseDelayMs > 0) await delay(responseDelayMs);
}

async function transactionControl(state, fault, session, word) {
  if (word === 'BEGIN') {
    await acquireTransactionLock(state, session);
    session.tx = {undo: []};
    return {rows: [], rowCount: 0};
  }
  if (word === 'ROLLBACK') {
    for (const undo of [...(session.tx?.undo || [])].reverse()) undo();
    session.tx = null;
    releaseTransactionLock(state, session);
    return {rows: [], rowCount: 0};
  }
  session.tx = null;
  releaseTransactionLock(state, session);
  if (state.armed && fault === FAULT.COMMIT_ACK_LOST) {
    session.broken = true;
    throw systemError('ECONNRESET', 'read');
  }
  return {rows: [], rowCount: 0};
}

function createSession(state, fault, dialect, responseDelayMs) {
  state.connections += 1;
  const session = {tx: null, broken: false, serverConnectionId: state.connections};
  return {
    session,
    breakSession: () => breakSession(state, session),
    async run(sql, parameters = []) {
      const word = stringToUpperCase(stringTrim(sql));
      await admitStatement(state, fault, session, isWorkloadStatement(word, sql),
        responseDelayMs);
      if (TRANSACTION_WORDS.has(word)) return transactionControl(state, fault, session, word);
      const normalized = normalizeSql(sql);
      const statementId = STATEMENT_BY_SQL.get(normalized);
      if (!statementId) {
        return renderIntegers(await administrative(state, normalized, parameters, sql),
          fault, state.armed);
      }
      state.statements.push(sql);
      const result = HANDLERS[statementId](state, session.tx, parameters);
      return renderIntegers(await applyFault(state, fault, statementId, {rows: [], ...result},
        dialect), fault, state.armed);
    },
  };
}

const FAKE_PRODUCT_PROVENANCE = 'fake-oltp-product-fixture';

function stampFakeDriverProvenance(target) {
  Object.defineProperties(target, {
    driverProvenance: {
      configurable: false,
      enumerable: false,
      value: FAKE_PRODUCT_PROVENANCE,
      writable: false,
    },
    isFakeProductDriver: {
      configurable: false,
      enumerable: false,
      value: true,
      writable: false,
    },
  });
  return target;
}

function normalizeLrangeSlice(list, start, stop) {
  const len = list.length;
  if (len === 0) return [];
  const normStart = start < 0 ? Math.max(0, len + start) : start;
  const normStop = stop < 0 ? len + stop : Math.min(len - 1, stop);
  if (normStart > normStop || normStart >= len) return [];
  return list.slice(normStart, normStop + 1);
}

const VALKEY_COMMAND_HANDLERS = Object.freeze({
  PING: (_store, args) => (args[1] !== undefined ? String(args[1]) : 'PONG'),
  QUIT: () => 'OK',
  FLUSHDB: (store) => {
    store.valkeyKv.clear();
    store.valkeyLists.clear();
    return 'OK';
  },
  FLUSHALL: (store) => {
    store.valkeyKv.clear();
    store.valkeyLists.clear();
    return 'OK';
  },
  RPUSH: (store, args) => {
    const key = String(args[1]);
    let list = store.valkeyLists.get(key);
    if (!list) {
      list = [];
      store.valkeyLists.set(key, list);
    }
    for (let i = 2; i < args.length; i += 1) list.push(String(args[i]));
    return list.length;
  },
  LRANGE: (store, args) => {
    const list = store.valkeyLists.get(String(args[1])) || [];
    return normalizeLrangeSlice(list, Number(args[2] ?? 0), Number(args[3] ?? -1));
  },
  SET: (store, args) => {
    store.valkeyKv.set(String(args[1]), String(args[2] ?? ''));
    return 'OK';
  },
  GET: (store, args) => {
    const val = store.valkeyKv.get(String(args[1]));
    return val === undefined ? null : val;
  },
  DEL: (store, args) => {
    let removed = 0;
    for (let i = 1; i < args.length; i += 1) {
      const k = String(args[i]);
      if (store.valkeyKv.delete(k) || store.valkeyLists.delete(k)) removed += 1;
    }
    return removed;
  },
  DBSIZE: (store) => new Set([...store.valkeyKv.keys(), ...store.valkeyLists.keys()]).size,
});

function executeValkeyStoreCommand(store, args) {
  const cmd = stringToUpperCase(String(args[0] || ''));
  store.valkeyCommands.push(arrayMap(args, String));
  const handler = VALKEY_COMMAND_HANDLERS[cmd];
  if (!handler) {
    throw new Error(`ERR unknown command '${cmd}'`);
  }
  return handler(store, args);
}

function encodeResp2Reply(value) {
  if (value === null || value === undefined) return Buffer.from('$-1\r\n', 'utf8');
  if (typeof value === 'number') return Buffer.from(`:${Math.trunc(value)}\r\n`, 'utf8');
  if (Array.isArray(value)) {
    const parts = [Buffer.from(`*${value.length}\r\n`, 'utf8')];
    for (const item of value) parts.push(encodeResp2Reply(item));
    return Buffer.concat(parts);
  }
  const str = String(value);
  if (str === 'OK' || str === 'PONG') return Buffer.from(`+${str}\r\n`, 'utf8');
  const body = Buffer.from(str, 'utf8');
  return Buffer.concat([
    Buffer.from(`$${body.byteLength}\r\n`, 'utf8'),
    body,
    Buffer.from('\r\n', 'utf8'),
  ]);
}

async function startLocalResp2ValkeyServer() {
  const store = {
    valkeyCommands: [],
    valkeyKv: new Map(),
    valkeyLists: new Map(),
  };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let rx = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      rx = rx.length === 0 ? chunk : Buffer.concat([rx, chunk]);
      let offset = 0;
      while (offset < rx.length) {
        const frame = parseResp2Frame(rx, offset);
        if (!frame) break;
        offset = frame.nextOffset;
        const args = Array.isArray(frame.value) ? frame.value : [frame.value];
        try {
          const reply = executeValkeyStoreCommand(store, args);
          socket.write(encodeResp2Reply(reply));
          if (stringToUpperCase(String(args[0] || '')) === 'QUIT') {
            socket.end();
          }
        } catch (err) {
          socket.write(Buffer.from(`-${err.message}\r\n`, 'utf8'));
        }
      }
      if (offset > 0) rx = rx.subarray(offset);
    });
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  return {
    host: '127.0.0.1',
    port: addr.port,
    store,
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function createFakeOltpProduct(fault = FAULT.NONE, options = {}) {
  const responseDelayMs = options.responseDelayMs ?? 0;
  if (!Number.isFinite(responseDelayMs) || responseDelayMs < 0) {
    throw new Error('fake product responseDelayMs must be a finite non-negative number');
  }
  const state = createState();
  state.fault = fault;
  const connect = () => {
    if (fault === FAULT.NEVER_OPEN || state.removed) throw systemError('ECONNREFUSED', 'connect');
  };
  const createPgClient = stampFakeDriverProvenance(() => {
    let handle = null;
    return stampFakeDriverProvenance({
      processID: null,
      connection: stampFakeDriverProvenance({stream: {destroy() {
        state.destroyed += 1;
        if (handle) handle.breakSession();
      }}}),
      async connect() {
        connect();
        handle = createSession(state, fault, 'pg', responseDelayMs);
        this.processID = handle.session.serverConnectionId;
      },
      async query(sql, parameters) {
        const result = await handle.run(sql, parameters);
        return stampFakeDriverProvenance({
          rowCount: result.rows.length,
          ...result,
          command: stringToUpperCase(STATEMENT_VERB.exec(sql)[1]),
        });
      },
      async end() {},
    });
  });

  const createMysqlConnection = stampFakeDriverProvenance(async () => {
    connect();
    const handle = createSession(state, fault, 'mysql', responseDelayMs);
    const answer = async (sql, parameters) => {
      const result = await handle.run(sql, parameters);
      return stringStartsWith(stringToUpperCase(stringTrim(sql)), 'SELECT') ?
        stampFakeDriverProvenance([result.rows, []]) :
        stampFakeDriverProvenance([stampFakeDriverProvenance({affectedRows: result.rowCount}), []]);
    };
    return stampFakeDriverProvenance({
      threadId: handle.session.serverConnectionId,
      beginTransaction: () => handle.run('BEGIN'),
      commit: () => handle.run('COMMIT'),
      rollback: () => handle.run('ROLLBACK'),
      execute: answer,
      query: answer,
      async end() {},
      destroy() {
        state.destroyed += 1;
        handle.breakSession();
      },
    });
  });

  const createValkeyClient = stampFakeDriverProvenance(() => {
    state.connections += 1;
    const connectionId = state.connections;
    const sendCommand = async (args) => {
      connect();
      if (responseDelayMs > 0) await delay(responseDelayMs);
      return executeValkeyStoreCommand(state, args);
    };
    return stampFakeDriverProvenance({
      connectionId,
      async connect() {
        connect();
      },
      sendCommand,
      command: (...args) => sendCommand(args),
      ping: () => sendCommand(['PING']),
      flushdb: () => sendCommand(['FLUSHDB']),
      rpush: (key, ...vals) => sendCommand(['RPUSH', key, ...vals]),
      lrange: (key, start = 0, stop = -1) =>
        sendCommand(['LRANGE', key, String(start), String(stop)]),
      set: (key, val) => sendCommand(['SET', key, String(val)]),
      get: (key) => sendCommand(['GET', key]),
      del: (...keys) => sendCommand(['DEL', ...keys]),
      dbsize: () => sendCommand(['DBSIZE']),
      async quit() {},
      async end() {},
      destroy() {
        state.destroyed += 1;
      },
    });
  });

  return stampFakeDriverProvenance({
    state,
    createPgClient,
    createMysqlConnection,
    createValkeyClient,
  });
}

export {
  FAULT as FAKE_PRODUCT_FAULT,
  createFakeOltpProduct,
  startLocalResp2ValkeyServer,
};
