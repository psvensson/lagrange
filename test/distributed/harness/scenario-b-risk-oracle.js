import {createHash} from 'node:crypto';
import {
  ensureLagrangeScenarioBTable,
  insertBatchedScenarioBRows,
} from '../../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';
import {OLTP_DATASET_VERIFICATION_STATUS} from './benchmark-oltp-state-reconciliation.js';
import {benchmarkCanonicalDigest} from './benchmark-operation-outcome.js';
import {SCENARIO_B_TARGET_ID} from './scenario-b-configuration-registry.js';
import {
  SCENARIO_B_WORKLOAD_VERSION,
  STREAMING_TABLE_READBACK_SPECS,
  computeStreamingDatasetDigest,
  computeV2PayloadChecksumBps,
  normalizeRowForStreamingDigest,
} from './scenario-b-dynamic-investigation-dataset.js';
import {
  evaluateScenarioBDynamicInvestigationOracle,
  evaluateScenarioBV3RequestOracle,
  verifyScenarioBDynamicInvestigationResult,
} from './scenario-b-dynamic-investigation-oracle.js';
import {
  SCENARIO_B_CITUS_DISTRIBUTED_FUNCTION_SQL,
  SCENARIO_B_CITUS_DISTRIBUTION_STATEMENTS,
  SCENARIO_B_CITUS_V2_DISTRIBUTED_FUNCTION_SQL,
  SCENARIO_B_DDL_STATEMENTS,
  SCENARIO_B_EVENT_COMPOSITE_INDEX_DDL,
  SCENARIO_B_PLPGSQL_DECISION_FUNCTION_SQL,
  SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL,
  buildScenarioBDdlStatements,
} from '../scenarios/tidb-scenario-b-decision-journey.js';
const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySort = Function.call.bind(Array.prototype.sort);
const arraySlice = Function.call.bind(Array.prototype.slice);
const numberToFixed = Function.call.bind(Number.prototype.toFixed);
const regexpTest = Function.call.bind(RegExp.prototype.test);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringTrim = Function.call.bind(String.prototype.trim);
const objectFreeze = Object.freeze;
const objectKeys = Object.keys;
export const SCENARIO_B_DECISION_OUTCOME = objectFreeze({
  APPROVE: 'APPROVE', REVIEW: 'REVIEW', BLOCK: 'BLOCK',
});
export const SCENARIO_B_MAX_DECISION_BYTES = 1024;
export const FANOUT_CONCURRENCY_WIDTH = 3;
const DEFAULT_TABLE_PARALLEL_CONCURRENCY = 4;
export const VALKEY_META_PRELOAD_MODE_KEY = 'scenario-b:meta:preload_mode';
export const VALKEY_META_SETTLED_COUNT_KEY = 'scenario-b:meta:settled_event_count';
const VALKEY_META_CDC_LSN_KEY = 'scenario-b:meta:cdc_lsn';
const VALKEY_EVENT_KEY_PREFIX = 'scenario-b:events';
const LOGICAL_CDC_SLOT_NAME = 'scenario_b_valkey_cdc';
const LOGICAL_CDC_PLUGIN = 'test_decoding';
const TEST_DECODING_INSERT_PATTERN =
  /^table\s+(?:[A-Za-z0-9_]+\.)?([A-Za-z0-9_]+):\s+INSERT:\s+(.+)$/u;
const TEST_DECODING_COL_PATTERN =
  /([A-Za-z0-9_]+)\[[^\]]+\]:(?:'((?:[^']|'')*)'|([^\s]+))/gu;
export const TABLE_TO_DATASET_KEY = objectFreeze([
  ['accounts', 'accounts'], ['account_events', 'accountEvents'],
  ['merchants', 'merchants'], ['merchant_events', 'merchantEvents'],
  ['devices', 'devices'], ['device_events', 'deviceEvents'],
  ['related_accounts', 'relatedAccounts'], ['related_account_events', 'relatedAccountEvents'],
]);
const COMMON_EVENT_COLS = [
  ['risk_points', 'riskPoints', 'number'], ['payload_checksum', 'payloadChecksum', 'number'],
  ['event_payload', 'eventPayload', 'string'], ['byte_size', 'byteSize', 'number'],
];

const TABLE_READBACK_SPECS = objectFreeze([
  objectFreeze({sqlTable: 'accounts', dsKey: 'accounts', pkCol: 'account_id',
    columns: objectFreeze([['account_id', 'accountId', 'string'], ['related_account_id', 'relatedAccountId', 'string']])}),
  objectFreeze({sqlTable: 'account_events', dsKey: 'accountEvents', pkCol: 'event_id',
    columns: objectFreeze([['event_id', 'eventId', 'string'], ['account_id', 'accountId', 'string'],
      ['amount_cents', 'amountCents', 'number'], ['flagged', 'flagged', 'number'],
      ['cross_entity_alert', 'crossEntityAlert', 'number'], ...COMMON_EVENT_COLS])}),
  objectFreeze({sqlTable: 'merchants', dsKey: 'merchants', pkCol: 'merchant_id',
    columns: objectFreeze([['merchant_id', 'merchantId', 'string'], ['category_code', 'categoryCode', 'string']])}),
  objectFreeze({sqlTable: 'merchant_events', dsKey: 'merchantEvents', pkCol: 'event_id',
    columns: objectFreeze([['event_id', 'eventId', 'string'], ['merchant_id', 'merchantId', 'string'],
      ['amount_cents', 'amountCents', 'number'], ['chargeback_flag', 'chargebackFlag', 'number'], ...COMMON_EVENT_COLS])}),
  objectFreeze({sqlTable: 'devices', dsKey: 'devices', pkCol: 'device_id',
    columns: objectFreeze([['device_id', 'deviceId', 'string'], ['os_family', 'osFamily', 'string']])}),
  objectFreeze({sqlTable: 'device_events', dsKey: 'deviceEvents', pkCol: 'event_id',
    columns: objectFreeze([['event_id', 'eventId', 'string'], ['device_id', 'deviceId', 'string'],
      ['failed_auth_count', 'failedAuthCount', 'number'], ...COMMON_EVENT_COLS])}),
  objectFreeze({sqlTable: 'related_accounts', dsKey: 'relatedAccounts', pkCol: 'related_account_id',
    columns: objectFreeze([['related_account_id', 'relatedAccountId', 'string'], ['linked_account_id', 'linkedAccountId', 'string']])}),
  objectFreeze({sqlTable: 'related_account_events', dsKey: 'relatedAccountEvents', pkCol: 'event_id',
    columns: objectFreeze([['event_id', 'eventId', 'string'], ['related_account_id', 'relatedAccountId', 'string'],
      ['flagged', 'flagged', 'number'], ...COMMON_EVENT_COLS])}),
]);
const VALKEY_STAGE_SPECS = objectFreeze([
  objectFreeze({stageName: 'account', entityTable: 'accounts', entityPkCol: 'account_id', eventTable: 'account_events', dsEventKey: 'accountEvents', dsEntityIdField: 'accountId'}),
  objectFreeze({stageName: 'merchant', entityTable: 'merchants', entityPkCol: 'merchant_id', eventTable: 'merchant_events', dsEventKey: 'merchantEvents', dsEntityIdField: 'merchantId'}),
  objectFreeze({stageName: 'device', entityTable: 'devices', entityPkCol: 'device_id', eventTable: 'device_events', dsEventKey: 'deviceEvents', dsEntityIdField: 'deviceId'}),
  objectFreeze({stageName: 'related-account', entityTable: 'related_accounts', entityPkCol: 'related_account_id', eventTable: 'related_account_events', dsEventKey: 'relatedAccountEvents', dsEntityIdField: 'relatedAccountId'}),
]);
const SCENARIO_B_STAGE_CONFIG = objectFreeze({
  'account': objectFreeze({tableName: 'accountEvents', idKey: 'accountId'}),
  'merchant': objectFreeze({tableName: 'merchantEvents', idKey: 'merchantId'}),
  'device': objectFreeze({tableName: 'deviceEvents', idKey: 'deviceId'}),
  'related-account': objectFreeze({tableName: 'relatedAccountEvents', idKey: 'relatedAccountId'}),
});
const GRAPH_SHAPES = objectFreeze(['local-only', 'one-remote-stage', 'sequential', 'fan-out']);
export function createTypedError(code, message) {
  return Object.assign(new Error(message), {code});
}
function compareAsc(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}
export function pickRowNumber(row, snakeKey, camelKey) {
  return Number(row[snakeKey] ?? (camelKey ? row[camelKey] : undefined) ?? 0);
}

function pickRowString(row, snakeKey, camelKey, fallback = '') {
  const val = row[snakeKey] ?? (camelKey ? row[camelKey] : undefined);
  return val === undefined || val === null ? fallback : String(val);
}

export function extractRowsArray(queryResult) {
  if (Array.isArray(queryResult?.rows)) return queryResult.rows;
  if (Array.isArray(queryResult)) {
    return Array.isArray(queryResult[0]) ? queryResult[0] : queryResult;
  }
  return [];
}

export function extractFirstRow(queryResult) {
  return extractRowsArray(queryResult)[0] || queryResult || null;
}

export function valkeyEventKey(stageName, entityId) {
  return `${VALKEY_EVENT_KEY_PREFIX}:${stageName}:${entityId}`;
}

function normalizeRowForSpec(row, spec, useCamelCase = false) {
  const out = {};
  for (const [sqlCol, camelCol, type] of spec.columns) {
    const raw = useCamelCase ? (row[camelCol] ?? row[sqlCol]) : (row[sqlCol] ?? row[camelCol]);
    out[sqlCol] = type === 'number' ? Number(raw ?? 0) : String(raw ?? '');
  }
  return out;
}

export function normalizeValkeyEventFromSqlRow(stageName, sqlRow) {
  const common = {
    eventId: pickRowString(sqlRow, 'event_id', 'eventId'),
    riskPoints: pickRowNumber(sqlRow, 'risk_points', 'riskPoints'),
    payloadChecksum: pickRowNumber(sqlRow, 'payload_checksum', 'payloadChecksum'),
    eventPayload: pickRowString(sqlRow, 'event_payload', 'eventPayload'),
    byteSize: pickRowNumber(sqlRow, 'byte_size', 'byteSize'),
  };
  if (stageName === 'account') {
    return {
      ...common, accountId: pickRowString(sqlRow, 'account_id', 'accountId'),
      amountCents: pickRowNumber(sqlRow, 'amount_cents', 'amountCents'),
      flagged: pickRowNumber(sqlRow, 'flagged', null),
      crossEntityAlert: pickRowNumber(sqlRow, 'cross_entity_alert', 'crossEntityAlert'),
    };
  }
  if (stageName === 'merchant') {
    return {
      ...common, merchantId: pickRowString(sqlRow, 'merchant_id', 'merchantId'),
      amountCents: pickRowNumber(sqlRow, 'amount_cents', 'amountCents'),
      chargebackFlag: pickRowNumber(sqlRow, 'chargeback_flag', 'chargebackFlag'),
    };
  }
  if (stageName === 'device') {
    return {
      ...common, deviceId: pickRowString(sqlRow, 'device_id', 'deviceId'),
      failedAuthCount: pickRowNumber(sqlRow, 'failed_auth_count', 'failedAuthCount'),
    };
  }
  return {
    ...common,
    relatedAccountId: pickRowString(sqlRow, 'related_account_id', 'relatedAccountId'),
    flagged: pickRowNumber(sqlRow, 'flagged', null),
  };
}

function buildExpectedValkeyMap(dataset) {
  const byKey = {};
  for (const spec of VALKEY_STAGE_SPECS) {
    for (const r of dataset.tables[spec.dsEventKey] || []) {
      const key = valkeyEventKey(spec.stageName, r[spec.dsEntityIdField]);
      if (!byKey[key]) byKey[key] = [];
      byKey[key].push(normalizeValkeyEventFromSqlRow(spec.stageName, r));
    }
  }
  const sortedOut = {};
  for (const key of Object.keys(byKey).sort()) {
    sortedOut[key] = [...byKey[key]].sort((a, b) => compareAsc(a.eventId, b.eventId));
  }
  return sortedOut;
}

export function computeExpectedDatasetVerification(dataset) {
  if (dataset?.materialized === false) {
    return {
      expectedTableRows: dataset.expectedTableRowCounts || dataset.tableRowCounts,
      expectedLogicalChecksum: null,
      expectedValkeyLogicalChecksum: null,
      streaming: true,
      verificationMethod: 'streaming-incremental-sha256-v3',
    };
  }
  const expectedTableRows = {};
  const expectedTablesContent = {};
  for (const spec of TABLE_READBACK_SPECS) {
    const srcRows = dataset.tables[spec.dsKey] || [];
    expectedTableRows[spec.sqlTable] = srcRows.length;
    const normalized = arrayMap(srcRows, (r) => normalizeRowForSpec(r, spec, true));
    normalized.sort((a, b) => compareAsc(a[spec.pkCol], b[spec.pkCol]));
    expectedTablesContent[spec.sqlTable] = normalized;
  }
  return {
    expectedTableRows: objectFreeze(expectedTableRows),
    expectedLogicalChecksum: benchmarkCanonicalDigest(expectedTablesContent),
    expectedValkeyLogicalChecksum: benchmarkCanonicalDigest(buildExpectedValkeyMap(dataset)),
  };
}

async function readObservedValkeyLogicalChecksum(valkeyClient, observedTablesContent) {
  if (!valkeyClient) return null;
  const byKey = {};
  for (const spec of VALKEY_STAGE_SPECS) {
    for (const parentRow of observedTablesContent[spec.entityTable] || []) {
      const entityId = String(parentRow[spec.entityPkCol]);
      const key = valkeyEventKey(spec.stageName, entityId);
      const rawList = await valkeyClient.lrange(key, 0, -1);
      const parsedList = Array.isArray(rawList) ?
        arrayMap(rawList, (item) => normalizeValkeyEventFromSqlRow(
          spec.stageName, typeof item === 'string' ? JSON.parse(item) : item,
        )) : [];
      parsedList.sort((a, b) => compareAsc(a.eventId, b.eventId));
      if (parsedList.length > 0) byKey[key] = parsedList;
    }
  }
  const sortedOut = {};
  for (const key of Object.keys(byKey).sort()) sortedOut[key] = byKey[key];
  return benchmarkCanonicalDigest(sortedOut);
}

function resolveSqlPool(executeSql, executeSqlPool) {
  if (Array.isArray(executeSqlPool) && executeSqlPool.length > 0) {
    const valid = arrayFilter(executeSqlPool, (fn) => typeof fn === 'function');
    if (valid.length > 0) return valid;
  }
  return [executeSql];
}

async function runBoundedSqlTasks(
  items, pool, workerFn, maxConcurrency = DEFAULT_TABLE_PARALLEL_CONCURRENCY,
) {
  const results = new Array(items.length);
  const width = Math.max(1, Math.min(maxConcurrency, pool.length, items.length));
  if (width === 1) {
    for (let i = 0; i < items.length; i += 1) {
      results[i] = await workerFn(items[i], pool[0], i);
    }
    return results;
  }
  let nextIndex = 0;
  let firstError = null;
  const runWorker = async (slotExec) => {
    while (firstError === null && nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      try {
        results[idx] = await workerFn(items[idx], slotExec, idx);
      } catch (err) {
        if (firstError === null) firstError = err;
        return;
      }
    }
  };
  const workers = [];
  for (let slot = 0; slot < width; slot += 1) workers.push(runWorker(pool[slot]));
  await Promise.all(workers);
  if (firstError !== null) throw firstError;
  return results;
}

export async function readObservedDatasetSnapshot({
  executeSql, executeSqlPool = null, valkeyClient = null, requiresValkeyPreload = false,
}) {
  const pool = resolveSqlPool(executeSql, executeSqlPool);
  const scanned = await runBoundedSqlTasks(TABLE_READBACK_SPECS, pool, async (spec, slotExec) => {
    const colList = arrayMap(spec.columns, ([col]) => col).join(', ');
    const raw = await slotExec(
      `SELECT ${colList} FROM ${spec.sqlTable} ORDER BY ${spec.pkCol}`, [],
    );
    const normalized = arrayMap(extractRowsArray(raw), (r) => normalizeRowForSpec(r, spec, false));
    normalized.sort((a, b) => compareAsc(a[spec.pkCol], b[spec.pkCol]));
    return {normalized, sqlTable: spec.sqlTable};
  });
  const observedTableRows = {};
  const observedTablesContent = {};
  for (let i = 0; i < scanned.length; i += 1) {
    observedTableRows[scanned[i].sqlTable] = scanned[i].normalized.length;
    observedTablesContent[scanned[i].sqlTable] = scanned[i].normalized;
  }
  const logicalChecksum = benchmarkCanonicalDigest(observedTablesContent);
  const valkeyLogicalChecksum = requiresValkeyPreload || valkeyClient ?
    await readObservedValkeyLogicalChecksum(valkeyClient, observedTablesContent) : null;
  return objectFreeze({
    tableRows: objectFreeze(observedTableRows), logicalChecksum, valkeyLogicalChecksum,
    checksumSource: 'observed-storage-readback',
  });
}

function buildCdcVerificationFields(valkeyPreloadState) {
  if (!valkeyPreloadState?.cdcSlotPlugin) return {};
  return {
    cdcSlotPlugin: valkeyPreloadState.cdcSlotPlugin,
    cdcStartLsn: valkeyPreloadState.cdcStartLsn ?? null,
    cdcEndLsn: valkeyPreloadState.cdcEndLsn ?? null,
    cdcDecodedChanges: valkeyPreloadState.cdcDecodedChanges ?? 0,
  };
}

function buildValkeyVerificationFields(req, expectedChecksum, snapshot, state) {
  return req ? {
    expectedValkeyLogicalChecksum: expectedChecksum,
    observedValkeyLogicalChecksum: snapshot.valkeyLogicalChecksum,
    valkeyPreloadMode: state?.mode ?? null,
  } : {};
}

function isValkeyPreloadVerified(req, client, state, snapshot, expectedChecksum) {
  return !req || Boolean(
    client && state?.verified === true && snapshot.valkeyLogicalChecksum === expectedChecksum,
  );
}

export async function verifyScenarioBLoadedDataset({
  executeSql, executeSqlPool = null, dataset, valkeyClient = null, valkeyPreloadState = null,
  requiresValkeyPreload = false,
}) {
  const expected = computeExpectedDatasetVerification(dataset);
  const snapshot = await readObservedDatasetSnapshot({
    executeSql, executeSqlPool, valkeyClient,
    requiresValkeyPreload: requiresValkeyPreload || Boolean(valkeyClient),
  });
  const countsMatch = arrayEvery(
    TABLE_TO_DATASET_KEY,
    ([sqlTable]) => snapshot.tableRows[sqlTable] === expected.expectedTableRows[sqlTable],
  );
  const valkeyMatches = isValkeyPreloadVerified(
    requiresValkeyPreload, valkeyClient, valkeyPreloadState, snapshot,
    expected.expectedValkeyLogicalChecksum,
  );
  const isVerified = countsMatch &&
    snapshot.logicalChecksum === expected.expectedLogicalChecksum && valkeyMatches;
  return objectFreeze({
    status: isVerified ?
      OLTP_DATASET_VERIFICATION_STATUS.VERIFIED : OLTP_DATASET_VERIFICATION_STATUS.MISMATCH,
    method: 'scenario-b-table-row-and-checksum-readback',
    checksumSource: 'observed-storage-readback',
    expectedLogicalChecksum: expected.expectedLogicalChecksum,
    observedLogicalChecksum: snapshot.logicalChecksum,
    ...buildValkeyVerificationFields(
      requiresValkeyPreload, expected.expectedValkeyLogicalChecksum, snapshot, valkeyPreloadState,
    ),
    ...buildCdcVerificationFields(valkeyPreloadState),
    expectedTableRows: expected.expectedTableRows, observedTableRows: snapshot.tableRows,
  });
}

function buildMaterializedTableLoadSpecs(tables, onEventInserted = null) {
  return [
    {
      insertSql: 'INSERT INTO account_events (event_id, account_id, amount_cents, risk_points, ' +
        'flagged, cross_entity_alert, payload_checksum, event_payload, byte_size)',
      rows: tables.accountEvents,
      toVals: (r) => [r.eventId, r.accountId, r.amountCents, r.riskPoints, r.flagged,
        r.crossEntityAlert, r.payloadChecksum, r.eventPayload, r.byteSize],
      onRow: onEventInserted ? (r) => onEventInserted('account', r.accountId, r) : null,
    },
    {
      insertSql: 'INSERT INTO merchant_events (event_id, merchant_id, amount_cents, risk_points, ' +
        'chargeback_flag, payload_checksum, event_payload, byte_size)',
      rows: tables.merchantEvents,
      toVals: (r) => [r.eventId, r.merchantId, r.amountCents, r.riskPoints,
        r.chargebackFlag, r.payloadChecksum, r.eventPayload, r.byteSize],
      onRow: onEventInserted ? (r) => onEventInserted('merchant', r.merchantId, r) : null,
    },
    {
      insertSql: 'INSERT INTO device_events (event_id, device_id, risk_points, ' +
        'failed_auth_count, payload_checksum, event_payload, byte_size)',
      rows: tables.deviceEvents,
      toVals: (r) => [r.eventId, r.deviceId, r.riskPoints, r.failedAuthCount,
        r.payloadChecksum, r.eventPayload, r.byteSize],
      onRow: onEventInserted ? (r) => onEventInserted('device', r.deviceId, r) : null,
    },
    {
      insertSql: 'INSERT INTO related_account_events (event_id, related_account_id, risk_points, ' +
        'flagged, payload_checksum, event_payload, byte_size)',
      rows: tables.relatedAccountEvents,
      toVals: (r) => [r.eventId, r.relatedAccountId, r.riskPoints, r.flagged,
        r.payloadChecksum, r.eventPayload, r.byteSize],
      onRow: onEventInserted ?
        (r) => onEventInserted('related-account', r.relatedAccountId, r) : null,
    },
    {
      insertSql: 'INSERT INTO accounts (account_id, related_account_id)',
      rows: tables.accounts,
      toVals: (r) => [r.accountId, r.relatedAccountId],
      onRow: null,
    },
    {
      insertSql: 'INSERT INTO merchants (merchant_id, category_code)',
      rows: tables.merchants,
      toVals: (r) => [r.merchantId, r.categoryCode],
      onRow: null,
    },
    {
      insertSql: 'INSERT INTO devices (device_id, os_family)',
      rows: tables.devices,
      toVals: (r) => [r.deviceId, r.osFamily],
      onRow: null,
    },
    {
      insertSql: 'INSERT INTO related_accounts (related_account_id, linked_account_id)',
      rows: tables.relatedAccounts,
      toVals: (r) => [r.relatedAccountId, r.linkedAccountId],
      onRow: null,
    },
  ];
}

async function installServerProceduresForDataset(executeSql, dataset, config) {
  if (!config.adapters.requiresServerProcedureInstall) return;
  if (dataset?.workloadVersion === SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION) {
    for (const idxDdl of SCENARIO_B_EVENT_COMPOSITE_INDEX_DDL.pg) {
      await executeSql(idxDdl, []);
    }
    await executeSql(SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL, []);
    if (config.targetId === SCENARIO_B_TARGET_ID.CITUS_DISTRIBUTED_FUNCTION) {
      await executeSql(SCENARIO_B_CITUS_V2_DISTRIBUTED_FUNCTION_SQL, []);
    }
    return;
  }
  await executeSql(SCENARIO_B_PLPGSQL_DECISION_FUNCTION_SQL, []);
  if (config.targetId === SCENARIO_B_TARGET_ID.CITUS_DISTRIBUTED_FUNCTION) {
    await executeSql(SCENARIO_B_CITUS_DISTRIBUTED_FUNCTION_SQL, []);
  }
}

const DROP_TABLE_DDL_RE = /^DROP\s+TABLE\s+IF\s+EXISTS\s+/iu;

function isDropTableDdl(ddl) {
  return regexpTest(DROP_TABLE_DDL_RE, stringTrim(String(ddl ?? '')));
}

async function applyLagrangeScenarioBDdl(executeSql, ddlStatements) {
  for (let i = 0; i < ddlStatements.length; i += 1) {
    const ddl = ddlStatements[i];
    if (isDropTableDdl(ddl)) continue;
    await ensureLagrangeScenarioBTable(executeSql, ddl);
  }
}

export async function populateScenarioBSqlTables(
  executeSql, dialect, dataset, config, onEventInserted = null, options = {},
) {
  if (config?.engineFamily === 'lagrange') {
    await applyLagrangeScenarioBDdl(executeSql, SCENARIO_B_DDL_STATEMENTS);
  } else {
    for (const ddl of SCENARIO_B_DDL_STATEMENTS) await executeSql(ddl, []);
  }
  if (config.engineFamily === 'citus') {
    for (const stmt of SCENARIO_B_CITUS_DISTRIBUTION_STATEMENTS) await executeSql(stmt, []);
  }
  const param = (idx) => (dialect === 'mysql' ? '?' : `$${idx}`);
  const pool = onEventInserted ? [executeSql] : resolveSqlPool(executeSql, options?.executeSqlPool);
  const tableSpecs = buildMaterializedTableLoadSpecs(dataset.tables, onEventInserted);
  await runBoundedSqlTasks(tableSpecs, pool, (spec, slotExec) =>
    insertBatchedScenarioBRows(slotExec, param, spec.insertSql, spec.rows, spec.toVals, spec.onRow),
  );
  await installServerProceduresForDataset(executeSql, dataset, config);
}

export async function prepareLogicalCdcReplicationSlot(executeSql) {
  try {
    await executeSql(
      'SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots ' +
        `WHERE slot_name = '${LOGICAL_CDC_SLOT_NAME}'`,
      [],
    );
    const created = await executeSql(
      'SELECT slot_name, lsn FROM pg_create_logical_replication_slot(' +
        `'${LOGICAL_CDC_SLOT_NAME}', '${LOGICAL_CDC_PLUGIN}')`,
      [],
    );
    const cdcStartLsn = String(extractFirstRow(created)?.lsn || '');
    if (!cdcStartLsn) throw new Error('pg_create_logical_replication_slot returned no start LSN');
    return cdcStartLsn;
  } catch (err) {
    throw createTypedError(
      'SCENARIO_B_LOGICAL_CDC_UNAVAILABLE',
      `PostgreSQL logical replication slot (${LOGICAL_CDC_PLUGIN}) setup failed: ` +
        `${String(err?.message || err)}`,
    );
  }
}

function parseTestDecodingInsertChange(dataText) {
  const match = TEST_DECODING_INSERT_PATTERN.exec(String(dataText || ''));
  if (!match) return null;
  const tableName = match[1];
  const colsPart = match[2];
  const row = {};
  TEST_DECODING_COL_PATTERN.lastIndex = 0;
  let colMatch = TEST_DECODING_COL_PATTERN.exec(colsPart);
  while (colMatch !== null) {
    const [, colName, quotedVal, rawVal] = colMatch;
    row[colName] = quotedVal !== undefined ?
      stringReplace(quotedVal, /''/gu, '\'') : (rawVal === 'null' ? null : rawVal);
    colMatch = TEST_DECODING_COL_PATTERN.exec(colsPart);
  }
  return {tableName, row};
}

async function consumeLogicalSlotChanges(executeSql) {
  try {
    const changeRows = extractRowsArray(await executeSql(
      `SELECT lsn, xid, data FROM pg_logical_slot_get_changes('${LOGICAL_CDC_SLOT_NAME}', NULL, NULL)`,
      [],
    ));
    await executeSql(`SELECT pg_drop_replication_slot('${LOGICAL_CDC_SLOT_NAME}')`, []);
    return changeRows;
  } catch (err) {
    throw createTypedError(
      'SCENARIO_B_LOGICAL_CDC_UNAVAILABLE',
      `PostgreSQL pg_logical_slot_get_changes failed: ${String(err?.message || err)}`,
    );
  }
}

async function projectDecodedChangeRowsToValkey(changeRows, valkeyClient) {
  let cdcEndLsn = '';
  let cdcDecodedChanges = 0;
  let projectedRows = 0;
  for (const change of changeRows) {
    if (change?.lsn) cdcEndLsn = String(change.lsn);
    const parsed = parseTestDecodingInsertChange(change?.data);
    const stageSpec = parsed ?
      arrayFind(VALKEY_STAGE_SPECS, (s) => s.eventTable === parsed.tableName) : null;
    if (!stageSpec) continue;
    cdcDecodedChanges += 1;
    const normalizedEv = normalizeValkeyEventFromSqlRow(stageSpec.stageName, parsed.row);
    const entityId = normalizedEv[stageSpec.dsEntityIdField];
    await valkeyClient.rpush(
      valkeyEventKey(stageSpec.stageName, entityId), JSON.stringify(normalizedEv),
    );
    projectedRows += 1;
  }
  return {cdcEndLsn, cdcDecodedChanges, projectedRows};
}

export async function projectAsyncCdcStreamFromPostgresToValkey(
  executeSql, valkeyClient, dataset, cdcStartLsn,
) {
  const initialDbSize = Number(await valkeyClient.dbsize());
  if (initialDbSize !== 0) {
    throw new Error(`Async CDC stream requires empty Valkey before projection, got ${initialDbSize}`);
  }
  const changeRows = await consumeLogicalSlotChanges(executeSql);
  const {cdcEndLsn, cdcDecodedChanges, projectedRows} =
    await projectDecodedChangeRowsToValkey(changeRows, valkeyClient);
  if (!cdcStartLsn || !cdcEndLsn || cdcStartLsn === cdcEndLsn || cdcDecodedChanges <= 0) {
    throw createTypedError(
      'SCENARIO_B_LOGICAL_CDC_UNAVAILABLE',
      `Logical CDC stream decoded ${cdcDecodedChanges} event rows (LSN ${cdcStartLsn} -> ${cdcEndLsn})`,
    );
  }
  await valkeyClient.set(VALKEY_META_PRELOAD_MODE_KEY, 'asynchronous-cdc-stream');
  await valkeyClient.set(VALKEY_META_CDC_LSN_KEY, cdcEndLsn);
  await valkeyClient.set(VALKEY_META_SETTLED_COUNT_KEY, String(projectedRows));
  const settledCount = Number((await valkeyClient.get(VALKEY_META_SETTLED_COUNT_KEY)) ?? 0);
  const expectedTotal = dataset.tableStats.totalEventRows;
  return {
    mode: 'asynchronous-cdc-stream', cdcSlotPlugin: LOGICAL_CDC_PLUGIN,
    cdcStartLsn, cdcEndLsn, cdcLsn: cdcEndLsn, cdcDecodedChanges,
    totalPreloadedRows: settledCount,
    verified: settledCount === expectedTotal && cdcDecodedChanges === expectedTotal,
  };
}

function isRowFlagged(row) {
  return (row.flagged || row.chargebackFlag || row.failedAuthCount || 0) > 0;
}
function resolveRowBytesScanned(row) {
  if (typeof row.byteSize === 'number' && row.byteSize > 0) return row.byteSize;
  return typeof row.eventPayload === 'string' ?
    Buffer.byteLength(row.eventPayload, 'utf8') + 64 : 0;
}
function aggregateMatchingRows(matchingRows) {
  let bytesScanned = 0;
  let sumAmountCents = 0;
  let sumRiskPoints = 0;
  let flaggedCount = 0;
  let crossEntityAlertCount = 0;
  for (let i = 0; i < matchingRows.length; i += 1) {
    const r = matchingRows[i];
    bytesScanned += resolveRowBytesScanned(r);
    sumAmountCents += (r.amountCents || 0);
    sumRiskPoints += (r.riskPoints || 0);
    if (isRowFlagged(r)) flaggedCount += 1;
    if ((r.crossEntityAlert || 0) > 0) crossEntityAlertCount += 1;
  }
  return {bytesScanned, sumAmountCents, sumRiskPoints, flaggedCount, crossEntityAlertCount};
}
function getStageEvents(dataset, stageName) {
  const config = SCENARIO_B_STAGE_CONFIG[stageName];
  if (!config) throw new Error(`Unknown stageName: ${stageName}`);
  const events = dataset?.tables?.[config.tableName];
  if (!Array.isArray(events)) throw new Error(`Table ${config.tableName} is not an array`);
  return {config, events};
}
export function computeScenarioBStageReductionFromAggregates({
  stageName, entityId, rowsScanned, bytesScanned,
  sumAmountCents, sumRiskPoints, flaggedCount, crossEntityAlertCount,
}) {
  const scoreBps = sumRiskPoints + (flaggedCount * 25);
  const emittedBytes = 64;
  const stageDigest = createHash('sha256').update(JSON.stringify({
    stageName, entityId, rowsScanned, bytesScanned,
    sumAmountCents, sumRiskPoints, flaggedCount, crossEntityAlertCount, scoreBps,
  })).digest('hex');
  return objectFreeze({
    stageName, entityId, rowsScanned, bytesScanned, emittedBytes,
    sumAmountCents, sumRiskPoints, flaggedCount, crossEntityAlertCount, scoreBps, stageDigest,
  });
}
export function reduceScenarioBEntityStage(dataset, stageName, entityId) {
  const {config, events} = getStageEvents(dataset, stageName);
  const matchingRows = arrayFilter(events, (row) => row?.[config.idKey] === entityId);
  if (matchingRows.length === 0) {
    throw new Error(`No matching rows for stage "${stageName}" and entityId "${entityId}"`);
  }
  return computeScenarioBStageReductionFromAggregates({
    stageName, entityId, rowsScanned: matchingRows.length, ...aggregateMatchingRows(matchingRows),
  });
}
export function buildScenarioBDecisionFromStages(requestId, actualGraphShape, stages) {
  const sequentialRemoteRounds = actualGraphShape === 'local-only' ? 0 :
    (actualGraphShape === 'sequential' ? 2 : 1);
  let totalScoreBps = 0;
  let totalRowsScanned = 0;
  let totalBytesScanned = 0;
  let totalEmittedBytes = 0;
  for (let i = 0; i < stages.length; i += 1) {
    totalScoreBps += stages[i].scoreBps;
    totalRowsScanned += stages[i].rowsScanned;
    totalBytesScanned += stages[i].bytesScanned;
    totalEmittedBytes += stages[i].emittedBytes;
  }
  const decision = totalScoreBps >= 6000 ? SCENARIO_B_DECISION_OUTCOME.BLOCK :
    (totalScoreBps >= 1500 ?
      SCENARIO_B_DECISION_OUTCOME.REVIEW : SCENARIO_B_DECISION_OUTCOME.APPROVE);
  const stageDigests = objectFreeze(
    Object.fromEntries(arrayMap(stages, (s) => [s.stageName, s.stageDigest])),
  );
  const decisionPayload = {requestId, actualGraphShape, decision, totalScoreBps, stageDigests};
  const decisionBytes = Buffer.byteLength(JSON.stringify(decisionPayload), 'utf8');
  if (decisionBytes > SCENARIO_B_MAX_DECISION_BYTES) {
    throw new Error('Scenario B decision payload exceeds 1 KiB limit');
  }
  const oracleDigest = createHash('sha256').update(JSON.stringify(decisionPayload)).digest('hex');
  const result = {
    requestId, actualGraphShape, decision, totalScoreBps, sequentialRemoteRounds,
    totalRowsScanned, totalBytesScanned, totalEmittedBytes,
    decisionBytes, stageDigests, oracleDigest,
  };
  Object.defineProperty(result, 'stages', {
    value: objectFreeze([...stages]), enumerable: false, configurable: false, writable: false,
  });
  return objectFreeze(result);
}
function isDynamicOracleDispatch(dataset, request) {
  return dataset?.workloadVersion === SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION ||
    request?.workloadVersion === SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION ||
    !request?.merchantId;
}

export function evaluateScenarioBRequestOracle(dataset, request) {
  if (dataset?.materialized === false) {
    return evaluateScenarioBV3RequestOracle(dataset, request);
  }
  if (isDynamicOracleDispatch(dataset, request)) {
    return evaluateScenarioBDynamicInvestigationOracle(dataset, request);
  }
  const accountStage = reduceScenarioBEntityStage(dataset, 'account', request.accountId);
  let actualGraphShape;
  let stages;
  if (accountStage.scoreBps < 1000) {
    actualGraphShape = 'local-only';
    stages = [accountStage];
  } else if (accountStage.scoreBps >= 5000 && accountStage.crossEntityAlertCount > 0) {
    actualGraphShape = 'fan-out';
    stages = [
      accountStage, reduceScenarioBEntityStage(dataset, 'merchant', request.merchantId),
      reduceScenarioBEntityStage(dataset, 'device', request.deviceId),
      reduceScenarioBEntityStage(dataset, 'related-account', request.relatedAccountId),
    ];
  } else {
    const merchantStage = reduceScenarioBEntityStage(dataset, 'merchant', request.merchantId);
    if (merchantStage.scoreBps >= 2000) {
      actualGraphShape = 'sequential';
      stages = [
        accountStage, merchantStage, reduceScenarioBEntityStage(dataset, 'device', request.deviceId),
      ];
    } else {
      actualGraphShape = 'one-remote-stage';
      stages = [accountStage, merchantStage];
    }
  }
  return buildScenarioBDecisionFromStages(request.requestId, actualGraphShape, stages);
}
function verifyExactStageDigests(expectedDigests, observedDigests) {
  if (!expectedDigests || typeof expectedDigests !== 'object') {
    throw new Error('oracleExpected.stageDigests must be an object');
  }
  if (!observedDigests || typeof observedDigests !== 'object') {
    throw new Error('observedResult.stageDigests must be an object');
  }
  const expectedKeys = arraySort(objectKeys(expectedDigests));
  const observedKeys = arraySort(objectKeys(observedDigests));
  if (expectedKeys.length !== observedKeys.length) {
    throw new Error(
      `stageDigests stage count mismatch: expected ${expectedKeys.length}, got ${observedKeys.length}`,
    );
  }
  for (let i = 0; i < expectedKeys.length; i += 1) {
    const stageKey = expectedKeys[i];
    if (stageKey !== observedKeys[i]) {
      throw new Error(`stageDigests stage key mismatch: expected ${stageKey}, got ${observedKeys[i]}`);
    }
    if (expectedDigests[stageKey] !== observedDigests[stageKey]) {
      throw new Error(
        `stageDigests[${stageKey}] mismatch: expected ${expectedDigests[stageKey]}, got ${observedDigests[stageKey]}`,
      );
    }
  }
}
export function verifyScenarioBDecisionResult(oracleExpected, observedResult) {
  if (!oracleExpected || typeof oracleExpected !== 'object') {
    throw new Error('oracleExpected must be an object');
  }
  if (!observedResult || typeof observedResult !== 'object') {
    throw new Error('observedResult must be an object');
  }
  if (oracleExpected.workloadVersion === SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION) {
    verifyScenarioBDynamicInvestigationResult(oracleExpected, observedResult);
  }
  const matchFields = ['requestId', 'actualGraphShape', 'decision', 'totalScoreBps', 'oracleDigest'];
  for (let i = 0; i < matchFields.length; i += 1) {
    const key = matchFields[i];
    if (oracleExpected[key] !== observedResult[key]) {
      throw new Error(`${key} mismatch: expected ${oracleExpected[key]}, got ${observedResult[key]}`);
    }
  }
  verifyExactStageDigests(oracleExpected.stageDigests, observedResult.stageDigests);
  const actualSerializedBytes = Buffer.byteLength(JSON.stringify(observedResult), 'utf8');
  if (actualSerializedBytes > SCENARIO_B_MAX_DECISION_BYTES) {
    throw new Error(
      `Serialized response byte length (${actualSerializedBytes}) exceeds 1 KiB limit (${SCENARIO_B_MAX_DECISION_BYTES})`,
    );
  }
  if (typeof observedResult.decisionBytes !== 'number' ||
      observedResult.decisionBytes <= 0 ||
      observedResult.decisionBytes > SCENARIO_B_MAX_DECISION_BYTES) {
    throw new Error(`decisionBytes exceeds limit ${SCENARIO_B_MAX_DECISION_BYTES}: got ${observedResult.decisionBytes}`);
  }
  return true;
}
export {
  verifyScenarioBDynamicInvestigationResult,
};
function percentile(sortedNums, p) {
  if (!sortedNums || sortedNums.length === 0) return 0;
  const rank = p > 1 ? p / 100 : p;
  const index = Math.min(sortedNums.length - 1, Math.max(0, Math.floor(rank * sortedNums.length)));
  return sortedNums[index];
}
function validateSummarizeOptions(observedRuns, workloadPlan) {
  if (!Array.isArray(observedRuns)) throw new Error('observedRuns must be an array');
  if (!workloadPlan || !Array.isArray(workloadPlan.requests)) {
    throw new Error('workloadPlan.requests must be an array');
  }
  if (observedRuns.length !== workloadPlan.requests.length) {
    throw new Error(
      `observedRuns count (${observedRuns.length}) does not match ` +
        `requests count (${workloadPlan.requests.length})`,
    );
  }
}
function createInitialShapeStats() {
  return {
    'local-only': {latencies: [], totalEdgeBytes: 0, totalRounds: 0},
    'one-remote-stage': {latencies: [], totalEdgeBytes: 0, totalRounds: 0},
    'sequential': {latencies: [], totalEdgeBytes: 0, totalRounds: 0},
    'fan-out': {latencies: [], totalEdgeBytes: 0, totalRounds: 0},
  };
}
function extractRunLatency(run) {
  return typeof run.latencyMs === 'number' ? run.latencyMs : (run.latency || 0);
}
function extractRunEdgeBytes(run, oracle) {
  if (typeof run.remoteEdgeBytes === 'number') return run.remoteEdgeBytes;
  if (typeof run.result?.remoteEdgeBytes === 'number') return run.result.remoteEdgeBytes;
  return Math.max(0, (oracle.totalEmittedBytes || 0) - (oracle.stages[0]?.emittedBytes || 0));
}
function extractRunRounds(run, oracle) {
  if (typeof run.sequentialRemoteRounds === 'number') return run.sequentialRemoteRounds;
  if (typeof run.result?.sequentialRemoteRounds === 'number') {
    return run.result.sequentialRemoteRounds;
  }
  return oracle.sequentialRemoteRounds;
}
function extractRunCoordinatorCpu(run) {
  if (typeof run.coordinatorCpuMs === 'number') return run.coordinatorCpuMs;
  return typeof run.result?.coordinatorCpuMs === 'number' ? run.result.coordinatorCpuMs : 0;
}
function processObservedRun(context, i) {
  const {dataset, workloadPlan, observedRuns, shapeStats, allLatencies} = context;
  const request = workloadPlan.requests[i];
  const run = observedRuns[i];
  if (!run || typeof run !== 'object') throw new Error(`observedRuns[${i}] must be an object`);
  const oracle = evaluateScenarioBRequestOracle(dataset, request);
  verifyScenarioBDecisionResult(oracle, run.result);
  const shape = run.result.actualGraphShape;
  const stats = shapeStats[shape] ||
    (shapeStats[shape] = {latencies: [], totalEdgeBytes: 0, totalRounds: 0});
  const latency = extractRunLatency(run);
  allLatencies.push(latency);
  stats.latencies.push(latency);
  const edgeBytes = extractRunEdgeBytes(run, oracle);
  stats.totalEdgeBytes += edgeBytes;
  const rounds = extractRunRounds(run, oracle);
  stats.totalRounds += rounds;
  const cpu = extractRunCoordinatorCpu(run);
  return {edgeBytes, rounds, cpu};
}
function accumulateObservedRuns(dataset, workloadPlan, observedRuns) {
  const shapeStats = createInitialShapeStats();
  const allLatencies = [];
  let totalRemoteEdgeBytes = 0;
  let totalSequentialRemoteRounds = 0;
  let totalCoordinatorCpuMs = 0;
  const context = {dataset, workloadPlan, observedRuns, shapeStats, allLatencies};
  for (let i = 0; i < observedRuns.length; i += 1) {
    const {edgeBytes, rounds, cpu} = processObservedRun(context, i);
    totalRemoteEdgeBytes += edgeBytes;
    totalSequentialRemoteRounds += rounds;
    totalCoordinatorCpuMs += cpu;
  }
  return {
    shapeStats, allLatencies,
    totalRemoteEdgeBytes, totalSequentialRemoteRounds, totalCoordinatorCpuMs,
  };
}
function buildPerShapeSummary(shapeStats) {
  const perShape = {};
  for (let i = 0; i < GRAPH_SHAPES.length; i += 1) {
    const shape = GRAPH_SHAPES[i];
    const stats = shapeStats[shape] || {latencies: [], totalEdgeBytes: 0, totalRounds: 0};
    const count = stats.latencies.length;
    const sorted = count > 0 ? arraySort(stats.latencies, (a, b) => a - b) : [];
    perShape[shape] = objectFreeze({
      count, p50Ms: percentile(sorted, 50), p95Ms: percentile(sorted, 95),
      p99Ms: percentile(sorted, 99),
      avgRemoteEdgeBytes: count > 0 ? stats.totalEdgeBytes / count : 0,
      avgSequentialRemoteRounds: count > 0 ? stats.totalRounds / count : 0,
    });
  }
  return perShape;
}
export function summarizeScenarioBSystemRun(options = {}) {
  const {
    dataset, workloadPlan, systemId, comparatorMode, observedRuns,
    durationMs = 1000, sloP99Ms = 100, maxErrorRate = 0.01,
  } = options;
  validateSummarizeOptions(observedRuns, workloadPlan);
  const {
    shapeStats, allLatencies,
    totalRemoteEdgeBytes, totalSequentialRemoteRounds, totalCoordinatorCpuMs,
  } = accumulateObservedRuns(dataset, workloadPlan, observedRuns);
  const sortedLatencies = arraySort(arraySlice(allLatencies, 0), (a, b) => a - b);
  const p50 = percentile(sortedLatencies, 50);
  const p95 = percentile(sortedLatencies, 95);
  const p99 = percentile(sortedLatencies, 99);
  const opsPerSec = Number(
    numberToFixed((observedRuns.length * 1000) / Math.max(1, durationMs), 6),
  );
  const runCount = observedRuns.length;
  return objectFreeze({
    systemId, comparatorMode, totalDecisions: runCount,
    opsPerSec, committedPerSec: opsPerSec, terminalCompletedPerSec: opsPerSec,
    conflictExhaustedPerSec: 0, conflictExhaustedRate: 0, drainMs: durationMs,
    rateDenominators: objectFreeze({
      throughputWindow: 'max(scheduledMs, drainMs)',
      errorAndConflictRateDenominator: 'issued',
    }),
    latencyMs: objectFreeze({p50, p95, p99}),
    avgRemoteEdgeBytes: runCount > 0 ? totalRemoteEdgeBytes / runCount : 0,
    avgSequentialRemoteRounds: runCount > 0 ? totalSequentialRemoteRounds / runCount : 0,
    totalCoordinatorCpuMs, errorRate: 0, sloP99Ms, maxErrorRate, sloMet: p99 <= sloP99Ms,
    perShape: objectFreeze(buildPerShapeSummary(shapeStats)),
  });
}

const STREAMING_INSERT_SPECS_BY_SQL_TABLE = objectFreeze({
  accounts: objectFreeze({
    insertSql: 'INSERT INTO accounts (account_id, related_account_id)',
    sqlTable: 'accounts',
    stageName: null,
    toVals: (r) => [r.accountId ?? r.account_id, r.relatedAccountId ?? r.related_account_id],
  }),
  account_events: objectFreeze({
    entityIdField: 'accountId',
    insertSql:
      'INSERT INTO account_events (event_id, account_id, amount_cents, risk_points, flagged, ' +
      'cross_entity_alert, payload_checksum, event_payload, byte_size)',
    sqlTable: 'account_events',
    stageName: 'account',
    toVals: (r) => [
      r.eventId ?? r.event_id, r.accountId ?? r.account_id,
      r.amountCents ?? r.amount_cents, r.riskPoints ?? r.risk_points,
      r.flagged, r.crossEntityAlert ?? r.cross_entity_alert,
      r.payloadChecksum ?? r.payload_checksum, r.eventPayload ?? r.event_payload,
      r.byteSize ?? r.byte_size,
    ],
  }),
  merchants: objectFreeze({
    insertSql: 'INSERT INTO merchants (merchant_id, category_code)',
    sqlTable: 'merchants',
    stageName: null,
    toVals: (r) => [r.merchantId ?? r.merchant_id, r.categoryCode ?? r.category_code],
  }),
  merchant_events: objectFreeze({
    entityIdField: 'merchantId',
    insertSql:
      'INSERT INTO merchant_events (event_id, merchant_id, amount_cents, risk_points, ' +
      'chargeback_flag, payload_checksum, event_payload, byte_size)',
    sqlTable: 'merchant_events',
    stageName: 'merchant',
    toVals: (r) => [
      r.eventId ?? r.event_id, r.merchantId ?? r.merchant_id,
      r.amountCents ?? r.amount_cents, r.riskPoints ?? r.risk_points,
      r.chargebackFlag ?? r.chargeback_flag, r.payloadChecksum ?? r.payload_checksum,
      r.eventPayload ?? r.event_payload, r.byteSize ?? r.byte_size,
    ],
  }),
  devices: objectFreeze({
    insertSql: 'INSERT INTO devices (device_id, os_family)',
    sqlTable: 'devices',
    stageName: null,
    toVals: (r) => [r.deviceId ?? r.device_id, r.osFamily ?? r.os_family],
  }),
  device_events: objectFreeze({
    entityIdField: 'deviceId',
    insertSql:
      'INSERT INTO device_events (event_id, device_id, risk_points, failed_auth_count, ' +
      'payload_checksum, event_payload, byte_size)',
    sqlTable: 'device_events',
    stageName: 'device',
    toVals: (r) => [
      r.eventId ?? r.event_id, r.deviceId ?? r.device_id,
      r.riskPoints ?? r.risk_points, r.failedAuthCount ?? r.failed_auth_count,
      r.payloadChecksum ?? r.payload_checksum, r.eventPayload ?? r.event_payload,
      r.byteSize ?? r.byte_size,
    ],
  }),
  related_accounts: objectFreeze({
    insertSql: 'INSERT INTO related_accounts (related_account_id, linked_account_id)',
    sqlTable: 'related_accounts',
    stageName: null,
    toVals: (r) => [
      r.relatedAccountId ?? r.related_account_id, r.linkedAccountId ?? r.linked_account_id,
    ],
  }),
  related_account_events: objectFreeze({
    entityIdField: 'relatedAccountId',
    insertSql:
      'INSERT INTO related_account_events (event_id, related_account_id, risk_points, flagged, ' +
      'payload_checksum, event_payload, byte_size)',
    sqlTable: 'related_account_events',
    stageName: 'related-account',
    toVals: (r) => [
      r.eventId ?? r.event_id, r.relatedAccountId ?? r.related_account_id,
      r.riskPoints ?? r.risk_points, r.flagged,
      r.payloadChecksum ?? r.payload_checksum, r.eventPayload ?? r.event_payload,
      r.byteSize ?? r.byte_size,
    ],
  }),
});

const DS_KEY_TO_SQL_TABLE = objectFreeze(Object.fromEntries(
  arrayMap(STREAMING_TABLE_READBACK_SPECS, (s) => [s.dsKey, s.sqlTable]),
));

const STREAMING_SPEC_BY_SQL_TABLE = objectFreeze(Object.fromEntries(
  arrayMap(STREAMING_TABLE_READBACK_SPECS, (s) => [s.sqlTable, s]),
));

function resolveChunkSqlTable(chunk) {
  if (chunk?.sqlTable && STREAMING_INSERT_SPECS_BY_SQL_TABLE[chunk.sqlTable]) {
    return chunk.sqlTable;
  }
  const mapped = DS_KEY_TO_SQL_TABLE[chunk?.tableName];
  if (mapped && STREAMING_INSERT_SPECS_BY_SQL_TABLE[mapped]) {
    return mapped;
  }
  throw new Error(`Unsupported Scenario B streaming chunk table: ${chunk?.tableName}`);
}

async function applyStreamingDdlStatements(executeSql, options) {
  if (options.installDdl === false) return;
  const engine = options.engine || options.config?.engineFamily || 'postgresql';
  const ddlStatements = buildScenarioBDdlStatements({
    engine,
    includeCitusDistributedFunction: false,
    includeV2PlpgsqlFunction: false,
    partitionPolicies: options.partitionPolicies || null,
  });
  if (engine === 'lagrange') {
    await applyLagrangeScenarioBDdl(executeSql, ddlStatements);
    return;
  }
  for (let i = 0; i < ddlStatements.length; i += 1) {
    await executeSql(ddlStatements[i], []);
  }
}

async function installStreamingServerProcedures(executeSql, options) {
  const shouldInstall = options.installV2ServerProcedure === true ||
    options.config?.adapters?.requiresServerProcedureInstall === true;
  if (!shouldInstall) return;
  await executeSql(SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL, []);
  if (options.config?.targetId === SCENARIO_B_TARGET_ID.CITUS_DISTRIBUTED_FUNCTION) {
    await executeSql(SCENARIO_B_CITUS_V2_DISTRIBUTED_FUNCTION_SQL, []);
  }
}

function initStreamingTableTrackers() {
  const hashers = {};
  const tableRowCounts = {};
  const tableLogicalBytes = {};
  for (let i = 0; i < STREAMING_TABLE_READBACK_SPECS.length; i += 1) {
    const sqlTable = STREAMING_TABLE_READBACK_SPECS[i].sqlTable;
    hashers[sqlTable] = createHash('sha256');
    tableRowCounts[sqlTable] = 0;
    tableLogicalBytes[sqlTable] = 0;
  }
  return {hashers, tableLogicalBytes, tableRowCounts};
}

function hashInsertedChunkRows(rows, readbackSpec, hasher) {
  let bytes = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const norm = normalizeRowForStreamingDigest(rows[i], readbackSpec, true);
    hasher.update(`${JSON.stringify(norm)}\n`);
    bytes += readbackSpec.isEventTable ? Number(norm.byte_size || 64) : 64;
  }
  return bytes;
}

function finalizeStreamingLoadSummary({
  chunksProcessed, hashers, observedProfileId, seed,
  tableLogicalBytes, tableRowCounts, totalLoadedLogicalBytes, totalLoadedRows,
}) {
  const tableDigests = {};
  for (let i = 0; i < STREAMING_TABLE_READBACK_SPECS.length; i += 1) {
    const sqlTable = STREAMING_TABLE_READBACK_SPECS[i].sqlTable;
    tableDigests[sqlTable] = hashers[sqlTable].digest('hex');
  }
  const datasetDigest = computeStreamingDatasetDigest({
    profileId: observedProfileId, seed, tableDigests, tableLogicalBytes, tableRowCounts,
  });
  return objectFreeze({
    chunksProcessed,
    datasetDigest,
    profileId: observedProfileId,
    seed: Number.isInteger(seed) ? seed : null,
    tableDigests: objectFreeze(tableDigests),
    tableLogicalBytes: objectFreeze(tableLogicalBytes),
    tableRowCounts: objectFreeze(tableRowCounts),
    totalLoadedLogicalBytes,
    totalLoadedRows,
    verificationMethod: 'streaming-incremental-sha256-v3',
  });
}

function buildChunkEventHook(onEventInserted, insertSpec) {
  if (!onEventInserted || !insertSpec.stageName) return null;
  return (r) => onEventInserted(insertSpec.stageName, r[insertSpec.entityIdField], r);
}

async function loadSingleStreamingChunk(ctx, chunk) {
  const rows = Array.isArray(chunk?.rows) ? chunk.rows : [];
  if (rows.length === 0) return;
  const sqlTable = resolveChunkSqlTable(chunk);
  const insertSpec = STREAMING_INSERT_SPECS_BY_SQL_TABLE[sqlTable];
  const readbackSpec = STREAMING_SPEC_BY_SQL_TABLE[sqlTable];
  if (!ctx.observedProfileId && chunk.profileId) ctx.observedProfileId = chunk.profileId;

  await insertBatchedScenarioBRows(
    ctx.executeSql, ctx.param, insertSpec.insertSql, rows, insertSpec.toVals,
    buildChunkEventHook(ctx.onEventInserted, insertSpec),
  );
  const chunkBytes = hashInsertedChunkRows(rows, readbackSpec, ctx.hashers[sqlTable]);
  ctx.tableLogicalBytes[sqlTable] += chunkBytes;
  ctx.tableRowCounts[sqlTable] += rows.length;
  ctx.totalLoadedLogicalBytes += chunkBytes;
  ctx.totalLoadedRows += rows.length;
  ctx.chunksProcessed += 1;
  if (ctx.onChunkLoaded) {
    await ctx.onChunkLoaded({
      chunksProcessed: ctx.chunksProcessed,
      sqlTable,
      totalLoadedRows: ctx.totalLoadedRows,
    });
  }
}

function recordHashedStreamingChunk(ctx, chunk, rows) {
  const sqlTable = resolveChunkSqlTable(chunk);
  const insertSpec = STREAMING_INSERT_SPECS_BY_SQL_TABLE[sqlTable];
  const readbackSpec = STREAMING_SPEC_BY_SQL_TABLE[sqlTable];
  if (!ctx.observedProfileId && chunk.profileId) ctx.observedProfileId = chunk.profileId;
  const chunkBytes = hashInsertedChunkRows(rows, readbackSpec, ctx.hashers[sqlTable]);
  ctx.tableLogicalBytes[sqlTable] += chunkBytes;
  ctx.tableRowCounts[sqlTable] += rows.length;
  ctx.totalLoadedLogicalBytes += chunkBytes;
  ctx.totalLoadedRows += rows.length;
  return {insertSpec, sqlTable};
}

function enqueueStreamingChunkOnSlot({
  ctx, pool, slot, sqlTable, insertSpec, rows, state,
}) {
  const task = (async () => {
    try {
      await insertBatchedScenarioBRows(
        pool[slot], ctx.param, insertSpec.insertSql, rows, insertSpec.toVals, null,
      );
      ctx.chunksProcessed += 1;
      if (ctx.onChunkLoaded) {
        await ctx.onChunkLoaded({
          chunksProcessed: ctx.chunksProcessed, sqlTable, totalLoadedRows: ctx.totalLoadedRows,
        });
      }
    } catch (err) {
      if (state.firstError === null) state.firstError = err;
    } finally {
      state.freeSlots.push(slot);
      state.inFlight.delete(task);
    }
  })();
  state.inFlight.add(task);
}

async function drainStreamingChunksBounded(ctx, chunkStream, pool) {
  const width = Math.max(1, Math.min(DEFAULT_TABLE_PARALLEL_CONCURRENCY, pool.length));
  if (width === 1) {
    for await (const chunk of chunkStream) await loadSingleStreamingChunk(ctx, chunk);
    return;
  }
  const state = {
    firstError: null,
    freeSlots: Array.from({length: width}, (_unused, idx) => idx),
    inFlight: new Set(),
  };
  for await (const chunk of chunkStream) {
    const rows = Array.isArray(chunk?.rows) ? chunk.rows : [];
    if (rows.length === 0) continue;
    while (state.freeSlots.length === 0 && state.firstError === null) {
      await Promise.race(state.inFlight);
    }
    if (state.firstError !== null) break;
    const slot = state.freeSlots.shift();
    const {insertSpec, sqlTable} = recordHashedStreamingChunk(ctx, chunk, rows);
    enqueueStreamingChunkOnSlot({ctx, pool, slot, sqlTable, insertSpec, rows, state});
  }
  if (state.inFlight.size > 0) await Promise.all(state.inFlight);
  if (state.firstError !== null) throw state.firstError;
}

export async function populateScenarioBSqlTablesStreaming(
  executeSql, chunkStream, options = {},
) {
  if (typeof executeSql !== 'function') throw new Error('executeSql function is required');
  await applyStreamingDdlStatements(executeSql, options);
  const {hashers, tableLogicalBytes, tableRowCounts} = initStreamingTableTrackers();
  const ctx = {
    chunksProcessed: 0,
    executeSql,
    hashers,
    observedProfileId: options.profileId || null,
    onChunkLoaded: typeof options.onChunkLoaded === 'function' ? options.onChunkLoaded : null,
    onEventInserted: typeof options.onEventInserted === 'function' ? options.onEventInserted : null,
    param: (idx) => (options.dialect === 'mysql' || options.dialect === 'sqlite' ? '?' : `$${idx}`),
    tableLogicalBytes,
    tableRowCounts,
    totalLoadedLogicalBytes: 0,
    totalLoadedRows: 0,
  };
  const pool = ctx.onEventInserted ?
    [executeSql] : resolveSqlPool(executeSql, options.executeSqlPool);
  await drainStreamingChunksBounded(ctx, chunkStream, pool);
  await installStreamingServerProcedures(executeSql, options);
  return finalizeStreamingLoadSummary({
    chunksProcessed: ctx.chunksProcessed,
    hashers,
    observedProfileId: ctx.observedProfileId,
    seed: options.seed,
    tableLogicalBytes,
    tableRowCounts,
    totalLoadedLogicalBytes: ctx.totalLoadedLogicalBytes,
    totalLoadedRows: ctx.totalLoadedRows,
  });
}

function formatOrderByClause(pkCols, isPg) {
  const suffix = isPg ? ' COLLATE "C" ASC' : ' ASC';
  return arrayMap(pkCols, (col) => `${col}${suffix}`).join(', ');
}

function buildPgKeysetWhere(pkCols, lastCursor) {
  if (pkCols.length === 1) {
    return {
      params: [lastCursor[0]],
      whereSql: `${pkCols[0]} COLLATE "C" > $1 COLLATE "C"`,
    };
  }
  return {
    params: [lastCursor[0], lastCursor[1]],
    whereSql:
      `(${pkCols[0]} COLLATE "C", ${pkCols[1]} COLLATE "C") > ` +
      '($1 COLLATE "C", $2 COLLATE "C")',
  };
}

function buildBinaryKeysetWhere(pkCols, dialect, lastCursor) {
  const isPositional = dialect === 'lagrange';
  if (pkCols.length === 1) {
    return {
      params: [lastCursor[0]],
      whereSql: `${pkCols[0]} > ${isPositional ? '$1' : '?'}`,
    };
  }
  const p1 = isPositional ? '$1' : '?';
  const p2 = isPositional ? '$2' : '?';
  const p3 = isPositional ? '$3' : '?';
  return {
    params: [lastCursor[0], lastCursor[0], lastCursor[1]],
    whereSql: `(${pkCols[0]} > ${p1}) OR (${pkCols[0]} = ${p2} AND ${pkCols[1]} > ${p3})`,
  };
}

function buildKeysetReadbackQuery(spec, dialect, pageSize, lastCursor) {
  const colList = arrayMap(spec.columns, ([col]) => col).join(', ');
  const isPg = dialect === 'pg';
  const pkCols = spec.pkCols || [spec.pkCol];
  const orderBy = formatOrderByClause(pkCols, isPg);
  if (lastCursor === null) {
    return {
      params: [],
      sql: `SELECT ${colList} FROM ${spec.sqlTable} ORDER BY ${orderBy} LIMIT ${pageSize}`,
    };
  }
  const predicate = isPg ?
    buildPgKeysetWhere(pkCols, lastCursor) :
    buildBinaryKeysetWhere(pkCols, dialect, lastCursor);
  return {
    params: predicate.params,
    sql:
      `SELECT ${colList} FROM ${spec.sqlTable} ` +
      `WHERE ${predicate.whereSql} ORDER BY ${orderBy} LIMIT ${pageSize}`,
  };
}

function compareCursorAsc(left, right) {
  for (let i = 0; i < left.length; i += 1) {
    const diff = compareAsc(left[i], right[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

function extractRowCursor(normalizedRow, spec) {
  const pkCols = spec.pkCols || [spec.pkCol];
  return arrayMap(pkCols, (col) => normalizedRow[col]);
}

function checkEventRowChecksum(spec, normalizedRow, corruptedRowsSample) {
  if (!spec.isEventTable) return true;
  const expectedChecksum = computeV2PayloadChecksumBps(normalizedRow.event_payload);
  if (Number(normalizedRow.payload_checksum) === expectedChecksum) return true;
  if (corruptedRowsSample.length < 10) {
    corruptedRowsSample.push(objectFreeze({
      expectedChecksum,
      observedChecksum: Number(normalizedRow.payload_checksum),
      pk: normalizedRow[spec.pkCol],
      table: spec.sqlTable,
    }));
  }
  return false;
}

function assertAscendingKeysetCursor(sqlTable, lastCursor, cursor) {
  if (lastCursor !== null && compareCursorAsc(lastCursor, cursor) >= 0) {
    throw createTypedError(
      'SCENARIO_B_STREAMING_READBACK_ORDER_VIOLATION',
      `Non-ascending keyset pagination on ${sqlTable}: ` +
        `"${lastCursor.join('|')}" -> "${cursor.join('|')}"`,
    );
  }
}

function processStreamingReadbackPage(rows, spec, state, verifyRowChecksums) {
  for (let i = 0; i < rows.length; i += 1) {
    const norm = normalizeRowForStreamingDigest(rows[i], spec, false);
    const cursor = extractRowCursor(norm, spec);
    assertAscendingKeysetCursor(spec.sqlTable, state.lastCursor, cursor);
    if (verifyRowChecksums && !checkEventRowChecksum(spec, norm, state.corruptedRowsSample)) {
      state.corruptedRowCount += 1;
    }
    state.hasher.update(`${JSON.stringify(norm)}\n`);
    state.rowCount += 1;
    state.logicalBytes += spec.isEventTable ? Number(norm.byte_size || 64) : 64;
    state.lastCursor = cursor;
  }
}

async function scanSingleTableStreaming(executeSql, spec, options) {
  const {dialect, pageSize, verifyRowChecksums} = options;
  const state = {
    corruptedRowCount: 0,
    corruptedRowsSample: [],
    hasher: createHash('sha256'),
    lastCursor: null,
    logicalBytes: 0,
    pagesRead: 0,
    rowCount: 0,
  };

  for (;;) {
    const query = buildKeysetReadbackQuery(spec, dialect, pageSize, state.lastCursor);
    const rows = extractRowsArray(await executeSql(query.sql, query.params));
    if (rows.length === 0) break;
    state.pagesRead += 1;
    processStreamingReadbackPage(rows, spec, state, verifyRowChecksums);
    if (rows.length < pageSize) break;
  }

  return {
    corruptedRowCount: state.corruptedRowCount,
    corruptedRowsSample: state.corruptedRowsSample,
    digest: state.hasher.digest('hex'),
    logicalBytes: state.logicalBytes,
    pagesRead: state.pagesRead,
    rowCount: state.rowCount,
  };
}

function appendSingleTableMismatchReasons(
  mismatchReasons, sqlTable, expectedVerification, observed,
) {
  const expCount = expectedVerification.tableRowCounts?.[sqlTable];
  const obsCount = observed.tableRowCounts[sqlTable];
  if (obsCount !== expCount) {
    mismatchReasons.push(`${sqlTable}:rowCount(expected=${expCount},observed=${obsCount})`);
  }
  const expBytes = expectedVerification.tableLogicalBytes?.[sqlTable];
  const obsBytes = observed.tableLogicalBytes[sqlTable];
  if (expectedVerification.tableLogicalBytes && obsBytes !== expBytes) {
    mismatchReasons.push(`${sqlTable}:logicalBytes(expected=${expBytes},observed=${obsBytes})`);
  }
  if (observed.tableDigests[sqlTable] !== expectedVerification.tableDigests?.[sqlTable]) {
    mismatchReasons.push(`${sqlTable}:sha256_mismatch`);
  }
}

function collectStreamingVerificationMismatches({
  corruptedRowCount,
  expectedVerification,
  observedDatasetDigest,
  observedTableDigests,
  observedTableLogicalBytes,
  observedTableRowCounts,
}) {
  const mismatchReasons = [];
  const observed = {
    tableDigests: observedTableDigests,
    tableLogicalBytes: observedTableLogicalBytes,
    tableRowCounts: observedTableRowCounts,
  };
  for (let i = 0; i < STREAMING_TABLE_READBACK_SPECS.length; i += 1) {
    appendSingleTableMismatchReasons(
      mismatchReasons, STREAMING_TABLE_READBACK_SPECS[i].sqlTable, expectedVerification, observed,
    );
  }
  if (observedDatasetDigest !== expectedVerification.datasetDigest) {
    mismatchReasons.push('datasetDigest:mismatch');
  }
  if (corruptedRowCount > 0) {
    mismatchReasons.push(`payloadChecksum:corrupted_rows=${corruptedRowCount}`);
  }
  return objectFreeze(mismatchReasons);
}

function appendCorruptedSamples(target, source) {
  for (let j = 0; j < source.length && target.length < 10; j += 1) {
    target.push(source[j]);
  }
}

function resolveStreamingReadbackOptions(executeSql, expectedVerification, options) {
  if (typeof executeSql !== 'function') throw new Error('executeSql function is required');
  if (!expectedVerification?.datasetDigest) {
    throw new Error('expectedVerification with datasetDigest is required');
  }
  const pageSize = Number.isInteger(options.pageSize) && options.pageSize > 0 ?
    options.pageSize : 1000;
  return {
    dialect: options.dialect || 'pg',
    pageSize,
    verifyRowChecksums: options.verifyRowChecksums !== false,
  };
}

export async function verifyObservedDatasetSnapshotStreaming(
  executeSql, expectedVerification, options = {},
) {
  const scanOpts = resolveStreamingReadbackOptions(executeSql, expectedVerification, options);
  const pool = resolveSqlPool(executeSql, options.executeSqlPool);
  const tableResults = await runBoundedSqlTasks(
    STREAMING_TABLE_READBACK_SPECS,
    pool,
    (spec, slotExec) => scanSingleTableStreaming(slotExec, spec, scanOpts),
  );
  const observedTableRowCounts = {};
  const observedTableLogicalBytes = {};
  const observedTableDigests = {};
  const pagesReadByTable = {};
  let totalObservedRows = 0;
  let totalObservedLogicalBytes = 0;
  let corruptedRowCount = 0;
  const corruptedRowsSample = [];
  for (let i = 0; i < STREAMING_TABLE_READBACK_SPECS.length; i += 1) {
    const spec = STREAMING_TABLE_READBACK_SPECS[i];
    const tableOut = tableResults[i];
    observedTableRowCounts[spec.sqlTable] = tableOut.rowCount;
    observedTableLogicalBytes[spec.sqlTable] = tableOut.logicalBytes;
    observedTableDigests[spec.sqlTable] = tableOut.digest;
    pagesReadByTable[spec.sqlTable] = tableOut.pagesRead;
    totalObservedRows += tableOut.rowCount;
    totalObservedLogicalBytes += tableOut.logicalBytes;
    corruptedRowCount += tableOut.corruptedRowCount;
    appendCorruptedSamples(corruptedRowsSample, tableOut.corruptedRowsSample);
  }
  const observedDatasetDigest = computeStreamingDatasetDigest({
    profileId: expectedVerification.profileId, seed: expectedVerification.seed,
    tableDigests: observedTableDigests, tableLogicalBytes: observedTableLogicalBytes,
    tableRowCounts: observedTableRowCounts,
  });
  const mismatchReasons = collectStreamingVerificationMismatches({
    corruptedRowCount, expectedVerification, observedDatasetDigest,
    observedTableDigests, observedTableLogicalBytes, observedTableRowCounts,
  });
  return objectFreeze({
    checksumSource: 'observed-storage-readback',
    corruptedRowCount,
    corruptedRowsSample: objectFreeze(corruptedRowsSample),
    expectedDatasetDigest: expectedVerification.datasetDigest,
    expectedTableDigests: expectedVerification.tableDigests,
    expectedTableLogicalBytes: expectedVerification.tableLogicalBytes || null,
    expectedTableRowCounts: expectedVerification.tableRowCounts,
    method: 'scenario-b-streaming-keyset-incremental-sha256',
    mismatchReasons,
    observedDatasetDigest,
    observedTableDigests: objectFreeze(observedTableDigests),
    observedTableLogicalBytes: objectFreeze(observedTableLogicalBytes),
    observedTableRowCounts: objectFreeze(observedTableRowCounts),
    pageSize: scanOpts.pageSize,
    pagesReadByTable: objectFreeze(pagesReadByTable),
    status: mismatchReasons.length === 0 ?
      OLTP_DATASET_VERIFICATION_STATUS.VERIFIED : OLTP_DATASET_VERIFICATION_STATUS.MISMATCH,
    totalObservedLogicalBytes,
    totalObservedRows,
  });
}
