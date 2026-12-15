import {SQL_QUERY_ENGINE_SHARED} from './sql-query-engine-shared.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
  applyAuthoritativeSystemTableRowsToCache,
} from '../control-plane/control-plane-system-table-gateway.js';
import {evictAbsentCatalogRowsFromBatch} from './sql-query-engine-metadata-eviction.js';
import {INITIAL_PARTITION_IDS} from '../bootstrap/system-table-schemas-constants.js';
import {isValidLeaderReadAuthorityWitness} from
  '../control-plane/control-plane-authoritative-read-witness.js';
import {
  getSystemCachePrimaryKeyField,
  resolveSystemCacheRowKey,
} from '../cache/system-cache-key-descriptor.js';
import {
  areAuthoritativeSystemTableCacheRowsEqual,
} from '../cache/system-table-cache-authoritative-reconciliation.js';
import {
  collectAllBaseTableNames,
  hasSubqueryCteOrCompound,
} from './distributed/distributed-select-fanout-soundness.js';
import {
  evaluateTablePartitionMapCompleteness,
  hasCompleteTablePartitions,
} from '../partition/partition-routing-completeness.js';
import {
  createTimeoutBudget,
  resolveControlPlaneAuthoritativeQueryTimeoutMs,
} from '../control-plane/timeout-budget.js';

const {
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  TABLES,
  getRemainingBudgetMs,
} = SQL_QUERY_ENGINE_SHARED;

// ends-on: authoritative table and partition routing metadata query answers
const DEFAULT_METADATA_LOOKUP_TIMEOUT_MS = 2500;
const LOOKUP_TABLE_SQL = 'SELECT * FROM tables WHERE table_name = ?';
const LOOKUP_PARTITIONS_SQL = 'SELECT * FROM partitions WHERE table_name = ?';
const LOOKUP_SERVICES_SQL =
  'SELECT * FROM services WHERE service_type = \'partition\'';
const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_STRING = 'string';
const LOCAL_STR_NUMBER = 'number';
const TIMEOUT_MESSAGE_REGEX = /\b(?:timed?\s*out|timeout|deadline)\b/iu;
const CANCELLED_MESSAGE_REGEX = /\b(?:cancel(?:led|ed)?|aborted)\b/iu;
const REQUIRED_CATALOG_RESULT_COUNT = 3;
const MAX_STRADDLE_REFRESH_ATTEMPTS = 3;
const STRADDLE_REFRESH_BACKOFF_MS = 25;

const METADATA_AUTHORITY_REFRESH_OUTCOME = Object.freeze({
  FOUND: 'FOUND',
  ABSENT: 'ABSENT',
  UNAVAILABLE: 'UNAVAILABLE',
});

const METADATA_AUTHORITY_UNAVAILABLE_REASON = Object.freeze({
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
  AUTHORITY_READ_FAILED: 'authority_read_failed',
});

const METADATA_AUTHORITY_ERROR_CODE = Object.freeze({
  ROUTING_METADATA_UNAVAILABLE: QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE,
  TIMEOUT: QUERY_ERROR_CODE.TIMEOUT,
  CANCELLED: 'CANCELLED',
});

const SELF_ROUTED_AUTHORITY_TABLES = new Set([
  TABLES.TABLES,
  TABLES.PARTITIONS,
  TABLES.SERVICES,
]);

function isCancellationRequested(cancellationToken) {
  if (!cancellationToken || typeof cancellationToken !== LOCAL_STR_OBJECT) {
    return false;
  }
  if (typeof cancellationToken.isCancelled === LOCAL_STR_FUNCTION) {
    return cancellationToken.isCancelled() === true;
  }
  if (typeof cancellationToken.isCancellationRequested === LOCAL_STR_FUNCTION) {
    return cancellationToken.isCancellationRequested() === true;
  }
  return cancellationToken.cancelled === true ||
    cancellationToken.aborted === true;
}

function readTimeoutBudgetRemainingMs(timeoutBudget, nowFn) {
  if (!timeoutBudget || typeof timeoutBudget !== LOCAL_STR_OBJECT) return null;
  const remaining = getRemainingBudgetMs(timeoutBudget, {now: nowFn});
  return Number.isFinite(remaining) ? Math.max(0, Math.floor(remaining)) : null;
}

function readDeadlineRemainingMs(queryOptions, nowFn) {
  const deadline = queryOptions?.deadlineAtMs ?? queryOptions?.deadlineMs;
  if (typeof deadline !== LOCAL_STR_NUMBER || !Number.isFinite(deadline)) return null;
  return Math.max(0, Math.floor(deadline - nowFn()));
}

function readExplicitTimeoutMs(queryOptions) {
  const timeout = queryOptions?.timeoutMs ?? queryOptions?.queryTimeoutMs;
  if (typeof timeout !== LOCAL_STR_NUMBER || !Number.isFinite(timeout)) return null;
  return Math.max(0, Math.floor(timeout));
}

function resolveRemainingLookupBudgetMs(engine, queryOptions = {}) {
  const nowFn = typeof engine?.nowFn === LOCAL_STR_FUNCTION ? engine.nowFn : Date.now;
  const candidates = [
    readTimeoutBudgetRemainingMs(queryOptions?.timeoutBudget, nowFn),
    readDeadlineRemainingMs(queryOptions, nowFn),
    readExplicitTimeoutMs(queryOptions),
  ].filter((value) => value !== null);
  return candidates.length > 0 ?
    Math.min(...candidates) :
    resolveControlPlaneAuthoritativeQueryTimeoutMs(
      DEFAULT_METADATA_LOOKUP_TIMEOUT_MS, {floorAtDefault: true});
}

function buildTableNotFoundFailureResult(tableName) {
  return {
    success: false,
    error: `${QUERY_ERROR_MSG.TABLE_NOT_FOUND_PREFIX}${tableName}`,
    errorCode: QUERY_ERROR_CODE.TABLE_NOT_FOUND,
  };
}

function buildUnavailableFailureResult(tableName, reason, detailError = '') {
  let errorCode = METADATA_AUTHORITY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE;
  let fallbackMessage =
    `Authoritative routing metadata unavailable for table: ${tableName}`;
  if (reason === METADATA_AUTHORITY_UNAVAILABLE_REASON.CANCELLED) {
    errorCode = METADATA_AUTHORITY_ERROR_CODE.CANCELLED;
    fallbackMessage =
      `Query cancelled while refreshing routing metadata for table: ${tableName}`;
  } else if (reason === METADATA_AUTHORITY_UNAVAILABLE_REASON.TIMEOUT) {
    errorCode = METADATA_AUTHORITY_ERROR_CODE.TIMEOUT;
    fallbackMessage =
      `Timed out refreshing routing metadata from authority for table: ${tableName}`;
  }
  const error =
    typeof detailError === LOCAL_STR_STRING && detailError.length > 0 ?
      detailError :
      fallbackMessage;
  return {
    success: false,
    tableName,
    outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE,
    reason,
    error,
    errorCode,
    ...(errorCode === METADATA_AUTHORITY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE ?
      {deferRetry: true} :
      {}),
  };
}

function buildFoundRefreshResult(applied) {
  return {outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND, applied: Boolean(applied)};
}

function buildAbsentRefreshResult(tableName) {
  const errorResponse = buildTableNotFoundFailureResult(tableName);
  return {
    outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.ABSENT,
    applied: false,
    errorResponse,
    failure: errorResponse,
  };
}

function buildUnavailableRefreshResult(tableName, reason, detailMessage = '', extra = {}) {
  const errorResponse = buildUnavailableFailureResult(tableName, reason, detailMessage);
  return {
    outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE,
    applied: false,
    reason,
    error: errorResponse.error,
    errorCode: errorResponse.errorCode,
    errorResponse,
    failure: errorResponse,
    ...extra,
  };
}

function classifyFailureReason(errorMessage, errorCode = '') {
  const normalizedCode = String(errorCode || '').toUpperCase();
  const normalizedMessage = String(errorMessage || '');
  if (
    normalizedCode === METADATA_AUTHORITY_ERROR_CODE.CANCELLED ||
    CANCELLED_MESSAGE_REGEX.test(normalizedMessage)
  ) {
    return METADATA_AUTHORITY_UNAVAILABLE_REASON.CANCELLED;
  }
  if (
    normalizedCode === METADATA_AUTHORITY_ERROR_CODE.TIMEOUT ||
    TIMEOUT_MESSAGE_REGEX.test(normalizedMessage)
  ) {
    return METADATA_AUTHORITY_UNAVAILABLE_REASON.TIMEOUT;
  }
  return METADATA_AUTHORITY_UNAVAILABLE_REASON.AUTHORITY_READ_FAILED;
}

function hasDirectControlPlaneAuthority(engine, gateway) {
  const cdcService = typeof gateway.resolveCdcIntegrationService === LOCAL_STR_FUNCTION ?
    gateway.resolveCdcIntegrationService() :
    engine?.cdcIntegrationService;
  if (typeof cdcService?.executeAuthoritativeSystemTableRead === LOCAL_STR_FUNCTION) {
    return true;
  }
  return Boolean(engine?.getAuthoritativeControlPlaneView?.());
}

function hasRoutableSystemCatalogPartitions(engine, tableName) {
  if (SELF_ROUTED_AUTHORITY_TABLES.has(tableName)) return false;
  return [TABLES.TABLES, TABLES.PARTITIONS, TABLES.SERVICES].every(
    (catalogTable) => (engine?.getTablePartitions?.(catalogTable)?.length || 0) > 0,
  );
}

function isGatewayConfigured(gateway) {
  return Boolean(gateway && typeof gateway.readAuthoritativeRows === LOCAL_STR_FUNCTION);
}

function canReadGatewayForTableMetadata(engine, gateway, tableName) {
  if (!isGatewayConfigured(gateway)) return false;
  const boundEngine = typeof gateway.resolveSqlQueryEngine === LOCAL_STR_FUNCTION ?
    gateway.resolveSqlQueryEngine() :
    null;
  if (boundEngine !== engine) return true;
  return hasDirectControlPlaneAuthority(engine, gateway) ||
    hasRoutableSystemCatalogPartitions(engine, tableName);
}

function createRaceCleanupGuard(budgetMs, cancellationToken) {
  let timer = null;
  let unsubscribeCancel = null;
  const raceEntries = [];
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve({
        outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE,
        reason: METADATA_AUTHORITY_UNAVAILABLE_REASON.TIMEOUT,
        errorMessage: '',
      });
    }, budgetMs);
  });
  raceEntries.push(timeoutPromise);
  if (typeof cancellationToken?.onCancel === LOCAL_STR_FUNCTION) {
    const cancelPromise = new Promise((resolve) => {
      const cancelHandler = (reason) => {
        resolve({
          outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE,
          reason: METADATA_AUTHORITY_UNAVAILABLE_REASON.CANCELLED,
          errorMessage: typeof reason === LOCAL_STR_STRING ? reason : '',
        });
      };
      const off = cancellationToken.onCancel(cancelHandler);
      unsubscribeCancel =
        typeof off === LOCAL_STR_FUNCTION ?
          off :
          () => cancellationToken.offCancel?.(cancelHandler);
    });
    raceEntries.push(cancelPromise);
  }
  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (typeof unsubscribeCancel === LOCAL_STR_FUNCTION) {
      unsubscribeCancel();
      unsubscribeCancel = null;
    }
  };
  return {raceEntries, cleanup};
}

function rowMatchesTargetTable(row, targetName) {
  return (row.table_name && row.table_name === targetName) ||
    (row.table_id && row.table_id === targetName);
}

function hasMismatchedTableRow(rows, targetName) {
  if (typeof targetName !== LOCAL_STR_STRING || targetName.length === 0) return false;
  for (const row of rows) {
    if (row && typeof row === LOCAL_STR_OBJECT) {
      if (rowMatchesTargetTable(row, targetName)) continue;
      const rowName = row.table_name || row.table_id;
      if (typeof rowName === LOCAL_STR_STRING && rowName !== targetName) return true;
    }
  }
  return false;
}

function hasMismatchedPartitionRow(rows, targetName) {
  if (typeof targetName !== LOCAL_STR_STRING || targetName.length === 0) return false;
  for (const row of rows) {
    if (row && typeof row === LOCAL_STR_OBJECT &&
        typeof row.table_name === LOCAL_STR_STRING && row.table_name !== targetName) {
      return true;
    }
  }
  return false;
}

const isDegradedOrIncomplete = (r) => !r || r.success === false || !Array.isArray(r.rows) ||
  r.partial === true || r.degraded === true || r.rowSetComplete === false;

function isInvalidCatalogReadResult(result, expectedSystemTable, targetName) {
  if (isDegradedOrIncomplete(result)) return true;
  const expectedPartitionId = INITIAL_PARTITION_IDS[expectedSystemTable] || null;
  if (result.readAuthorityWitness) {
    if (!isValidLeaderReadAuthorityWitness(result.readAuthorityWitness, expectedPartitionId)) {
      return true;
    }
  } else if (result.rowSetComplete === true) {
    return true;
  }
  if (expectedSystemTable === TABLES.TABLES && hasMismatchedTableRow(result.rows, targetName)) {
    return true;
  }
  if (expectedSystemTable === TABLES.PARTITIONS &&
      hasMismatchedPartitionRow(result.rows, targetName)) {
    return true;
  }
  return false;
}

function buildFailedBatchOutcome(result) {
  const errorText = String(result?.error || '');
  return {
    outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE,
    reason: classifyFailureReason(errorText, result?.errorCode),
    errorMessage: errorText,
  };
}

function evaluateAuthoritativeReadBatch(results, targetName = null) {
  if (!Array.isArray(results) || results.length < REQUIRED_CATALOG_RESULT_COUNT) {
    return {
      outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE,
      reason: METADATA_AUTHORITY_UNAVAILABLE_REASON.AUTHORITY_READ_FAILED,
      errorMessage: '',
    };
  }
  const [tableResult, partitionResult, serviceResult] = results;
  if (isInvalidCatalogReadResult(tableResult, TABLES.TABLES, targetName)) {
    return buildFailedBatchOutcome(tableResult);
  }
  if (isInvalidCatalogReadResult(partitionResult, TABLES.PARTITIONS, targetName)) {
    return buildFailedBatchOutcome(partitionResult);
  }
  if (isInvalidCatalogReadResult(serviceResult, TABLES.SERVICES, null)) {
    return buildFailedBatchOutcome(serviceResult);
  }
  return {outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND, results};
}

function resolvePreflightFetchState(engine, queryOptions) {
  const cancellationToken = queryOptions?.cancellationToken || null;
  if (isCancellationRequested(cancellationToken)) {
    return {
      earlyOutcome: {
        outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE,
        reason: METADATA_AUTHORITY_UNAVAILABLE_REASON.CANCELLED,
        errorMessage: String(cancellationToken?.getReason?.() || ''),
      },
    };
  }
  const budgetMs = resolveRemainingLookupBudgetMs(engine, queryOptions);
  return budgetMs <= 0 ?
    {
      earlyOutcome: {
        outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE,
        reason: METADATA_AUTHORITY_UNAVAILABLE_REASON.TIMEOUT,
        errorMessage: '',
      },
    } :
    {budgetMs, cancellationToken};
}

function buildCaughtFetchOutcome(error, cancellationToken) {
  const message = String(error?.message || error || '');
  return {
    outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE,
    reason: isCancellationRequested(cancellationToken) ?
      METADATA_AUTHORITY_UNAVAILABLE_REASON.CANCELLED :
      classifyFailureReason(message, error?.code || error?.errorCode),
    errorMessage: message,
  };
}

async function runAuthoritativeCatalogReadSequence(
  gateway, targetName, readOptions, resolveRemainingMs,
) {
  const tableResult = await gateway.readAuthoritativeRows(
    TABLES.TABLES, LOOKUP_TABLE_SQL, [targetName], readOptions,
  );
  const remainingMs = resolveRemainingMs();
  if (remainingMs !== null && remainingMs <= 0) {
    return {
      outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE,
      reason: METADATA_AUTHORITY_UNAVAILABLE_REASON.TIMEOUT,
      errorMessage: '',
    };
  }
  const followUpOptions = remainingMs !== null ?
    {...readOptions, timeoutMs: remainingMs} :
    readOptions;
  const [partitionResult, serviceResult] = await Promise.all([
    gateway.readAuthoritativeRows(
      TABLES.PARTITIONS, LOOKUP_PARTITIONS_SQL, [targetName], followUpOptions,
    ),
    gateway.readAuthoritativeRows(
      TABLES.SERVICES, LOOKUP_SERVICES_SQL, [], followUpOptions,
    ),
  ]);
  return evaluateAuthoritativeReadBatch(
    [tableResult, partitionResult, serviceResult], targetName,
  );
}

function startAuthoritativeCatalogReads(gateway, targetName, readOptions, resolveRemainingMs) {
  const fetchPromise = runAuthoritativeCatalogReadSequence(
    gateway, targetName, readOptions, resolveRemainingMs,
  );
  fetchPromise.catch(() => {});
  return fetchPromise;
}

async function fetchAuthoritativeTableRows(
  engine, gateway, targetName, queryOptions = {},
) {
  const preflight = resolvePreflightFetchState(engine, queryOptions);
  if (preflight.earlyOutcome) return preflight.earlyOutcome;
  const {budgetMs, cancellationToken} = preflight;
  const readOptions = {
    authoritativeReadMode:
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_CONFIRM_EMPTY_WITH_OWNER_RPC,
    leaderMode: CONTROL_PLANE_READ_LEADER_MODE.REQUIRED,
    timeoutMs: budgetMs,
    ...(cancellationToken ? {cancellationToken} : {}),
  };
  const fetchBudget = createTimeoutBudget({
    configuredBudgetMs: budgetMs,
    now: engine?.nowFn,
  });
  const resolveRemainingMs = () => Math.min(
    resolveRemainingLookupBudgetMs(engine, queryOptions),
    Math.floor(getRemainingBudgetMs(fetchBudget, {now: engine?.nowFn})),
  );
  const {raceEntries, cleanup} = createRaceCleanupGuard(budgetMs, cancellationToken);
  try {
    const fetchPromise = startAuthoritativeCatalogReads(
      gateway, targetName, readOptions, resolveRemainingMs,
    );
    return await Promise.race([fetchPromise, ...raceEntries]);
  } catch (error) {
    return buildCaughtFetchOutcome(error, cancellationToken);
  } finally {
    cleanup();
  }
}

function findCachedRowByField(store, tableName, keyField, key) {
  if (key === undefined || key === null) return null;
  if (typeof store.find === LOCAL_STR_FUNCTION) {
    return store.find(tableName, (c) => c?.[keyField] === key) || null;
  }
  if (typeof store.getAll === LOCAL_STR_FUNCTION) {
    return (store.getAll(tableName) || []).find((c) => c?.[keyField] === key) || null;
  }
  return null;
}

function findExistingCachedRow(store, tableName, row) {
  if (!store || !row || typeof row !== LOCAL_STR_OBJECT) return null;
  const key = resolveSystemCacheRowKey(tableName, row);
  if (typeof key === LOCAL_STR_STRING && key.length > 0 &&
      typeof store.get === LOCAL_STR_FUNCTION) {
    const direct = store.get(tableName, key);
    if (direct) return direct;
  }
  return findCachedRowByField(store, tableName, getSystemCachePrimaryKeyField(tableName), key);
}

function filterChangedRows(store, tableName, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows.filter((row) => {
    if (!row || typeof row !== LOCAL_STR_OBJECT) return false;
    const existingRow = findExistingCachedRow(store, tableName, row);
    return !existingRow || !areAuthoritativeSystemTableCacheRowsEqual(tableName, existingRow, row);
  });
}

function resolveBatchObservedAtMs(results) {
  if (!Array.isArray(results)) return null;
  const timestamps = results
    .map((r) => r?.readAuthorityWitness?.observedAtMs)
    .filter((t) => Number.isFinite(t) && t >= 0);
  return timestamps.length > 0 ? Math.max(...timestamps) : null;
}

function applyTableResultToStore(store, gateway, tableName, result, options = {}) {
  const changedRows = filterChangedRows(store, tableName, result?.rows);
  if (changedRows.length === 0) return false;
  return applyAuthoritativeSystemTableRowsToCache(gateway, store, tableName, changedRows, options);
}

function authorityOptionsFor(batchObservedAtMs, result) {
  const witness = result?.readAuthorityWitness || null;
  const ownObserved = witness && Number.isFinite(witness.observedAtMs) &&
      witness.observedAtMs >= 0 ? witness.observedAtMs : batchObservedAtMs;
  return {authoritativeObservedAtMs: ownObserved, readAuthorityWitness: witness};
}

function applyAuthoritativeRowsToStore(store, gateway, results, tableName = null) {
  if (!Array.isArray(results)) return false;
  const observedAtMs = resolveBatchObservedAtMs(results);
  const evicted = evictAbsentCatalogRowsFromBatch({
    store, gateway, tableName, results, observedAtMs,
    isInvalidCatalogReadResult, authorityOptionsFor,
  });
  const [tableResult, partitionResult, serviceResult] = results;
  // Apply PARTITIONS and SERVICES before TABLES so concurrent readers never observe an
  // advanced active_partition_version before its partition rows and replica endpoints exist.
  const partitionApplied = applyTableResultToStore(
    store, gateway, TABLES.PARTITIONS, partitionResult,
    authorityOptionsFor(observedAtMs, partitionResult));
  const serviceApplied = applyTableResultToStore(
    store, gateway, TABLES.SERVICES, serviceResult,
    authorityOptionsFor(observedAtMs, serviceResult));
  const tableApplied = applyTableResultToStore(
    store, gateway, TABLES.TABLES, tableResult,
    authorityOptionsFor(observedAtMs, tableResult));
  return evicted || partitionApplied || serviceApplied || tableApplied;
}

function hasAnyRowInResult(result) {
  return Array.isArray(result?.rows) && result.rows.length > 0;
}

function resolveStoreAndGateway(engine) {
  const gateway = engine?.getControlPlaneSystemTableGateway?.() ||
    engine?.controlPlaneSystemTableGateway || null;
  const store = engine?.cdcIntegrationService?.cacheMutationTarget ||
    engine?.systemCache || null;
  return {gateway, store};
}

function settleUnreadableGatewayOutcome(engine, gateway, tableName) {
  const tableInfo = engine?.getTableInfo?.(tableName) || null;
  if (hasCompleteTablePartitions(engine, tableName, tableInfo)) {
    return buildFoundRefreshResult(false);
  }
  if (isGatewayConfigured(gateway) || Boolean(tableInfo)) {
    return buildUnavailableRefreshResult(
      tableName, METADATA_AUTHORITY_UNAVAILABLE_REASON.AUTHORITY_READ_FAILED);
  }
  return buildAbsentRefreshResult(tableName);
}

function settleFetchedMetadataOutcome(engine, store, gateway, context) {
  const {tableName, fetchOutcome} = context;
  if (fetchOutcome.outcome === METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE) {
    return buildUnavailableRefreshResult(tableName, fetchOutcome.reason, fetchOutcome.errorMessage);
  }
  const [tableResult] = fetchOutcome.results;
  if (!hasAnyRowInResult(tableResult)) {
    applyAuthoritativeRowsToStore(store, gateway, fetchOutcome.results, tableName);
    return buildAbsentRefreshResult(tableName);
  }
  const applied = applyAuthoritativeRowsToStore(store, gateway, fetchOutcome.results, tableName);
  const tableInfo = engine?.getTableInfo?.(tableName);
  const partitions = engine?.getTablePartitions?.(tableName) || [];
  const completeness = evaluateTablePartitionMapCompleteness(
    tableInfo, partitions, {tableName},
  );
  if (!tableInfo || !completeness.complete) {
    return buildUnavailableRefreshResult(
      tableName, METADATA_AUTHORITY_UNAVAILABLE_REASON.AUTHORITY_READ_FAILED, '',
      {incompletePartitionMap: true, completeness},
    );
  }
  return buildFoundRefreshResult(applied);
}

function waitStraddleRetryDelay(delayMs, cancellationToken) {
  if (isCancellationRequested(cancellationToken) || delayMs <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let off = null;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      off?.();
      resolve(ok);
    };
    const timer = setTimeout(() => done(true), delayMs);
    const cancel = () => {
      clearTimeout(timer);
      done(false);
    };
    const unsubscribe = cancellationToken?.onCancel?.(cancel);
    off = unsubscribe ? () => unsubscribe() : () => cancellationToken?.offCancel?.(cancel);
  });
}

async function fetchAndSettleWithStraddleBound(
  engine, store, gateway, tableName, lookupOptions, attempt = 1,
) {
  const fetchOutcome = await fetchAuthoritativeTableRows(engine, gateway, tableName, lookupOptions);
  const settled = settleFetchedMetadataOutcome(engine, store, gateway, {tableName, fetchOutcome});
  if (!settled.incompletePartitionMap || attempt >= MAX_STRADDLE_REFRESH_ATTEMPTS) return settled;
  const remainingMs = resolveRemainingLookupBudgetMs(engine, lookupOptions);
  const delayMs = Math.min(STRADDLE_REFRESH_BACKOFF_MS, Math.max(0, remainingMs));
  const waited = await waitStraddleRetryDelay(delayMs, lookupOptions?.cancellationToken || null);
  if (!waited) return settled;
  return fetchAndSettleWithStraddleBound(
    engine, store, gateway, tableName, lookupOptions, attempt + 1);
}

async function refreshTableRoutingMetadataFromAuthority(
  engine, tableName, lookupOptions = {},
) {
  if (typeof tableName !== LOCAL_STR_STRING || tableName.length === 0) {
    return buildAbsentRefreshResult(String(tableName || ''));
  }
  const {gateway, store} = resolveStoreAndGateway(engine);
  if (!store || !canReadGatewayForTableMetadata(engine, gateway, tableName)) {
    return settleUnreadableGatewayOutcome(engine, gateway, tableName);
  }
  return fetchAndSettleWithStraddleBound(engine, store, gateway, tableName, lookupOptions, 1);
}

function hasRoutableTablePlan(tablePlan) {
  return Boolean(
    tablePlan &&
    Array.isArray(tablePlan.partitions) &&
    (tablePlan.partitions.length > 0 || tablePlan.prunedEmpty === true),
  );
}

function collectColdSelectTables(engine, ast, distributedPlan) {
  const coldTables = [];
  const seen = new Set();
  const addIfCold = (tableName, alias) => {
    if (typeof tableName !== LOCAL_STR_STRING || tableName.length === 0 || seen.has(tableName)) {
      return;
    }
    const plan = distributedPlan.tablePlans.get(alias || tableName) ||
      distributedPlan.tablePlans.get(tableName) || null;
    const tableInfo = engine.getTableInfo(tableName);
    if (!tableInfo || !hasRoutableTablePlan(plan) ||
        !hasCompleteTablePartitions(engine, tableName, tableInfo)) {
      seen.add(tableName);
      coldTables.push(tableName);
    }
  };
  if (hasSubqueryCteOrCompound(ast)) {
    for (const baseName of collectAllBaseTableNames(ast)) {
      addIfCold(baseName, baseName);
    }
    return coldTables;
  }
  addIfCold(ast.from.name, ast.from.alias || ast.from.name);
  for (const join of ast.joins || []) {
    const joinTableName = join.table?.name;
    if (joinTableName) addIfCold(joinTableName, join.table.alias || joinTableName);
  }
  return coldTables;
}

async function refreshColdSelectTables(engine, coldTables, queryOptions) {
  for (const coldTableName of coldTables) {
    const refreshResult = await engine.refreshTableRoutingMetadataFromAuthority(
      coldTableName, queryOptions);
    if (refreshResult.outcome !== METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND) {
      return refreshResult.failure;
    }
  }
  return null;
}

function validatePlannedSelectTable(engine, tableName, alias, distributedPlan) {
  const tableInfo = engine.getTableInfo(tableName);
  if (!tableInfo) return {errorResponse: buildTableNotFoundFailureResult(tableName)};
  const plan = distributedPlan.tablePlans.get(alias || tableName) ||
    distributedPlan.tablePlans.get(tableName) || null;
  if (!hasRoutableTablePlan(plan) || !hasCompleteTablePartitions(engine, tableName, tableInfo)) {
    return {
      errorResponse: buildUnavailableFailureResult(
        tableName, METADATA_AUTHORITY_UNAVAILABLE_REASON.AUTHORITY_READ_FAILED),
    };
  }
  return {plan};
}

function validatePlannedSelectRootAndJoins(engine, ast, distributedPlan) {
  if (hasSubqueryCteOrCompound(ast)) {
    const baseTables = collectAllBaseTableNames(ast);
    for (const baseName of baseTables) {
      const checked = validatePlannedSelectTable(engine, baseName, baseName, distributedPlan);
      if (checked.errorResponse) return checked;
    }
    const primaryName = baseTables.length > 0 ? baseTables[0] : null;
    return {rootPlan: distributedPlan.tablePlans.get(primaryName) || null};
  }
  const tableName = ast.from.name;
  const checked = validatePlannedSelectTable(
    engine, tableName, ast.from.alias || tableName, distributedPlan);
  if (checked.errorResponse) return checked;
  const joinErrorResponse = engine.validateSelectJoinPlans(ast, distributedPlan);
  return joinErrorResponse ? {errorResponse: joinErrorResponse} : {rootPlan: checked.plan};
}

async function resolveSelectExecutionPlanWithAuthorityRefresh(
  engine, ast, params, context = {},
) {
  const {sessionId, queryOptions = {}} = context;
  const baseTables = collectAllBaseTableNames(ast);
  const tableName = hasSubqueryCteOrCompound(ast) ?
    (baseTables.length > 0 ? baseTables[0] : null) :
    ast.from.name;
  const planningStartTimeMs = Date.now();
  let distributedPlan = engine.distributedQueryPlanner.planSelect(ast, params, {sessionId});
  const coldTables = collectColdSelectTables(engine, ast, distributedPlan);
  if (coldTables.length > 0) {
    const refreshFailure = await refreshColdSelectTables(engine, coldTables, queryOptions);
    if (refreshFailure) return {settled: true, response: refreshFailure};
    distributedPlan = engine.distributedQueryPlanner.planSelect(ast, params, {sessionId});
  }
  const planningDurationMs = Date.now() - planningStartTimeMs;
  const validation = validatePlannedSelectRootAndJoins(engine, ast, distributedPlan);
  if (validation.errorResponse) return {settled: true, response: validation.errorResponse};
  const tableInfo = engine.getTableInfo(tableName);
  const dualWriteMode = engine.isDualWriteModeActiveForTable(tableInfo);
  return {
    settled: false, distributedPlan, rootPlan: validation.rootPlan,
    tableInfo, dualWriteMode, planningDurationMs,
  };
}

function isWriteTableMetadataCold(engine, tableName, tableInfo, tablePlan) {
  return !tableInfo ||
    !hasRoutableTablePlan(tablePlan) ||
    !hasCompleteTablePartitions(engine, tableName, tableInfo);
}

async function resolveWriteExecutionPlanWithAuthorityRefresh(
  engine, ast, params, context = {},
) {
  const {sessionId, queryOptions = {}, planStatement} = context;
  const tableName = ast.table;
  const planningStartTimeMs = Date.now();
  let distributedPlan = planStatement(engine.distributedQueryPlanner, ast, params, {sessionId});
  let tableInfo = engine.getTableInfo(tableName);
  let tablePlan = distributedPlan.tablePlans.get(tableName) || null;
  if (isWriteTableMetadataCold(engine, tableName, tableInfo, tablePlan)) {
    const refreshResult = await engine.refreshTableRoutingMetadataFromAuthority(
      tableName, queryOptions);
    if (refreshResult.outcome !== METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND) {
      return {settled: true, response: refreshResult.failure};
    }
    distributedPlan = planStatement(engine.distributedQueryPlanner, ast, params, {sessionId});
    tableInfo = engine.getTableInfo(tableName);
    tablePlan = distributedPlan.tablePlans.get(tableName) || null;
  }
  const planningDurationMs = Date.now() - planningStartTimeMs;
  if (isWriteTableMetadataCold(engine, tableName, tableInfo, tablePlan)) {
    const response = tableInfo ?
      buildUnavailableFailureResult(
        tableName, METADATA_AUTHORITY_UNAVAILABLE_REASON.AUTHORITY_READ_FAILED) :
      buildTableNotFoundFailureResult(tableName);
    return {settled: true, response};
  }
  const dualWriteMigration = engine.getActiveDualWriteMigration(tableInfo);
  return {
    settled: false, distributedPlan, tablePlan, tableInfo, dualWriteMigration, planningDurationMs,
  };
}

export {
  METADATA_AUTHORITY_ERROR_CODE,
  METADATA_AUTHORITY_REFRESH_OUTCOME,
  METADATA_AUTHORITY_UNAVAILABLE_REASON,
  refreshTableRoutingMetadataFromAuthority,
  resolveSelectExecutionPlanWithAuthorityRefresh,
  resolveWriteExecutionPlanWithAuthorityRefresh,
};
