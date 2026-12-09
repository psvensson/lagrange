/**
 * Single canonical keyset-paginated reader for full-table authoritative
 * system-table reads.
 *
 * Uses the system-table primary-key metadata owned by
 * `src/cache/system-cache-key-descriptor.js` to execute deterministic ascending
 * keyset pages (`ORDER BY <pk> ASC LIMIT ?` / `WHERE (<pk>) > (<cursor>)`)
 * bounded well below `SERVICE_RESPONSE_MAX_FRAME_BYTES` (4 MiB), with adaptive
 * page-size halving on typed byte-budget/oversized refusals and a serving-
 * replica/leadership/appliedIndex consistency fence across pages.
 */

import {
  getSystemCachePrimaryKeyFields,
  hasSystemCacheKeyDescriptor,
  resolveSystemCacheRowMergeKey,
} from '../cache/system-cache-key-descriptor.js';
import {WIRE_SAFE_RESULT_MAX_BYTES} from '../constants/transport.js';
import {
  ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
} from '../transport/transport-error-codes.js';
import {QUERY_ERROR_CODE} from '../query/query-constants.js';
import {QUERY_RESULT_BUDGET_ERROR_CODE} from '../query/query-result-budget.js';
import {normalizeQueryBudget} from '../wasm-service/query-budget-constants.js';

const DEFAULT_PAGINATED_READ_PAGE_ROWS = 200;
const PAGE_SHRINK_DIVISOR = 2;
const MIN_PAGE_ROWS = 1;
const MAX_SWEEP_AUTHORITY_RESTARTS = 1;
const DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES = Math.floor(
  WIRE_SAFE_RESULT_MAX_BYTES / PAGE_SHRINK_DIVISOR,
);
const FULL_TABLE_SELECT_PATTERN =
  /^SELECT\s+\*\s+FROM\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+ORDER\s+BY\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(ASC|DESC))?)?\s*;?$/iu;
const DESC_ORDER_KEYWORD = 'DESC';
const MATCH_GROUP = Object.freeze({TABLE_NAME: 1, ORDER_COLUMN: 2, ORDER_DIRECTION: 3});
const SQL_TOKEN = Object.freeze({COLUMN_SEPARATOR: ', ', AND_SEPARATOR: ' AND ', OR_SEPARATOR: ' OR '});

const PAGINATED_SYSTEM_TABLE_READ_ERROR_CODE = Object.freeze({
  SWEEP_AUTHORITY_CHANGED: 'PAGINATED_READ_SWEEP_AUTHORITY_CHANGED',
  CURSOR_UNAVAILABLE: 'PAGINATED_READ_CURSOR_UNAVAILABLE',
  CURSOR_STALLED: 'PAGINATED_READ_CURSOR_STALLED',
});

const PAGINATED_SYSTEM_TABLE_READ_ERROR_MSG = Object.freeze({
  SWEEP_AUTHORITY_CHANGED:
    'Paginated authoritative system-table read aborted: serving replica or ' +
    'leadership changed mid-sweep',
  CURSOR_UNAVAILABLE:
    'Paginated system-table read aborted: row is missing declared primary-key cursor value',
  CURSOR_STALLED:
    'Paginated system-table read aborted: keyset cursor did not advance across pages',
});

const SQLITE_SORT_CLASS = Object.freeze({NULL: 0, NUMERIC: 1, TEXT: 2, BLOB: 3, OTHER: 4});

const SWEEP_WITNESS_IDENTITY_FIELDS = Object.freeze([
  'partitionId', 'servingNodeId', 'servingReplicaId', 'term', 'role',
]);
const SWEEP_STEP_OUTCOME = Object.freeze({
  CONTINUE: 'continue', RESTART: 'restart', RETURN: 'return',
});

function lookupSystemTablePrimaryKeyColumns(tableName) {
  return hasSystemCacheKeyDescriptor(tableName) ?
    getSystemCachePrimaryKeyFields(tableName) : null;
}

function parseUnpaginatedSystemTableFullRead(tableName, sql, params = []) {
  const pkColumns = lookupSystemTablePrimaryKeyColumns(tableName);
  if (!pkColumns || (Array.isArray(params) && params.length > 0)) return null;
  const trimmedSql = typeof sql === 'string' ? sql.trim() : '';
  if (trimmedSql.length === 0) return Object.freeze({tableName, pkColumns, orderBy: null});
  const match = trimmedSql.match(FULL_TABLE_SELECT_PATTERN);
  if (!match || match[MATCH_GROUP.TABLE_NAME] !== tableName) return null;
  const orderBy = match[MATCH_GROUP.ORDER_COLUMN] ?
    Object.freeze({
      column: match[MATCH_GROUP.ORDER_COLUMN],
      descending:
        String(match[MATCH_GROUP.ORDER_DIRECTION] || '').toUpperCase() ===
        DESC_ORDER_KEYWORD,
    }) :
    null;
  return Object.freeze({tableName, pkColumns, orderBy});
}

function buildCompositeKeysetBranch(pkColumns, cursor, index, params) {
  const conjuncts = [];
  for (let prev = 0; prev < index; prev += 1) {
    conjuncts.push(`${pkColumns[prev]} = ?`);
    params.push(cursor[prev]);
  }
  conjuncts.push(`${pkColumns[index]} > ?`);
  params.push(cursor[index]);
  return conjuncts.length === 1 ?
    conjuncts[0] :
    `(${conjuncts.join(SQL_TOKEN.AND_SEPARATOR)})`;
}

function buildCompositeKeysetPredicate(pkColumns, cursor) {
  const branches = [];
  const params = [];
  for (let index = 0; index < pkColumns.length; index += 1) {
    branches.push(buildCompositeKeysetBranch(pkColumns, cursor, index, params));
  }
  return {
    whereClause: `(${branches.join(SQL_TOKEN.OR_SEPARATOR)})`,
    params,
  };
}

function buildKeysetPageQuery(tableName, pkColumns, cursor, limit) {
  const orderByClause = pkColumns
    .map((column) => `${column} ASC`)
    .join(SQL_TOKEN.COLUMN_SEPARATOR);
  if (cursor === null) {
    return {
      sql: `SELECT * FROM ${tableName} ORDER BY ${orderByClause} LIMIT ?`,
      params: [limit],
    };
  }
  if (pkColumns.length === 1) {
    return {
      sql:
        `SELECT * FROM ${tableName} WHERE ${pkColumns[0]} > ? ` +
        `ORDER BY ${orderByClause} LIMIT ?`,
      params: [cursor[0], limit],
    };
  }
  // Lexical expansion is equivalent to SQLite row-value comparison on non-null
  // primary keys and round-trips cleanly through SQLParser and QueryExecutor.
  const {whereClause, params} = buildCompositeKeysetPredicate(pkColumns, cursor);
  return {
    sql:
      `SELECT * FROM ${tableName} WHERE ${whereClause} ` +
      `ORDER BY ${orderByClause} LIMIT ?`,
    params: [...params, limit],
  };
}

function isOversizedPageErrorCode(errorCode) {
  return (
    errorCode === QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED ||
    errorCode === ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE
  );
}

function isOversizedParticipantEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return false;
  }
  return isOversizedPageErrorCode(entry.errorCode) ||
    isOversizedPageErrorCode(entry.code);
}

function isOversizedPageFailure(result) {
  if (!result || typeof result !== 'object') {
    return false;
  }
  if (isOversizedPageErrorCode(result.errorCode) ||
      isOversizedPageErrorCode(result.code)) {
    return true;
  }
  if (result.errorCode !== QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE) {
    return false;
  }
  const participantFailures = Array.isArray(result.participantFailures) ?
    result.participantFailures :
    null;
  if (participantFailures && participantFailures.length > 0) {
    return participantFailures.every(isOversizedParticipantEntry);
  }
  return isOversizedParticipantEntry(result.firstFailedParticipant);
}

function extractCursorFromRow(pkColumns, row) {
  if (!row || typeof row !== 'object') {
    return null;
  }
  const cursor = [];
  for (const column of pkColumns) {
    const value = row[column];
    if (value === undefined || value === null) {
      return null;
    }
    cursor.push(value);
  }
  return cursor;
}

function sqliteSortClassOf(value) {
  if (value === null || value === undefined) return SQLITE_SORT_CLASS.NULL;
  if (typeof value === 'number' || typeof value === 'bigint') {
    return SQLITE_SORT_CLASS.NUMERIC;
  }
  if (typeof value === 'string') return SQLITE_SORT_CLASS.TEXT;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
    return SQLITE_SORT_CLASS.BLOB;
  }
  return SQLITE_SORT_CLASS.OTHER;
}

function compareSqliteOrderValues(left, right) {
  const leftClass = sqliteSortClassOf(left);
  const rightClass = sqliteSortClassOf(right);
  if (leftClass !== rightClass) return leftClass - rightClass;
  if (leftClass === SQLITE_SORT_CLASS.NULL) return 0;
  if (leftClass === SQLITE_SORT_CLASS.NUMERIC) {
    if (left < right) return -1;
    return left > right ? 1 : 0;
  }
  if (leftClass === SQLITE_SORT_CLASS.TEXT) {
    if (left < right) return -1;
    return left > right ? 1 : 0;
  }
  if (leftClass === SQLITE_SORT_CLASS.BLOB) {
    const leftBuf = Buffer.from(left.buffer, left.byteOffset, left.byteLength);
    const rightBuf = Buffer.from(right.buffer, right.byteOffset, right.byteLength);
    return Buffer.compare(leftBuf, rightBuf);
  }
  const leftText = String(left);
  const rightText = String(right);
  if (leftText < rightText) return -1;
  return leftText > rightText ? 1 : 0;
}

function compareCursors(leftCursor, rightCursor) {
  for (let index = 0; index < leftCursor.length; index += 1) {
    const cmp = compareSqliteOrderValues(leftCursor[index], rightCursor[index]);
    if (cmp !== 0) {
      return cmp;
    }
  }
  return 0;
}

function applyRequestedOrderBy(rows, orderBy) {
  if (!orderBy || rows.length <= 1) {
    return rows;
  }
  const direction = orderBy.descending ? -1 : 1;
  const column = orderBy.column;
  return [...rows].sort((left, right) => {
    return direction * compareSqliteOrderValues(left?.[column], right?.[column]);
  });
}

function hasWitnessObject(witness) {
  return Boolean(witness && typeof witness === 'object' && !Array.isArray(witness));
}

function hasSafeAppliedIndex(witness) {
  return Number.isSafeInteger(witness?.appliedIndex);
}

function haveSameSweepWitnessAuthority(baselineWitness, pageWitness) {
  return SWEEP_WITNESS_IDENTITY_FIELDS.every(
    (field) => baselineWitness[field] === pageWitness[field],
  );
}

function resolveMinimumAllowedAppliedIndex(baselineWitness, maxObservedAppliedIndex) {
  if (Number.isSafeInteger(maxObservedAppliedIndex)) {
    return maxObservedAppliedIndex;
  }
  if (hasSafeAppliedIndex(maxObservedAppliedIndex)) {
    return maxObservedAppliedIndex.appliedIndex;
  }
  return hasSafeAppliedIndex(baselineWitness) ?
    baselineWitness.appliedIndex :
    null;
}

function isAppliedIndexConsistent(baselineWitness, pageWitness, maxObservedAppliedIndex) {
  const minAllowedIndex = resolveMinimumAllowedAppliedIndex(
    baselineWitness, maxObservedAppliedIndex,
  );
  const pageHasIndex = hasSafeAppliedIndex(pageWitness);
  if (minAllowedIndex !== null && !pageHasIndex) return false;
  return !pageHasIndex || minAllowedIndex === null ||
    pageWitness.appliedIndex >= minAllowedIndex;
}

function areSweepWitnessesConsistent(baselineWitness, pageWitness, maxObservedAppliedIndex = null) {
  const hasBaseline = hasWitnessObject(baselineWitness);
  const hasPage = hasWitnessObject(pageWitness);
  if (hasBaseline !== hasPage) return false;
  if (!hasBaseline) return true;
  return haveSameSweepWitnessAuthority(baselineWitness, pageWitness) &&
    isAppliedIndexConsistent(baselineWitness, pageWitness, maxObservedAppliedIndex);
}

function haveConsistentParticipantNode(baselineResult, pageResult) {
  const baselineNode = baselineResult?.participantNodeId ?? null;
  const pageNode = pageResult?.participantNodeId ?? null;
  return baselineNode === null || pageNode === null || baselineNode === pageNode;
}

function isPageCompletenessConsistent(baselineResult, pageResult) {
  return baselineResult?.rowSetComplete !== true || pageResult?.rowSetComplete === true;
}

function areSweepPagesConsistent(baselineResult, pageResult, maxObservedAppliedIndex) {
  return areSweepWitnessesConsistent(
    baselineResult?.readAuthorityWitness ?? null,
    pageResult?.readAuthorityWitness ?? null,
    maxObservedAppliedIndex,
  ) &&
    haveConsistentParticipantNode(baselineResult, pageResult) &&
    isPageCompletenessConsistent(baselineResult, pageResult);
}

function stripSinglePagePayloadFields(result) {
  if (!result || typeof result !== 'object') return {};
  const {
    rowSet: _rowSet, rawRows: _rawRows, columns: _columns,
    byteLength: _byteLength, residentBytes: _residentBytes, ...rest
  } = result;
  return rest;
}

function buildPaginatedAbortResult(baseResult, errorCode, errorMessage, stats, extra = {}) {
  return {
    ...stripSinglePagePayloadFields(baseResult),
    ...extra,
    success: false,
    rows: [],
    count: 0,
    rowCount: 0,
    rowSetComplete: false,
    error: errorMessage,
    errorCode,
    paginationStats: Object.freeze({...stats, abortedReason: errorCode}),
  };
}

function appendUniquePageRows(tableName, targetRows, seenKeys, pageRows) {
  for (const row of pageRows) {
    const mergeKey = resolveSystemCacheRowMergeKey(tableName, row);
    if (mergeKey !== undefined) {
      const normalizedKey = String(mergeKey);
      if (seenKeys.has(normalizedKey)) {
        continue;
      }
      seenKeys.add(normalizedKey);
    }
    targetRows.push(row);
  }
}

function resolvePositivePageLimit(candidate, defaultLimit) {
  return Number.isSafeInteger(candidate) && candidate >= MIN_PAGE_ROWS ?
    candidate :
    defaultLimit;
}

function resolvePageByteBudgetBounds(requestedMaxBytes) {
  const maxAllowedPageBytes =
    Number.isSafeInteger(requestedMaxBytes) && requestedMaxBytes > 0 ?
      Math.min(requestedMaxBytes, WIRE_SAFE_RESULT_MAX_BYTES) :
      WIRE_SAFE_RESULT_MAX_BYTES;
  const initialPageMaxBytes = Math.min(
    maxAllowedPageBytes,
    DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES,
  );
  return {initialPageMaxBytes, maxAllowedPageBytes};
}

function createSweepState() {
  return {
    cursor: null,
    collectedRows: [],
    seenKeys: new Set(),
    baselineResult: null,
    baselineWitness: null,
    maxObservedAppliedIndex: null,
    allPagesComplete: true,
    pageCount: 0,
  };
}

function tryAdaptOversizedPage(budget) {
  if (budget.pageRows > MIN_PAGE_ROWS) {
    budget.pageRows = Math.max(
      MIN_PAGE_ROWS,
      Math.floor(budget.pageRows / PAGE_SHRINK_DIVISOR),
    );
    return true;
  }
  if (budget.pageMaxBytes < budget.maxAllowedPageBytes) {
    budget.pageMaxBytes = budget.maxAllowedPageBytes;
    return true;
  }
  return false;
}

function buildCompletedPaginatedResult(plan, sweep, budget, sweepRestarts) {
  const finalRows = applyRequestedOrderBy(sweep.collectedRows, plan.orderBy);
  const preserveSinglePageFields = sweep.pageCount === 1 && !plan.orderBy;
  const baseFields = preserveSinglePageFields ?
    {...sweep.baselineResult} :
    stripSinglePagePayloadFields(sweep.baselineResult);
  // Keep page 1's earliest witness & observation so cache sweeps never evict
  // rows written after page 1 was read.
  const witness = hasWitnessObject(sweep.baselineWitness) ?
    sweep.baselineWitness :
    null;
  const baselineWitnesses = Array.isArray(sweep.baselineResult?.readAuthorityWitnesses) ?
    sweep.baselineResult.readAuthorityWitnesses :
    null;
  const readAuthorityWitnesses = witness ?
    (baselineWitnesses && baselineWitnesses.length > 0 ? baselineWitnesses : [witness]) :
    (baselineWitnesses || []);
  return {
    ...baseFields,
    success: true,
    rows: finalRows,
    count: finalRows.length,
    rowCount: finalRows.length,
    rowSetComplete: sweep.allPagesComplete && sweep.baselineResult?.rowSetComplete === true,
    readAuthorityWitness: witness,
    readAuthorityWitnesses,
    paginationStats: Object.freeze({
      paginated: true,
      pageCount: sweep.pageCount,
      finalPageRows: budget.pageRows,
      sweepRestarts,
    }),
  };
}

function buildSweepStats(sweep, budget, sweepRestarts) {
  return {
    paginated: true,
    pageCount: sweep.pageCount,
    finalPageRows: budget.pageRows,
    sweepRestarts,
  };
}

function advanceSweepCursor(plan, sweep, pageRows, budget, sweepRestarts) {
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor = extractCursorFromRow(plan.pkColumns, lastRow);
  if (nextCursor === null) {
    return {
      errorResult: buildPaginatedAbortResult(
        sweep.baselineResult,
        PAGINATED_SYSTEM_TABLE_READ_ERROR_CODE.CURSOR_UNAVAILABLE,
        PAGINATED_SYSTEM_TABLE_READ_ERROR_MSG.CURSOR_UNAVAILABLE,
        buildSweepStats(sweep, budget, sweepRestarts),
      ),
    };
  }
  if (sweep.cursor !== null && compareCursors(nextCursor, sweep.cursor) <= 0) {
    return {
      errorResult: buildPaginatedAbortResult(
        sweep.baselineResult,
        PAGINATED_SYSTEM_TABLE_READ_ERROR_CODE.CURSOR_STALLED,
        PAGINATED_SYSTEM_TABLE_READ_ERROR_MSG.CURSOR_STALLED,
        buildSweepStats(sweep, budget, sweepRestarts),
      ),
    };
  }
  sweep.cursor = nextCursor;
  return {errorResult: null};
}

function resolveMaxSweepRestarts(requested) {
  if (Number.isSafeInteger(requested) && requested >= 0) {
    return requested;
  }
  return MAX_SWEEP_AUTHORITY_RESTARTS;
}

function buildSweepAuthorityChangedAbortResult(pageResult, sweep, budget, sweepRestarts) {
  return buildPaginatedAbortResult(
    pageResult,
    PAGINATED_SYSTEM_TABLE_READ_ERROR_CODE.SWEEP_AUTHORITY_CHANGED,
    PAGINATED_SYSTEM_TABLE_READ_ERROR_MSG.SWEEP_AUTHORITY_CHANGED,
    buildSweepStats(sweep, budget, sweepRestarts),
    {deferRetry: true},
  );
}

const SWEEP_CONTINUE_STEP = Object.freeze({outcome: SWEEP_STEP_OUTCOME.CONTINUE});
const SWEEP_RESTART_STEP = Object.freeze({outcome: SWEEP_STEP_OUTCOME.RESTART});

function buildSweepReturnStep(result) {
  return {outcome: SWEEP_STEP_OUTCOME.RETURN, result};
}

function recordObservedAppliedIndex(sweep, pageWitness) {
  if (!hasSafeAppliedIndex(pageWitness)) {
    return;
  }
  sweep.maxObservedAppliedIndex = sweep.maxObservedAppliedIndex === null ?
    pageWitness.appliedIndex :
    Math.max(sweep.maxObservedAppliedIndex, pageWitness.appliedIndex);
}

function validateAndRecordPageAuthority(
  sweep,
  pageResult,
  budget,
  sweepRestarts,
  maxSweepRestarts,
) {
  const pageWitness = hasWitnessObject(pageResult.readAuthorityWitness) ?
    pageResult.readAuthorityWitness :
    null;
  if (sweep.baselineResult === null) {
    sweep.baselineResult = pageResult;
    sweep.baselineWitness = pageWitness;
    recordObservedAppliedIndex(sweep, pageWitness);
    return SWEEP_CONTINUE_STEP;
  } else if (areSweepPagesConsistent(
    sweep.baselineResult,
    pageResult,
    sweep.maxObservedAppliedIndex,
  )) {
    recordObservedAppliedIndex(sweep, pageWitness);
    return SWEEP_CONTINUE_STEP;
  } else if (sweepRestarts < maxSweepRestarts) {
    return SWEEP_RESTART_STEP;
  }
  return buildSweepReturnStep(
    buildSweepAuthorityChangedAbortResult(pageResult, sweep, budget, sweepRestarts),
  );
}

function processSuccessfulSweepPage(
  plan,
  sweep,
  budget,
  pageResult,
  sweepRestarts,
  maxSweepRestarts,
) {
  const authorityStep = validateAndRecordPageAuthority(
    sweep, pageResult, budget, sweepRestarts, maxSweepRestarts,
  );
  if (authorityStep.outcome !== SWEEP_STEP_OUTCOME.CONTINUE) {
    return authorityStep;
  }
  const pageRows = Array.isArray(pageResult.rows) ? pageResult.rows : [];
  sweep.pageCount += 1;
  sweep.allPagesComplete =
    sweep.allPagesComplete &&
    pageResult.rowSetComplete === true &&
    pageResult.partial !== true;
  appendUniquePageRows(plan.tableName, sweep.collectedRows, sweep.seenKeys, pageRows);
  if (pageRows.length < budget.pageRows) {
    return buildSweepReturnStep(
      buildCompletedPaginatedResult(plan, sweep, budget, sweepRestarts),
    );
  }
  const cursorStep = advanceSweepCursor(plan, sweep, pageRows, budget, sweepRestarts);
  return cursorStep.errorResult !== null ?
    buildSweepReturnStep(cursorStep.errorResult) :
    SWEEP_CONTINUE_STEP;
}

function processFetchedSweepPage(
  plan,
  sweep,
  budget,
  pageResult,
  sweepRestarts,
  maxSweepRestarts,
) {
  if (pageResult === null) {
    return buildSweepReturnStep(null);
  } else if (pageResult?.success !== true) {
    return isOversizedPageFailure(pageResult) && tryAdaptOversizedPage(budget) ?
      SWEEP_CONTINUE_STEP :
      buildSweepReturnStep(pageResult);
  }
  return processSuccessfulSweepPage(
    plan, sweep, budget, pageResult, sweepRestarts, maxSweepRestarts,
  );
}

/**
 * Execute one full-table system-table read across deterministic keyset pages.
 *
 * @param {{tableName: string, pkColumns: readonly string[], orderBy: Object|null}} plan
 * @param {Function} fetchPage - `async (sql, params, pageQueryOptions) => result | null`.
 * @param {Object} [options={}]
 * @param {number} [options.pageRows] - Initial rows per page (default 200).
 * @param {number} [options.pageMaxBytes] - Requested per-page byte budget ceiling.
 * @param {number} [options.maxSweepRestarts] - Allowed full-sweep restarts on authority change.
 * @return {Promise<Object|null>} Combined result matching single-query contract, or null
 *   if `fetchPage` returned null (arm declined).
 */
async function executePaginatedSystemTableRead(plan, fetchPage, options = {}) {
  const {initialPageMaxBytes, maxAllowedPageBytes} = resolvePageByteBudgetBounds(
    options?.pageMaxBytes,
  );
  const budget = {
    pageRows: resolvePositivePageLimit(
      options?.pageRows,
      DEFAULT_PAGINATED_READ_PAGE_ROWS,
    ),
    pageMaxBytes: initialPageMaxBytes,
    maxAllowedPageBytes,
  };
  const maxSweepRestarts = resolveMaxSweepRestarts(options?.maxSweepRestarts);

  let sweepRestarts = 0;
  let sweep = createSweepState();

  while (true) {
    const {sql: pageSql, params: pageParams} = buildKeysetPageQuery(
      plan.tableName,
      plan.pkColumns,
      sweep.cursor,
      budget.pageRows,
    );
    const pageResult = await fetchPage(pageSql, pageParams, {
      resultMaxBytes: budget.pageMaxBytes,
      resultMaxRows: budget.pageRows,
      pageNumber: sweep.pageCount + 1,
    });
    const step = processFetchedSweepPage(
      plan, sweep, budget, pageResult, sweepRestarts, maxSweepRestarts,
    );
    if (step.outcome === SWEEP_STEP_OUTCOME.RETURN) {
      return step.result;
    }
    if (step.outcome === SWEEP_STEP_OUTCOME.RESTART) {
      sweepRestarts += 1;
      sweep = createSweepState();
    }
  }
}

function buildSqlEnginePageQueryOptions(baseOptions, pageQueryOptions) {
  const base =
    baseOptions && typeof baseOptions === 'object' ? baseOptions : {};
  const existingBudgets =
    base.budgets && typeof base.budgets === 'object' ? base.budgets : {};
  return {
    ...base,
    budgets: normalizeQueryBudget({
      ...existingBudgets,
      RESULT_MAX_BYTES: pageQueryOptions.resultMaxBytes,
      RESULT_MAX_ROWS: pageQueryOptions.resultMaxRows,
    }),
    resultMaxBytes: pageQueryOptions.resultMaxBytes,
    resultMaxRows: pageQueryOptions.resultMaxRows,
  };
}

function withPaginatedReadQueryOptions(baseOptions, pageQueryOptions) {
  const existing =
    baseOptions?.queryOptions && typeof baseOptions.queryOptions === 'object' ?
      baseOptions.queryOptions : {};
  return {
    ...baseOptions,
    queryOptions: buildSqlEnginePageQueryOptions(existing, pageQueryOptions),
  };
}

function resolveStrictestPositiveLimit(firstLimit, secondLimit) {
  const hasFirst = Number.isSafeInteger(firstLimit) && firstLimit > 0;
  const hasSecond = Number.isSafeInteger(secondLimit) && secondLimit > 0;
  if (hasFirst && hasSecond) {
    return Math.min(firstLimit, secondLimit);
  }
  if (hasFirst) {
    return firstLimit;
  }
  return hasSecond ? secondLimit : undefined;
}

function resolveRequestedPageMaxBytes(queryOptions) {
  return resolveStrictestPositiveLimit(
    queryOptions?.resultMaxBytes,
    queryOptions?.budgets?.RESULT_MAX_BYTES,
  );
}

function executeAuthoritativeReadWithPagination(
  fullTablePlan,
  statement,
  params,
  baseOptions,
  executeSingle,
) {
  if (!fullTablePlan) {
    return executeSingle(statement, params, baseOptions);
  }
  return executePaginatedSystemTableRead(
    fullTablePlan,
    (pageSql, pageParams, pageQueryOptions) => executeSingle(
      pageSql,
      pageParams,
      withPaginatedReadQueryOptions(baseOptions, pageQueryOptions),
    ),
    {
      pageMaxBytes: resolveRequestedPageMaxBytes(baseOptions?.queryOptions),
      pageRows: baseOptions?.queryOptions?.pageRows,
    },
  );
}

function executeSqlEngineReadWithPagination(
  sqlQueryEngine,
  tableName,
  sql,
  params = [],
  queryOptions = {},
) {
  const fullTablePlan = parseUnpaginatedSystemTableFullRead(
    tableName,
    sql,
    params,
  );
  if (!fullTablePlan) {
    return sqlQueryEngine.executeQuery(sql, params, queryOptions);
  }
  return executePaginatedSystemTableRead(
    fullTablePlan,
    (pageSql, pageParams, pageQueryOptions) => sqlQueryEngine.executeQuery(
      pageSql,
      pageParams,
      buildSqlEnginePageQueryOptions(queryOptions, pageQueryOptions),
    ),
    {
      pageMaxBytes: resolveRequestedPageMaxBytes(queryOptions),
      pageRows: queryOptions?.pageRows,
    },
  );
}

export {
  DEFAULT_PAGINATED_READ_PAGE_MAX_BYTES,
  DEFAULT_PAGINATED_READ_PAGE_ROWS,
  PAGINATED_SYSTEM_TABLE_READ_ERROR_CODE,
  PAGINATED_SYSTEM_TABLE_READ_ERROR_MSG,
  areSweepWitnessesConsistent,
  buildKeysetPageQuery,
  buildSqlEnginePageQueryOptions,
  executeAuthoritativeReadWithPagination,
  executePaginatedSystemTableRead,
  executeSqlEngineReadWithPagination,
  isOversizedPageFailure,
  parseUnpaginatedSystemTableFullRead,
};
