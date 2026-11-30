/**
 * Real asynchronous Scenario B workload adapters across all 14 canonical
 * configurations:
 * - Dataset schema creation, deterministic loading, and full content readback
 *   checksum verification
 * - SQL pushdown + application graph coordinator (TiDB, PostgreSQL, Citus SQL,
 *   YugabyteDB YSQL) with per-worker 3-connection pool concurrent Promise.all fan-out
 * - Server-side PL/pgSQL / distributed function / YSQL stored procedure
 *   (PostgreSQL PL/pgSQL, Citus UDF, YugabyteDB stored procedure)
 * - Colocated compute / service invocation (Lagrange 3-node & 5-node WASI
 *   services `account-risk`, `merchant-risk`, `device-risk`,
 *   `related-account-risk` with `ctx.call`, and Apache Ignite 3
 *   `JobTarget.colocated`) — fail-closed when compiled service or colocated job
 *   invoker is absent
 * - PostgreSQL + Valkey synchronous write-through and asynchronous CDC stream
 *   verified preloads over real TCP/RESP2 Valkey connections with zero SQL
 *   queries against PostgreSQL event tables during decision measurement
 */
import {performance} from 'node:perf_hooks';

import {
  OLTP_DATASET_VERIFICATION_STATUS,
} from './benchmark-oltp-state-reconciliation.js';
import {
  benchmarkCanonicalDigest,
} from './benchmark-operation-outcome.js';
import {
  arrayEvery,
  arrayFilter,
  arrayFind,
  arrayMap,
  objectFreeze,
} from './real-product-captured-intrinsics.js';
import {
  SCENARIO_B_EXECUTION_MODE,
  SCENARIO_B_PROTOCOL_FAMILY,
  SCENARIO_B_TARGET_ID,
  getScenarioBConfiguration,
} from './scenario-b-configuration-registry.js';
import {
  assertScenarioBProductRequestClean,
  toScenarioBProductRequestPayload,
} from './scenario-b-risk-dataset.js';
import {
  buildScenarioBDecisionFromStages,
  computeScenarioBStageReductionFromAggregates,
  evaluateScenarioBRequestOracle,
  verifyScenarioBDecisionResult,
} from './scenario-b-risk-oracle.js';
import {
  SCENARIO_B_CITUS_DISTRIBUTED_FUNCTION_SQL,
  SCENARIO_B_CITUS_DISTRIBUTION_STATEMENTS,
  SCENARIO_B_DDL_STATEMENTS,
  SCENARIO_B_PLPGSQL_DECISION_FUNCTION_SQL,
  SCENARIO_B_PLPGSQL_INVOKE_SQL,
  SCENARIO_B_STAGE_PUSHDOWN_SQL,
} from '../scenarios/tidb-scenario-b-decision-journey.js';

const FANOUT_CONCURRENCY_WIDTH = 3;
const SHA256_PREFIXED_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const VALKEY_EVENT_KEY_PREFIX = 'scenario-b:events';
const VALKEY_META_PRELOAD_MODE_KEY = 'scenario-b:meta:preload_mode';
const VALKEY_META_SETTLED_COUNT_KEY = 'scenario-b:meta:settled_event_count';
const VALKEY_META_CDC_LSN_KEY = 'scenario-b:meta:cdc_lsn';

const TABLE_TO_DATASET_KEY = objectFreeze([
  ['accounts', 'accounts'],
  ['account_events', 'accountEvents'],
  ['merchants', 'merchants'],
  ['merchant_events', 'merchantEvents'],
  ['devices', 'devices'],
  ['device_events', 'deviceEvents'],
  ['related_accounts', 'relatedAccounts'],
  ['related_account_events', 'relatedAccountEvents'],
]);

const TABLE_READBACK_SPECS = objectFreeze([
  objectFreeze({sqlTable: 'accounts', dsKey: 'accounts', pkCol: 'account_id',
    columns: objectFreeze([['account_id', 'accountId', 'string'],
      ['related_account_id', 'relatedAccountId', 'string']])}),
  objectFreeze({sqlTable: 'account_events', dsKey: 'accountEvents', pkCol: 'event_id',
    columns: objectFreeze([['event_id', 'eventId', 'string'],
      ['account_id', 'accountId', 'string'], ['amount_cents', 'amountCents', 'number'],
      ['risk_points', 'riskPoints', 'number'], ['flagged', 'flagged', 'number'],
      ['cross_entity_alert', 'crossEntityAlert', 'number'],
      ['payload_checksum', 'payloadChecksum', 'number'],
      ['event_payload', 'eventPayload', 'string'], ['byte_size', 'byteSize', 'number']])}),
  objectFreeze({sqlTable: 'merchants', dsKey: 'merchants', pkCol: 'merchant_id',
    columns: objectFreeze([['merchant_id', 'merchantId', 'string'],
      ['category_code', 'categoryCode', 'string']])}),
  objectFreeze({sqlTable: 'merchant_events', dsKey: 'merchantEvents', pkCol: 'event_id',
    columns: objectFreeze([['event_id', 'eventId', 'string'],
      ['merchant_id', 'merchantId', 'string'], ['amount_cents', 'amountCents', 'number'],
      ['risk_points', 'riskPoints', 'number'], ['chargeback_flag', 'chargebackFlag', 'number'],
      ['payload_checksum', 'payloadChecksum', 'number'],
      ['event_payload', 'eventPayload', 'string'], ['byte_size', 'byteSize', 'number']])}),
  objectFreeze({sqlTable: 'devices', dsKey: 'devices', pkCol: 'device_id',
    columns: objectFreeze([['device_id', 'deviceId', 'string'],
      ['os_family', 'osFamily', 'string']])}),
  objectFreeze({sqlTable: 'device_events', dsKey: 'deviceEvents', pkCol: 'event_id',
    columns: objectFreeze([['event_id', 'eventId', 'string'],
      ['device_id', 'deviceId', 'string'], ['risk_points', 'riskPoints', 'number'],
      ['failed_auth_count', 'failedAuthCount', 'number'],
      ['payload_checksum', 'payloadChecksum', 'number'],
      ['event_payload', 'eventPayload', 'string'], ['byte_size', 'byteSize', 'number']])}),
  objectFreeze({sqlTable: 'related_accounts', dsKey: 'relatedAccounts',
    pkCol: 'related_account_id',
    columns: objectFreeze([['related_account_id', 'relatedAccountId', 'string'],
      ['linked_account_id', 'linkedAccountId', 'string']])}),
  objectFreeze({sqlTable: 'related_account_events', dsKey: 'relatedAccountEvents',
    pkCol: 'event_id',
    columns: objectFreeze([['event_id', 'eventId', 'string'],
      ['related_account_id', 'relatedAccountId', 'string'],
      ['risk_points', 'riskPoints', 'number'], ['flagged', 'flagged', 'number'],
      ['payload_checksum', 'payloadChecksum', 'number'],
      ['event_payload', 'eventPayload', 'string'], ['byte_size', 'byteSize', 'number']])}),
]);

const VALKEY_STAGE_SPECS = objectFreeze([
  objectFreeze({stageName: 'account', entityTable: 'accounts', entityPkCol: 'account_id',
    eventTable: 'account_events', dsEventKey: 'accountEvents', dsEntityIdField: 'accountId'}),
  objectFreeze({stageName: 'merchant', entityTable: 'merchants', entityPkCol: 'merchant_id',
    eventTable: 'merchant_events', dsEventKey: 'merchantEvents', dsEntityIdField: 'merchantId'}),
  objectFreeze({stageName: 'device', entityTable: 'devices', entityPkCol: 'device_id',
    eventTable: 'device_events', dsEventKey: 'deviceEvents', dsEntityIdField: 'deviceId'}),
  objectFreeze({stageName: 'related-account', entityTable: 'related_accounts',
    entityPkCol: 'related_account_id', eventTable: 'related_account_events',
    dsEventKey: 'relatedAccountEvents', dsEntityIdField: 'relatedAccountId'}),
]);

function createTypedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function compareAsc(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function normalizeCellValue(val, type) {
  return type === 'number' ? Number(val ?? 0) : String(val ?? '');
}

function normalizeRowForSpec(row, spec, useCamelCase = false) {
  const out = {};
  for (const [sqlCol, camelCol, type] of spec.columns) {
    const raw = useCamelCase ? (row[camelCol] ?? row[sqlCol]) : (row[sqlCol] ?? row[camelCol]);
    out[sqlCol] = normalizeCellValue(raw, type);
  }
  return out;
}

function pickRowNumber(row, snakeKey, camelKey) {
  return Number(row[snakeKey] ?? (camelKey ? row[camelKey] : undefined) ?? 0);
}

function pickRowString(row, snakeKey, camelKey, fallback = '') {
  const val = row[snakeKey] ?? (camelKey ? row[camelKey] : undefined);
  return val === undefined || val === null ? fallback : String(val);
}

function normalizeCommonValkeyFields(sqlRow) {
  return {
    eventId: pickRowString(sqlRow, 'event_id', 'eventId'),
    riskPoints: pickRowNumber(sqlRow, 'risk_points', 'riskPoints'),
    payloadChecksum: pickRowNumber(sqlRow, 'payload_checksum', 'payloadChecksum'),
    eventPayload: pickRowString(sqlRow, 'event_payload', 'eventPayload'),
    byteSize: pickRowNumber(sqlRow, 'byte_size', 'byteSize'),
  };
}

function normalizeValkeyEventFromSqlRow(stageName, sqlRow) {
  const common = normalizeCommonValkeyFields(sqlRow);
  if (stageName === 'account') {
    return {
      eventId: common.eventId,
      accountId: pickRowString(sqlRow, 'account_id', 'accountId'),
      amountCents: pickRowNumber(sqlRow, 'amount_cents', 'amountCents'),
      riskPoints: common.riskPoints,
      flagged: pickRowNumber(sqlRow, 'flagged', null),
      crossEntityAlert: pickRowNumber(sqlRow, 'cross_entity_alert', 'crossEntityAlert'),
      payloadChecksum: common.payloadChecksum,
      eventPayload: common.eventPayload,
      byteSize: common.byteSize,
    };
  }
  if (stageName === 'merchant') {
    return {
      eventId: common.eventId,
      merchantId: pickRowString(sqlRow, 'merchant_id', 'merchantId'),
      amountCents: pickRowNumber(sqlRow, 'amount_cents', 'amountCents'),
      riskPoints: common.riskPoints,
      chargebackFlag: pickRowNumber(sqlRow, 'chargeback_flag', 'chargebackFlag'),
      payloadChecksum: common.payloadChecksum,
      eventPayload: common.eventPayload,
      byteSize: common.byteSize,
    };
  }
  if (stageName === 'device') {
    return {
      eventId: common.eventId,
      deviceId: pickRowString(sqlRow, 'device_id', 'deviceId'),
      riskPoints: common.riskPoints,
      failedAuthCount: pickRowNumber(sqlRow, 'failed_auth_count', 'failedAuthCount'),
      payloadChecksum: common.payloadChecksum,
      eventPayload: common.eventPayload,
      byteSize: common.byteSize,
    };
  }
  return {
    eventId: common.eventId,
    relatedAccountId: pickRowString(sqlRow, 'related_account_id', 'relatedAccountId'),
    riskPoints: common.riskPoints,
    flagged: pickRowNumber(sqlRow, 'flagged', null),
    payloadChecksum: common.payloadChecksum,
    eventPayload: common.eventPayload,
    byteSize: common.byteSize,
  };
}

function valkeyEventKey(stageName, entityId) {
  return `${VALKEY_EVENT_KEY_PREFIX}:${stageName}:${entityId}`;
}

function buildExpectedValkeyMap(dataset) {
  const byKey = {};
  for (const spec of VALKEY_STAGE_SPECS) {
    const rows = dataset.tables[spec.dsEventKey] || [];
    for (const r of rows) {
      const entityId = r[spec.dsEntityIdField];
      const key = valkeyEventKey(spec.stageName, entityId);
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

function computeExpectedDatasetVerification(dataset) {
  const expectedTableRows = {};
  const expectedTablesContent = {};
  for (const spec of TABLE_READBACK_SPECS) {
    const srcRows = dataset.tables[spec.dsKey] || [];
    expectedTableRows[spec.sqlTable] = srcRows.length;
    const normalized = arrayMap(srcRows, (r) => normalizeRowForSpec(r, spec, true));
    normalized.sort((a, b) => compareAsc(a[spec.pkCol], b[spec.pkCol]));
    expectedTablesContent[spec.sqlTable] = normalized;
  }
  const expectedLogicalChecksum = benchmarkCanonicalDigest(expectedTablesContent);
  const expectedValkeyLogicalChecksum = benchmarkCanonicalDigest(buildExpectedValkeyMap(dataset));
  return {
    expectedTableRows: objectFreeze(expectedTableRows),
    expectedLogicalChecksum,
    expectedValkeyLogicalChecksum,
  };
}

function extractRowsArray(queryResult) {
  if (Array.isArray(queryResult?.rows)) return queryResult.rows;
  if (Array.isArray(queryResult)) {
    return Array.isArray(queryResult[0]) ? queryResult[0] : queryResult;
  }
  return [];
}

function extractFirstRow(queryResult) {
  const rows = extractRowsArray(queryResult);
  return rows[0] || queryResult || null;
}

function parseStageAggregateRow(stageName, entityId, row) {
  if (!row || typeof row !== 'object') {
    throw new Error(`Stage "${stageName}" query returned no aggregate row for ${entityId}`);
  }
  const rowsScanned = Number(row.rows_scanned ?? 0);
  if (rowsScanned <= 0) {
    throw new Error(`Stage "${stageName}" scanned 0 rows for entityId "${entityId}"`);
  }
  return computeScenarioBStageReductionFromAggregates({
    stageName,
    entityId,
    rowsScanned,
    bytesScanned: Number(row.bytes_scanned ?? 0),
    sumAmountCents: Number(row.sum_amount_cents ?? 0),
    sumRiskPoints: Number(row.sum_risk_points ?? 0),
    flaggedCount: Number(row.flagged_count ?? 0),
    crossEntityAlertCount: Number(row.cross_entity_alert_count ?? 0),
  });
}

async function runStagePushdownQuery(executeSlotSql, dialect, stageName, entityId, slotIndex = 0) {
  const startedAtMs = performance.now();
  const sql = SCENARIO_B_STAGE_PUSHDOWN_SQL[stageName][dialect];
  const raw = await executeSlotSql(slotIndex, sql, [entityId]);
  const endedAtMs = performance.now();
  const stage = parseStageAggregateRow(stageName, entityId, extractFirstRow(raw));
  return {
    stage,
    span: objectFreeze({
      stageName,
      entityId,
      slotIndex,
      startedAtMs,
      endedAtMs,
    }),
  };
}

/**
 * Executes the dynamic 4-shape call graph through an external application
 * coordinator issuing storage-side pushdown queries. For `fan-out`, the three
 * downstream stages (`merchant`, `device`, `related-account`) are dispatched
 * concurrently via `Promise.all` across the worker's 3 connection slots
 * (`slotIndex: 0, 1, 2`) and their concurrent spans are recorded.
 */
async function executeAppCoordinatorPushdownDecision({
  executeSql,
  executeSlotSql = null,
  dialect,
  request,
  targetId,
  adapterId,
  preloadVerified = true,
}) {
  const cleanReq = toScenarioBProductRequestPayload(request);
  assertScenarioBProductRequestClean(cleanReq);

  let statementsExecuted = 0;
  const countedSlotSql = async (slotIndex, sql, params) => {
    statementsExecuted += 1;
    if (typeof executeSlotSql === 'function') {
      return executeSlotSql(slotIndex, sql, params);
    }
    return executeSql(sql, params);
  };

  const accOut = await runStagePushdownQuery(
    countedSlotSql, dialect, 'account', cleanReq.accountId, 0,
  );
  const accountStage = accOut.stage;
  let actualGraphShape;
  let stages;
  let stageSpans;
  let concurrencyMode = 'sequential-stages';

  if (accountStage.scoreBps < 1000) {
    actualGraphShape = 'local-only';
    stages = [accountStage];
    stageSpans = [accOut.span];
  } else if (accountStage.scoreBps >= 5000 && accountStage.crossEntityAlertCount > 0) {
    actualGraphShape = 'fan-out';
    concurrencyMode = 'concurrent-fan-out';
    const [merOut, devOut, relOut] = await Promise.all([
      runStagePushdownQuery(countedSlotSql, dialect, 'merchant', cleanReq.merchantId, 0),
      runStagePushdownQuery(countedSlotSql, dialect, 'device', cleanReq.deviceId, 1),
      runStagePushdownQuery(
        countedSlotSql, dialect, 'related-account', cleanReq.relatedAccountId, 2,
      ),
    ]);
    stages = [accountStage, merOut.stage, devOut.stage, relOut.stage];
    stageSpans = [accOut.span, merOut.span, devOut.span, relOut.span];
  } else {
    const merOut = await runStagePushdownQuery(
      countedSlotSql, dialect, 'merchant', cleanReq.merchantId, 0,
    );
    const merchantStage = merOut.stage;
    if (merchantStage.scoreBps >= 2000) {
      actualGraphShape = 'sequential';
      const devOut = await runStagePushdownQuery(
        countedSlotSql, dialect, 'device', cleanReq.deviceId, 0,
      );
      stages = [accountStage, merchantStage, devOut.stage];
      stageSpans = [accOut.span, merOut.span, devOut.span];
    } else {
      actualGraphShape = 'one-remote-stage';
      stages = [accountStage, merchantStage];
      stageSpans = [accOut.span, merOut.span];
    }
  }

  const decision = buildScenarioBDecisionFromStages(cleanReq.requestId, actualGraphShape, stages);
  return attachExecutionProvenance(decision, {
    targetId,
    adapterId,
    executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    request: cleanReq,
    executedProductStatementsCount: statementsExecuted,
    concurrencyMode,
    stageSpans,
    preloadVerified,
  });
}

/**
 * Executes the dynamic call graph via an installed server-side PL/pgSQL /
 * Citus distributed function / YugabyteDB YSQL stored function in a single
 * client-to-server database invocation.
 */
async function executeServerFunctionDecision({
  executeSql,
  request,
  targetId,
  adapterId,
  preloadVerified = true,
}) {
  const cleanReq = toScenarioBProductRequestPayload(request);
  assertScenarioBProductRequestClean(cleanReq);
  const startedAtMs = performance.now();
  const raw = await executeSql(SCENARIO_B_PLPGSQL_INVOKE_SQL, [
    cleanReq.requestId,
    cleanReq.accountId,
    cleanReq.merchantId,
    cleanReq.deviceId,
    cleanReq.relatedAccountId,
    cleanReq.amountCents,
  ]);
  const endedAtMs = performance.now();
  const row = extractFirstRow(raw);
  const payload = typeof row?.decision_json === 'string' ?
    JSON.parse(row.decision_json) : row?.decision_json;
  if (!payload || !Array.isArray(payload.stages) || payload.stages.length === 0) {
    throw new Error(`Server function returned invalid decision_json for ${cleanReq.requestId}`);
  }
  const stages = arrayMap(payload.stages, (s) =>
    computeScenarioBStageReductionFromAggregates({
      stageName: s.stageName,
      entityId: s.entityId,
      rowsScanned: Number(s.rowsScanned),
      bytesScanned: Number(s.bytesScanned),
      sumAmountCents: Number(s.sumAmountCents),
      sumRiskPoints: Number(s.sumRiskPoints),
      flaggedCount: Number(s.flaggedCount),
      crossEntityAlertCount: Number(s.crossEntityAlertCount),
    }),
  );
  const decision = buildScenarioBDecisionFromStages(
    cleanReq.requestId,
    payload.actualGraphShape,
    stages,
  );
  const concurrencyMode = payload.actualGraphShape === 'fan-out' ?
    'concurrent-fan-out' : 'sequential-stages';
  const stageSpans = arrayMap(stages, (s) => objectFreeze({
    stageName: s.stageName,
    entityId: s.entityId,
    startedAtMs,
    endedAtMs,
  }));
  return attachExecutionProvenance(decision, {
    targetId,
    adapterId,
    executionMode: SCENARIO_B_EXECUTION_MODE.SERVER_FUNCTION_OR_PROCEDURE,
    request: cleanReq,
    executedProductStatementsCount: 1,
    concurrencyMode,
    stageSpans,
    preloadVerified,
  });
}

function eventHasFlag(ev) {
  return Number(ev.flagged || ev.chargebackFlag || ev.failedAuthCount || 0) > 0;
}

function parseEventItem(item) {
  return typeof item === 'string' ? JSON.parse(item) : item;
}

function reducePreloadedEvents(stageName, entityId, events) {
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error(`Missing Valkey preloaded events for ${stageName}:${entityId}`);
  }
  let bytesScanned = 0;
  let sumAmountCents = 0;
  let sumRiskPoints = 0;
  let flaggedCount = 0;
  let crossEntityAlertCount = 0;
  for (let i = 0; i < events.length; i += 1) {
    const ev = parseEventItem(events[i]);
    bytesScanned += pickRowNumber(ev, 'byte_size', 'byteSize');
    sumAmountCents += pickRowNumber(ev, 'amount_cents', 'amountCents');
    sumRiskPoints += pickRowNumber(ev, 'risk_points', 'riskPoints');
    if (eventHasFlag(ev)) flaggedCount += 1;
    if (pickRowNumber(ev, 'cross_entity_alert', 'crossEntityAlert') > 0) {
      crossEntityAlertCount += 1;
    }
  }
  return computeScenarioBStageReductionFromAggregates({
    stageName, entityId, rowsScanned: events.length, bytesScanned,
    sumAmountCents, sumRiskPoints, flaggedCount, crossEntityAlertCount,
  });
}

async function readValkeyStageList(valkeyPool, slotIndex, stageName, entityId) {
  const client = Array.isArray(valkeyPool) ?
    valkeyPool[slotIndex % valkeyPool.length] :
    valkeyPool;
  if (!client || typeof client.lrange !== 'function') {
    throw createTypedError(
      'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE',
      `Valkey RESP client unavailable for stage ${stageName}:${entityId}`,
    );
  }
  const key = valkeyEventKey(stageName, entityId);
  const rawList = await client.lrange(key, 0, -1);
  if (!Array.isArray(rawList) || rawList.length === 0) {
    throw new Error(`Valkey LRANGE ${key} returned empty list`);
  }
  return arrayMap(rawList, (entry) => (typeof entry === 'string' ? JSON.parse(entry) : entry));
}

async function executeValkeyPreloadDecision({
  valkeyPool,
  valkeyPreloadState,
  request,
  targetId,
  adapterId,
}) {
  const cleanReq = toScenarioBProductRequestPayload(request);
  assertScenarioBProductRequestClean(cleanReq);
  if (!valkeyPool || !valkeyPreloadState || valkeyPreloadState.verified !== true) {
    throw createTypedError(
      'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE',
      `Valkey preload for ${targetId} is unverified or Valkey RESP pool is missing`,
    );
  }

  let cacheOps = 0;
  const readStageFromCache = async (stageName, entityId, slotIndex = 0) => {
    const startedAtMs = performance.now();
    cacheOps += 1;
    const events = await readValkeyStageList(valkeyPool, slotIndex, stageName, entityId);
    const endedAtMs = performance.now();
    return {
      stage: reducePreloadedEvents(stageName, entityId, events),
      span: objectFreeze({stageName, entityId, slotIndex, startedAtMs, endedAtMs}),
    };
  };

  const accOut = await readStageFromCache('account', cleanReq.accountId, 0);
  const accountStage = accOut.stage;
  let actualGraphShape;
  let stages;
  let stageSpans;
  let concurrencyMode = 'sequential-stages';

  if (accountStage.scoreBps < 1000) {
    actualGraphShape = 'local-only';
    stages = [accountStage];
    stageSpans = [accOut.span];
  } else if (accountStage.scoreBps >= 5000 && accountStage.crossEntityAlertCount > 0) {
    actualGraphShape = 'fan-out';
    concurrencyMode = 'concurrent-fan-out';
    const [merOut, devOut, relOut] = await Promise.all([
      readStageFromCache('merchant', cleanReq.merchantId, 0),
      readStageFromCache('device', cleanReq.deviceId, 1),
      readStageFromCache('related-account', cleanReq.relatedAccountId, 2),
    ]);
    stages = [accountStage, merOut.stage, devOut.stage, relOut.stage];
    stageSpans = [accOut.span, merOut.span, devOut.span, relOut.span];
  } else {
    const merOut = await readStageFromCache('merchant', cleanReq.merchantId, 0);
    if (merOut.stage.scoreBps >= 2000) {
      actualGraphShape = 'sequential';
      const devOut = await readStageFromCache('device', cleanReq.deviceId, 0);
      stages = [accountStage, merOut.stage, devOut.stage];
      stageSpans = [accOut.span, merOut.span, devOut.span];
    } else {
      actualGraphShape = 'one-remote-stage';
      stages = [accountStage, merOut.stage];
      stageSpans = [accOut.span, merOut.span];
    }
  }

  const decision = buildScenarioBDecisionFromStages(cleanReq.requestId, actualGraphShape, stages);
  return attachExecutionProvenance(decision, {
    targetId,
    adapterId,
    executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    request: cleanReq,
    executedProductStatementsCount: cacheOps,
    concurrencyMode,
    stageSpans,
    preloadVerified: valkeyPreloadState.verified === true,
    preloadMode: valkeyPreloadState.mode,
  });
}

function expectedStageCountForShape(shape) {
  if (shape === 'local-only') return 1;
  if (shape === 'one-remote-stage') return 2;
  if (shape === 'sequential') return 3;
  if (shape === 'fan-out') return 4;
  return -1;
}

function requireColocatedServiceInvoker(serviceInvoker, config, targetId) {
  if (typeof serviceInvoker === 'function') return;
  if (config?.adapters?.requiresCompiledServiceInstall === true) {
    throw createTypedError(
      'COMPILED_RISK_SERVICE_MISSING',
      `Target "${targetId}" requires a compiled WASI risk service invoker; SQL fallback is forbidden`,
    );
  }
  if (config?.adapters?.requiresColocatedJobDeployment === true) {
    throw createTypedError(
      'COLOCATED_COMPUTE_JOB_MISSING',
      `Target "${targetId}" requires a deployed colocated compute job invoker; SQL fallback is forbidden`,
    );
  }
  throw createTypedError(
    'COLOCATED_SERVICE_INVOKER_MISSING',
    `Target "${targetId}" requires a colocated service invoker`,
  );
}

function requireColocatedMetadataObject(svcResponse, config, targetId) {
  const meta = svcResponse?.executionMetadata || svcResponse?.executionProvenance;
  if (meta && typeof meta === 'object') return meta;
  const code = config?.adapters?.requiresCompiledServiceInstall ?
    'COMPILED_RISK_SERVICE_MISSING' : 'COLOCATED_COMPUTE_JOB_MISSING';
  throw createTypedError(
    code,
    `Colocated service invoker for "${targetId}" returned no executionMetadata/executionProvenance`,
  );
}

function validateCompiledServiceDigests(meta, config, targetId) {
  if (config?.adapters?.requiresCompiledServiceInstall !== true) return;
  const artDigest = String(meta.artifactDigest ?? meta.compiledServiceArtifactDigest ?? '');
  const manDigest = String(meta.manifestDigest ?? meta.compiledServiceManifestDigest ?? '');
  if (!SHA256_PREFIXED_PATTERN.test(artDigest) || !SHA256_PREFIXED_PATTERN.test(manDigest)) {
    throw createTypedError(
      'COMPILED_RISK_SERVICE_MISSING',
      `Compiled service invoker for "${targetId}" missing valid sha256 artifactDigest/manifestDigest`,
    );
  }
}

function extractColocatedFanOutMetrics(meta) {
  const fanOutGroup = meta.bridgeTrace?.fanOutGroups?.[0] ?? null;
  const maxConcurrentInFlight = Number(
    meta.fanOutMaxInFlight ?? fanOutGroup?.maxConcurrentInFlight ?? 1,
  );
  const overlappingExecutionProven = Boolean(
    meta.overlappingExecutionProven ?? fanOutGroup?.overlappingExecutionProven ?? false,
  );
  return {maxConcurrentInFlight, overlappingExecutionProven};
}

function validateColocatedServiceResponse(svcResponse, config, targetId) {
  const meta = requireColocatedMetadataObject(svcResponse, config, targetId);
  validateCompiledServiceDigests(meta, config, targetId);
  const stageExecs = meta.stageExecutions || meta.stageSpans;
  const expectedStages = expectedStageCountForShape(svcResponse?.actualGraphShape);
  if (!Array.isArray(stageExecs) || stageExecs.length !== expectedStages) {
    throw createTypedError(
      'COMPILED_RISK_SERVICE_MISSING',
      `Colocated service stageExecutions length (${stageExecs?.length ?? 0}) != expected (${expectedStages})`,
    );
  }
  const {maxConcurrentInFlight, overlappingExecutionProven} = extractColocatedFanOutMetrics(meta);
  if (svcResponse.actualGraphShape === 'fan-out' &&
      (maxConcurrentInFlight < FANOUT_CONCURRENCY_WIDTH || !overlappingExecutionProven)) {
    throw createTypedError(
      'SERIAL_FAN_OUT_EXECUTION',
      `Colocated service fan-out for "${targetId}" did not prove 3-way overlapping execution`,
    );
  }
  return {meta, stageExecs, maxConcurrentInFlight, overlappingExecutionProven};
}

function normalizeStageSqlForDialect(sql, dialect) {
  if (dialect === 'mysql') return sql;
  const text = String(sql);
  let idx = 0;
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '?') {
      idx += 1;
      out += `$${idx}`;
    } else {
      out += text[i];
    }
  }
  return out;
}

function toColocatedStageSpan(s, idx, defaultAccountId) {
  const defaultSlot = idx === 0 ? 0 : (idx - 1);
  return objectFreeze({
    stageName: s.stageName,
    entityId: s.entityId ?? defaultAccountId,
    slotIndex: Number.isInteger(s.slotIndex) ? s.slotIndex : defaultSlot,
    startedAtMs: Number(s.startedAtMs),
    endedAtMs: Number(s.endedAtMs ?? s.completedAtMs),
    completedAtMs: Number(s.completedAtMs ?? s.endedAtMs),
    childInvocationId: s.childInvocationId ?? null,
    pagesReadTotal: Number(s.pagesReadTotal ?? 1),
  });
}

function extractColocatedServiceNames(meta, stageExecs) {
  if (Array.isArray(meta.servicesInvoked)) return meta.servicesInvoked;
  if (Array.isArray(meta.serviceNames)) return meta.serviceNames;
  return arrayFilter(arrayMap(stageExecs, (s) => s.serviceName), Boolean);
}

function resolveColocatedDigestFields(meta) {
  return {
    compiledServiceArtifactDigest:
      meta.artifactDigest ?? meta.compiledServiceArtifactDigest ?? null,
    compiledServiceManifestDigest:
      meta.manifestDigest ?? meta.compiledServiceManifestDigest ?? null,
    compiledServicePackageId: meta.packageId ?? meta.compiledServicePackageId ?? null,
  };
}

function buildColocatedProvenanceOptions({
  svcResponse,
  meta,
  stageExecs,
  maxConcurrentInFlight,
  overlappingExecutionProven,
  statementsExecuted,
  cleanReq,
  targetId,
  adapterId,
  preloadVerified,
}) {
  const stageSpans = arrayMap(stageExecs, (s, idx) =>
    toColocatedStageSpan(s, idx, cleanReq.accountId),
  );
  const servicesInvoked = extractColocatedServiceNames(meta, stageExecs);
  const isConcurrentFanOut = svcResponse.actualGraphShape === 'fan-out' &&
    overlappingExecutionProven && maxConcurrentInFlight >= FANOUT_CONCURRENCY_WIDTH;
  const stmtCount = Math.max(
    statementsExecuted,
    Number(meta.executedProductStatementsCount ?? stageExecs.length),
  );
  return {
    targetId, adapterId,
    executionMode: SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE,
    request: cleanReq,
    executedProductStatementsCount: stmtCount,
    concurrencyMode: isConcurrentFanOut ? 'concurrent-fan-out' : 'sequential-stages',
    stageSpans, preloadVerified,
    ...resolveColocatedDigestFields(meta),
    servicesInvoked,
    fanOutMaxInFlight: maxConcurrentInFlight,
    overlappingExecutionProven,
    executionMetadata: svcResponse.executionMetadata || meta,
  };
}

async function executeColocatedServiceDecision({
  executeSql,
  executeSlotSql = null,
  dialect = 'pg',
  config = null,
  serviceInvoker,
  request,
  targetId,
  adapterId,
  preloadVerified = true,
}) {
  const cleanReq = toScenarioBProductRequestPayload(request);
  assertScenarioBProductRequestClean(cleanReq);
  const effectiveConfig = config || getScenarioBConfiguration(targetId);
  requireColocatedServiceInvoker(serviceInvoker, effectiveConfig, targetId);

  let statementsExecuted = 0;
  const executeStageSql = async (slotIndex, sql, params = []) => {
    statementsExecuted += 1;
    const dialectSql = normalizeStageSqlForDialect(sql, dialect);
    if (typeof executeSlotSql === 'function') return executeSlotSql(slotIndex, dialectSql, params);
    if (typeof executeSql === 'function') return executeSql(dialectSql, params);
    return [];
  };

  const svcResponse = await serviceInvoker(cleanReq, {executeStageSql});
  const validated = validateColocatedServiceResponse(svcResponse, effectiveConfig, targetId);
  return attachExecutionProvenance(
    svcResponse,
    buildColocatedProvenanceOptions({
      svcResponse, ...validated, statementsExecuted, cleanReq,
      targetId, adapterId, preloadVerified,
    }),
  );
}

function attachExecutionProvenance(decision, meta) {
  const payload = {
    requestId: decision.requestId,
    actualGraphShape: decision.actualGraphShape,
    decision: decision.decision,
    totalScoreBps: decision.totalScoreBps,
    sequentialRemoteRounds: decision.sequentialRemoteRounds,
    totalRowsScanned: decision.totalRowsScanned,
    totalBytesScanned: decision.totalBytesScanned,
    totalEmittedBytes: decision.totalEmittedBytes,
    decisionBytes: decision.decisionBytes,
    stageDigests: decision.stageDigests,
    oracleDigest: decision.oracleDigest,
  };
  const serializedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  Object.defineProperty(payload, 'stages', {
    value: decision.stages,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  if (meta.executionMetadata) {
    Object.defineProperty(payload, 'executionMetadata', {
      value: meta.executionMetadata,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  const fanOutConcurrent = meta.concurrencyMode === 'concurrent-fan-out';
  Object.defineProperty(payload, 'executionProvenance', {
    value: objectFreeze({
      targetId: meta.targetId,
      adapterId: meta.adapterId,
      executionMode: meta.executionMode,
      invocationId: meta.request.invocationId,
      idempotencyKey: meta.request.idempotencyKey,
      phase: meta.request.phase,
      executedProductStatementsCount: Number(meta.executedProductStatementsCount ?? 0),
      concurrencyMode: meta.concurrencyMode || 'unknown',
      fanOutConcurrent,
      stageSpans: objectFreeze(meta.stageSpans || []),
      preloadVerified: Boolean(meta.preloadVerified === true),
      ...(meta.preloadMode ? {preloadMode: meta.preloadMode} : {}),
      serializedBytes,
      ...(meta.compiledServiceArtifactDigest ?
        {
          artifactDigest: meta.compiledServiceArtifactDigest,
          compiledServiceArtifactDigest: meta.compiledServiceArtifactDigest,
        } : {}),
      ...(meta.compiledServiceManifestDigest ?
        {
          manifestDigest: meta.compiledServiceManifestDigest,
          compiledServiceManifestDigest: meta.compiledServiceManifestDigest,
        } : {}),
      ...(meta.compiledServicePackageId ?
        {
          packageId: meta.compiledServicePackageId,
          compiledServicePackageId: meta.compiledServicePackageId,
        } : {}),
      ...(meta.servicesInvoked ?
        {servicesInvoked: objectFreeze([...meta.servicesInvoked])} : {}),
      ...(typeof meta.fanOutMaxInFlight === 'number' ?
        {fanOutMaxInFlight: meta.fanOutMaxInFlight} : {}),
      ...(typeof meta.overlappingExecutionProven === 'boolean' ?
        {overlappingExecutionProven: meta.overlappingExecutionProven} : {}),
    }),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return objectFreeze(payload);
}

async function insertScenarioBEntityRows(executeSql, param, tables) {
  for (const row of tables.accounts) {
    await executeSql(
      `INSERT INTO accounts (account_id, related_account_id) VALUES (${param(1)}, ${param(2)})`,
      [row.accountId, row.relatedAccountId],
    );
  }
  for (const row of tables.merchants) {
    await executeSql(
      `INSERT INTO merchants (merchant_id, category_code) VALUES (${param(1)}, ${param(2)})`,
      [row.merchantId, row.categoryCode],
    );
  }
  for (const row of tables.devices) {
    await executeSql(
      `INSERT INTO devices (device_id, os_family) VALUES (${param(1)}, ${param(2)})`,
      [row.deviceId, row.osFamily],
    );
  }
  for (const row of tables.relatedAccounts) {
    await executeSql(
      'INSERT INTO related_accounts (related_account_id, linked_account_id) ' +
        `VALUES (${param(1)}, ${param(2)})`,
      [row.relatedAccountId, row.linkedAccountId],
    );
  }
}

async function insertScenarioBEventRows(executeSql, param, tables, onEventInserted = null) {
  for (const row of tables.accountEvents) {
    await executeSql(
      'INSERT INTO account_events (event_id, account_id, amount_cents, risk_points, flagged, ' +
        'cross_entity_alert, payload_checksum, event_payload, byte_size) VALUES (' +
        `${param(1)}, ${param(2)}, ${param(3)}, ${param(4)}, ${param(5)}, ` +
        `${param(6)}, ${param(7)}, ${param(8)}, ${param(9)})`,
      [
        row.eventId, row.accountId, row.amountCents, row.riskPoints, row.flagged,
        row.crossEntityAlert, row.payloadChecksum, row.eventPayload, row.byteSize,
      ],
    );
    if (onEventInserted) await onEventInserted('account', row.accountId, row);
  }
  for (const row of tables.merchantEvents) {
    await executeSql(
      'INSERT INTO merchant_events (event_id, merchant_id, amount_cents, risk_points, ' +
        'chargeback_flag, payload_checksum, event_payload, byte_size) VALUES (' +
        `${param(1)}, ${param(2)}, ${param(3)}, ${param(4)}, ${param(5)}, ` +
        `${param(6)}, ${param(7)}, ${param(8)})`,
      [
        row.eventId, row.merchantId, row.amountCents, row.riskPoints,
        row.chargebackFlag, row.payloadChecksum, row.eventPayload, row.byteSize,
      ],
    );
    if (onEventInserted) await onEventInserted('merchant', row.merchantId, row);
  }
  for (const row of tables.deviceEvents) {
    await executeSql(
      'INSERT INTO device_events (event_id, device_id, risk_points, failed_auth_count, ' +
        'payload_checksum, event_payload, byte_size) VALUES (' +
        `${param(1)}, ${param(2)}, ${param(3)}, ${param(4)}, ${param(5)}, ` +
        `${param(6)}, ${param(7)})`,
      [
        row.eventId, row.deviceId, row.riskPoints, row.failedAuthCount,
        row.payloadChecksum, row.eventPayload, row.byteSize,
      ],
    );
    if (onEventInserted) await onEventInserted('device', row.deviceId, row);
  }
  for (const row of tables.relatedAccountEvents) {
    await executeSql(
      'INSERT INTO related_account_events (event_id, related_account_id, risk_points, flagged, ' +
        'payload_checksum, event_payload, byte_size) VALUES (' +
        `${param(1)}, ${param(2)}, ${param(3)}, ${param(4)}, ${param(5)}, ` +
        `${param(6)}, ${param(7)})`,
      [
        row.eventId, row.relatedAccountId, row.riskPoints, row.flagged,
        row.payloadChecksum, row.eventPayload, row.byteSize,
      ],
    );
    if (onEventInserted) await onEventInserted('related-account', row.relatedAccountId, row);
  }
}

async function populateScenarioBSqlTables(
  executeSql,
  dialect,
  dataset,
  config,
  onEventInserted = null,
) {
  for (const ddl of SCENARIO_B_DDL_STATEMENTS) {
    await executeSql(ddl, []);
  }
  if (config.engineFamily === 'citus') {
    for (const stmt of SCENARIO_B_CITUS_DISTRIBUTION_STATEMENTS) {
      await executeSql(stmt, []);
    }
  }
  const param = (idx) => (dialect === 'mysql' ? '?' : `$${idx}`);
  await insertScenarioBEntityRows(executeSql, param, dataset.tables);
  await insertScenarioBEventRows(executeSql, param, dataset.tables, onEventInserted);
  if (config.adapters.requiresServerProcedureInstall) {
    await executeSql(SCENARIO_B_PLPGSQL_DECISION_FUNCTION_SQL, []);
    if (config.targetId === SCENARIO_B_TARGET_ID.CITUS_DISTRIBUTED_FUNCTION) {
      await executeSql(SCENARIO_B_CITUS_DISTRIBUTED_FUNCTION_SQL, []);
    }
  }
}

async function projectAsyncCdcStreamFromPostgresToValkey(executeSql, valkeyClient, dataset) {
  const initialDbSize = Number(await valkeyClient.dbsize());
  if (initialDbSize !== 0) {
    throw new Error(`Async CDC stream requires empty Valkey before projection, got ${initialDbSize}`);
  }
  const lsnRow = extractFirstRow(await executeSql('SELECT pg_current_wal_lsn() AS lsn', []));
  const lsn = String(lsnRow?.lsn || '');
  if (!lsn) {
    throw new Error('Async CDC stream failed to observe PostgreSQL WAL LSN');
  }
  let projectedRows = 0;
  for (const stageSpec of VALKEY_STAGE_SPECS) {
    const tableSpec = arrayFind(
      TABLE_READBACK_SPECS,
      (s) => s.sqlTable === stageSpec.eventTable,
    );
    const colList = arrayMap(tableSpec.columns, ([col]) => col).join(', ');
    const querySql =
      `SELECT ${colList} FROM ${stageSpec.eventTable} ORDER BY ${tableSpec.pkCol}`;
    const committedRows = extractRowsArray(await executeSql(querySql, []));
    for (const sqlRow of committedRows) {
      const normalizedEv = normalizeValkeyEventFromSqlRow(stageSpec.stageName, sqlRow);
      const entityId = normalizedEv[stageSpec.dsEntityIdField];
      await valkeyClient.rpush(
        valkeyEventKey(stageSpec.stageName, entityId),
        JSON.stringify(normalizedEv),
      );
      projectedRows += 1;
    }
  }
  await valkeyClient.set(VALKEY_META_PRELOAD_MODE_KEY, 'asynchronous-cdc-stream');
  await valkeyClient.set(VALKEY_META_CDC_LSN_KEY, lsn);
  await valkeyClient.set(VALKEY_META_SETTLED_COUNT_KEY, String(projectedRows));
  const settledRaw = await valkeyClient.get(VALKEY_META_SETTLED_COUNT_KEY);
  const settledCount = Number(settledRaw ?? 0);
  return {
    mode: 'asynchronous-cdc-stream',
    cdcLsn: lsn,
    totalPreloadedRows: settledCount,
    verified: settledCount === dataset.tableStats.totalEventRows,
  };
}

async function readObservedValkeyLogicalChecksum(valkeyClient, observedTablesContent) {
  if (!valkeyClient) return null;
  const byKey = {};
  for (const spec of VALKEY_STAGE_SPECS) {
    const parentRows = observedTablesContent[spec.entityTable] || [];
    for (const parentRow of parentRows) {
      const entityId = String(parentRow[spec.entityPkCol]);
      const key = valkeyEventKey(spec.stageName, entityId);
      const rawList = await valkeyClient.lrange(key, 0, -1);
      const parsedList = Array.isArray(rawList) ?
        arrayMap(rawList, (item) =>
          normalizeValkeyEventFromSqlRow(
            spec.stageName,
            typeof item === 'string' ? JSON.parse(item) : item,
          ),
        ) :
        [];
      parsedList.sort((a, b) => compareAsc(a.eventId, b.eventId));
      if (parsedList.length > 0) {
        byKey[key] = parsedList;
      }
    }
  }
  const sortedOut = {};
  for (const key of Object.keys(byKey).sort()) {
    sortedOut[key] = byKey[key];
  }
  return benchmarkCanonicalDigest(sortedOut);
}

async function readObservedDatasetSnapshot({
  executeSql,
  valkeyClient = null,
  requiresValkeyPreload = false,
}) {
  const observedTableRows = {};
  const observedTablesContent = {};
  for (const spec of TABLE_READBACK_SPECS) {
    const colList = arrayMap(spec.columns, ([col]) => col).join(', ');
    const raw = await executeSql(
      `SELECT ${colList} FROM ${spec.sqlTable} ORDER BY ${spec.pkCol}`,
      [],
    );
    const rows = extractRowsArray(raw);
    const normalized = arrayMap(rows, (r) => normalizeRowForSpec(r, spec, false));
    normalized.sort((a, b) => compareAsc(a[spec.pkCol], b[spec.pkCol]));
    observedTableRows[spec.sqlTable] = normalized.length;
    observedTablesContent[spec.sqlTable] = normalized;
  }
  const logicalChecksum = benchmarkCanonicalDigest(observedTablesContent);
  const valkeyLogicalChecksum = requiresValkeyPreload || valkeyClient ?
    await readObservedValkeyLogicalChecksum(valkeyClient, observedTablesContent) :
    null;
  return objectFreeze({
    tableRows: objectFreeze(observedTableRows),
    logicalChecksum,
    valkeyLogicalChecksum,
    checksumSource: 'observed-storage-readback',
  });
}

function isValkeySnapshotVerified(
  requiresValkeyPreload,
  valkeyClient,
  valkeyPreloadState,
  observedValkeyLogicalChecksum,
  expectedValkeyLogicalChecksum,
) {
  if (!requiresValkeyPreload) return true;
  return Boolean(
    valkeyClient &&
    valkeyPreloadState?.verified === true &&
    observedValkeyLogicalChecksum === expectedValkeyLogicalChecksum,
  );
}

async function verifyScenarioBLoadedDataset({
  executeSql,
  dataset,
  valkeyClient = null,
  valkeyPreloadState = null,
  requiresValkeyPreload = false,
}) {
  const {
    expectedTableRows,
    expectedLogicalChecksum,
    expectedValkeyLogicalChecksum,
  } = computeExpectedDatasetVerification(dataset);

  const snapshot = await readObservedDatasetSnapshot({
    executeSql,
    valkeyClient,
    requiresValkeyPreload: requiresValkeyPreload || Boolean(valkeyClient),
  });
  const observedTableRows = snapshot.tableRows;
  const observedLogicalChecksum = snapshot.logicalChecksum;
  const observedValkeyLogicalChecksum = snapshot.valkeyLogicalChecksum;

  const countsMatch = arrayEvery(
    TABLE_TO_DATASET_KEY,
    ([sqlTable]) => observedTableRows[sqlTable] === expectedTableRows[sqlTable],
  );
  const valkeyMatches = isValkeySnapshotVerified(
    requiresValkeyPreload, valkeyClient, valkeyPreloadState,
    observedValkeyLogicalChecksum, expectedValkeyLogicalChecksum,
  );
  const isVerified = countsMatch &&
    observedLogicalChecksum === expectedLogicalChecksum && valkeyMatches;

  return objectFreeze({
    status: isVerified ?
      OLTP_DATASET_VERIFICATION_STATUS.VERIFIED : OLTP_DATASET_VERIFICATION_STATUS.MISMATCH,
    method: 'scenario-b-table-row-and-checksum-readback',
    checksumSource: 'observed-storage-readback',
    expectedLogicalChecksum,
    observedLogicalChecksum,
    ...(requiresValkeyPreload ?
      {
        expectedValkeyLogicalChecksum,
        observedValkeyLogicalChecksum,
        valkeyPreloadMode: valkeyPreloadState?.mode ?? null,
      } : {}),
    expectedTableRows,
    observedTableRows,
  });
}

function resolveConnectionParams(endpoint, credentials, databaseName, isMysql) {
  const user = credentials?.user || (isMysql ? 'root' : 'bench');
  const password = credentials?.password ?? (isMysql ? '' : 'bench');
  const credDb = credentials?.database;
  const resolvedDb = typeof databaseName === 'string' && databaseName !== '' ?
    databaseName : credDb;
  const database = resolvedDb || (isMysql ? 'lagrange_tidb_oltp' : 'bench');
  return {
    host: endpoint.host,
    port: endpoint.port,
    user,
    password,
    database,
  };
}

function resolveValkeyConnectionParams(endpoint, credentials, valkeyEndpoint) {
  const target = valkeyEndpoint || credentials?.valkeyEndpoint || {
    host: endpoint.host,
    port: 6379,
  };
  return {
    host: target.host || endpoint.host,
    port: Number.isInteger(target.port) ? target.port : 6379,
    logicalEndpoint: `${endpoint.host}:${endpoint.port}`,
  };
}

async function createScenarioBTargetAdapter({
  targetId,
  dataset,
  createPgClient,
  createMysqlConnection,
  createValkeyClient = null,
  endpoint,
  valkeyEndpoint = null,
  credentials,
  databaseName,
  serviceInvoker = null,
}) {
  const config = getScenarioBConfiguration(targetId);
  const isMysql = config.protocolFamily === SCENARIO_B_PROTOCOL_FAMILY.MYSQL_WIRE;
  const requiresValkey = Boolean(config.adapters.requiresCachePreloadVerification);
  const dialect = isMysql ? 'mysql' : 'pg';
  let adminClient = null;
  let adminValkeyClient = null;
  let valkeyPreloadState = null;
  let datasetVerified = false;
  const workerClientPools = new Map();
  const workerValkeyPools = new Map();
  const connParams = resolveConnectionParams(endpoint, credentials, databaseName, isMysql);
  const valkeyParams = resolveValkeyConnectionParams(endpoint, credentials, valkeyEndpoint);

  const createNewSqlClient = async () => {
    if (isMysql) {
      return createMysqlConnection(connParams);
    }
    const pgClient = createPgClient(connParams);
    await pgClient.connect();
    return pgClient;
  };

  const createNewValkeyClient = async () => {
    if (typeof createValkeyClient !== 'function') {
      throw createTypedError(
        'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE',
        `Target "${targetId}" requires a real TCP/RESP2 Valkey client factory`,
      );
    }
    try {
      const client = createValkeyClient(valkeyParams);
      if (typeof client.connect === 'function') {
        await client.connect();
      }
      const pong = await client.ping();
      if (pong !== 'PONG') {
        throw new Error(`Unexpected Valkey PING reply: ${String(pong)}`);
      }
      return client;
    } catch (err) {
      if (err?.code === 'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE') throw err;
      throw createTypedError(
        'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE',
        `Valkey connection failed for "${targetId}": ${String(err?.message || err)}`,
      );
    }
  };

  const ensureAdminClient = async () => {
    if (!adminClient) adminClient = await createNewSqlClient();
    return adminClient;
  };

  const ensureAdminValkeyClient = async () => {
    if (!adminValkeyClient) adminValkeyClient = await createNewValkeyClient();
    return adminValkeyClient;
  };

  const getWorkerClientPool = async (workerId = 1) => {
    const key = Number.isInteger(workerId) && workerId >= 1 ? workerId : 1;
    let pool = workerClientPools.get(key);
    if (!pool) {
      pool = [];
      for (let slot = 0; slot < FANOUT_CONCURRENCY_WIDTH; slot += 1) {
        pool.push(await createNewSqlClient());
      }
      workerClientPools.set(key, pool);
    }
    return pool;
  };

  const getWorkerValkeyPool = async (workerId = 1) => {
    const key = Number.isInteger(workerId) && workerId >= 1 ? workerId : 1;
    let pool = workerValkeyPools.get(key);
    if (!pool) {
      pool = [];
      for (let slot = 0; slot < FANOUT_CONCURRENCY_WIDTH; slot += 1) {
        pool.push(await createNewValkeyClient());
      }
      workerValkeyPools.set(key, pool);
    }
    return pool;
  };

  const runSqlOnClient = async (targetClient, sql, params = []) => {
    if (isMysql) {
      const [rows] = await targetClient.execute(sql, params);
      return rows;
    }
    return targetClient.query(sql, params);
  };

  const executeAdminSql = async (sql, params = []) => {
    const c = await ensureAdminClient();
    return runSqlOnClient(c, sql, params);
  };

  const beginTx = async (targetClient) => {
    if (isMysql) {
      await targetClient.beginTransaction();
    } else {
      await targetClient.query('BEGIN');
    }
  };

  const commitTx = async (targetClient) => {
    if (isMysql) {
      await targetClient.commit();
    } else {
      await targetClient.query('COMMIT');
    }
  };

  const rollbackTx = async (targetClient) => {
    try {
      if (isMysql) {
        await targetClient.rollback();
      } else {
        await targetClient.query('ROLLBACK');
      }
    } catch {
      // Connection destruction on transport failure is owned by benchmark-oltp-attempt-capture.
    }
  };

  return {
    targetId,
    adapterId: config.adapters.workloadAdapterId,
    config,
    async prepareDataset() {
      if (config.executionMode === SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE) {
        requireColocatedServiceInvoker(serviceInvoker, config, targetId);
      }
      await ensureAdminClient();
      if (requiresValkey) {
        const vClient = await ensureAdminValkeyClient();
        await vClient.flushdb();
        if (targetId === SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH) {
          let totalWritten = 0;
          await populateScenarioBSqlTables(
            executeAdminSql, dialect, dataset, config,
            async (stageName, entityId, rawRow) => {
              const normalizedEv = normalizeValkeyEventFromSqlRow(stageName, rawRow);
              const evKey = valkeyEventKey(stageName, entityId);
              await vClient.rpush(evKey, JSON.stringify(normalizedEv));
              totalWritten += 1;
            },
          );
          await vClient.set(VALKEY_META_PRELOAD_MODE_KEY, 'synchronous-write-through');
          await vClient.set(VALKEY_META_SETTLED_COUNT_KEY, String(totalWritten));
          const observedMode = await vClient.get(VALKEY_META_PRELOAD_MODE_KEY);
          valkeyPreloadState = {
            mode: observedMode,
            totalPreloadedRows: totalWritten,
            verified:
              observedMode === 'synchronous-write-through' &&
              totalWritten === dataset.tableStats.totalEventRows,
          };
        } else {
          await populateScenarioBSqlTables(executeAdminSql, dialect, dataset, config, null);
          valkeyPreloadState = await projectAsyncCdcStreamFromPostgresToValkey(
            executeAdminSql,
            vClient,
            dataset,
          );
        }
      } else {
        await populateScenarioBSqlTables(executeAdminSql, dialect, dataset, config, null);
      }
      return {resetMethod: 'created-and-loaded'};
    },
    async verifyDataset() {
      const vClient = requiresValkey ? await ensureAdminValkeyClient() : null;
      const result = await verifyScenarioBLoadedDataset({
        executeSql: executeAdminSql,
        dataset,
        valkeyClient: vClient,
        valkeyPreloadState,
        requiresValkeyPreload: requiresValkey,
      });
      datasetVerified = result.status === OLTP_DATASET_VERIFICATION_STATUS.VERIFIED;
      return result;
    },
    async observeDatasetSnapshot() {
      const vClient = requiresValkey ? await ensureAdminValkeyClient() : null;
      return readObservedDatasetSnapshot({
        executeSql: executeAdminSql,
        valkeyClient: vClient,
        requiresValkeyPreload: requiresValkey,
      });
    },
    async executeDecision(request) {
      const cleanReq = toScenarioBProductRequestPayload(request);
      assertScenarioBProductRequestClean(cleanReq);
      const workerId = request?.workerId || 1;
      if (requiresValkey) {
        const valkeyPool = await getWorkerValkeyPool(workerId);
        const response = await executeValkeyPreloadDecision({
          valkeyPool,
          valkeyPreloadState,
          request: cleanReq,
          targetId,
          adapterId: config.adapters.workloadAdapterId,
        });
        const oracle = evaluateScenarioBRequestOracle(dataset, cleanReq);
        verifyScenarioBDecisionResult(oracle, response);
        return response;
      }

      const sqlPool = await getWorkerClientPool(workerId);
      for (const slotClient of sqlPool) {
        if (!isMysql && typeof slotClient.connect === 'function') {
          await slotClient.connect();
        }
      }
      const primaryClient = sqlPool[0];
      const executeSql = (sql, params = []) => runSqlOnClient(primaryClient, sql, params);
      const executeSlotSql = (slotIndex, sql, params = []) => {
        const slot = Number.isInteger(slotIndex) && slotIndex >= 0 ?
          slotIndex % sqlPool.length : 0;
        return runSqlOnClient(sqlPool[slot], sql, params);
      };
      await beginTx(primaryClient);
      let response;
      try {
        if (config.executionMode === SCENARIO_B_EXECUTION_MODE.SERVER_FUNCTION_OR_PROCEDURE) {
          response = await executeServerFunctionDecision({
            executeSql,
            request: cleanReq,
            targetId,
            adapterId: config.adapters.workloadAdapterId,
            preloadVerified: datasetVerified,
          });
        } else if (config.executionMode === SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE) {
          response = await executeColocatedServiceDecision({
            executeSql,
            executeSlotSql,
            dialect,
            config,
            serviceInvoker,
            request: cleanReq,
            targetId,
            adapterId: config.adapters.workloadAdapterId,
            preloadVerified: datasetVerified,
          });
        } else {
          response = await executeAppCoordinatorPushdownDecision({
            executeSql,
            executeSlotSql,
            dialect,
            request: cleanReq,
            targetId,
            adapterId: config.adapters.workloadAdapterId,
            preloadVerified: datasetVerified,
          });
        }
        const oracle = evaluateScenarioBRequestOracle(dataset, cleanReq);
        verifyScenarioBDecisionResult(oracle, response);
      } catch (err) {
        await rollbackTx(primaryClient);
        throw err;
      }
      await commitTx(primaryClient);
      return response;
    },
    async close() {
      const clientsToClose = [];
      if (adminClient) {
        clientsToClose.push(adminClient);
        adminClient = null;
      }
      if (adminValkeyClient) {
        clientsToClose.push(adminValkeyClient);
        adminValkeyClient = null;
      }
      for (const pool of workerClientPools.values()) {
        for (const c of pool) clientsToClose.push(c);
      }
      workerClientPools.clear();
      for (const pool of workerValkeyPools.values()) {
        for (const c of pool) clientsToClose.push(c);
      }
      workerValkeyPools.clear();
      for (const c of clientsToClose) {
        if (typeof c.end === 'function') await c.end();
      }
    },
  };
}

export {
  FANOUT_CONCURRENCY_WIDTH,
  TABLE_TO_DATASET_KEY,
  computeExpectedDatasetVerification,
  createScenarioBTargetAdapter,
  executeAppCoordinatorPushdownDecision,
  executeColocatedServiceDecision,
  executeServerFunctionDecision,
  executeValkeyPreloadDecision,
  readObservedDatasetSnapshot,
  verifyScenarioBLoadedDataset,
};
