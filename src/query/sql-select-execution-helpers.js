/**
 * Helper routines for select query execution, FROM-less SELECT evaluation in
 * CoordinatorMergeSession, and wait reporting.
 *
 * @module query/sql-select-execution-helpers
 */

import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {CoordinatorMergeSession} from './distributed/coordinator-merge-session.js';
import {
  assertQueryParametersBound,
  createParameterResolver,
  resolveExpectedOutputColumns,
} from './distributed/distributed-select-fanout-plan.js';
import {renderSelectWithParameters} from './sql-statement-renderer.js';
import {
  attachLazyPresentedRows,
  defineLazyRowObjectsGetter,
  getResultRowCount,
  hasLazyRowsProperty,
  presentRawSqlRows,
  presentSqlRowObjects,
} from './sql-value-presentation.js';

const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_NUMBER = 'number';
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_BINARY = 'binary';
const LOCAL_STR_EQUALS = '=';
const LOCAL_STR_IN = 'in';
const LOCAL_STR_COLUMN_REF = 'column_ref';
const LOCAL_STR_WAIT_FOR_CONDITION = 'wait_for_condition';
const AST_EXPR_TYPE = Object.freeze({
  AGGREGATE: 'aggregate',
  FUNCTION_CALL: 'function_call',
  LITERAL: 'literal',
  PARAMETER: 'parameter',
  SUBQUERY: 'subquery',
  EXISTS: 'exists',
});
const AGGREGATE_FUNCTION_NAMES = new Set([
  'COUNT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'TOTAL',
  'GROUP_CONCAT',
  'STRING_AGG',
  'JSON_GROUP_ARRAY',
  'JSON_GROUP_OBJECT',
]);
const CHILD_EXPR_KEYS = Object.freeze([
  'argument',
  'args',
  'left',
  'right',
  'operand',
  'expression',
  'value',
  'values',
  'cases',
  'conditions',
  'when',
  'then',
  'thenExpression',
  'else',
  'elseExpr',
  'low',
  'high',
  'pattern',
  'escape',
  'query',
  'subquery',
  'filter',
  'over',
  'orderBy',
  'partitionBy',
]);

function isAggregateOrSubqueryNode(node) {
  if (
    node.type === AST_EXPR_TYPE.AGGREGATE ||
    node.type === AST_EXPR_TYPE.SUBQUERY ||
    node.type === AST_EXPR_TYPE.EXISTS ||
    Boolean(node.over)
  ) {
    return true;
  }
  return node.type === AST_EXPR_TYPE.FUNCTION_CALL &&
    AGGREGATE_FUNCTION_NAMES.has(String(node.name || '').toUpperCase());
}

function containsAggregateExpression(node) {
  if (!node || typeof node !== LOCAL_STR_OBJECT) {
    return false;
  }
  if (Array.isArray(node)) {
    return node.some(containsAggregateExpression);
  }
  if (isAggregateOrSubqueryNode(node)) {
    return true;
  }
  return CHILD_EXPR_KEYS.some(
    (key) => node[key] !== undefined && containsAggregateExpression(node[key]),
  );
}

function hasGroupedOrCompoundClause(ast) {
  return ast?.distinct === true ||
    (Array.isArray(ast?.groupBy) && ast.groupBy.length > 0) ||
    Boolean(ast?.having) ||
    Boolean(ast?.setOperation) ||
    (Array.isArray(ast?.ctes) && ast.ctes.length > 0);
}

function hasAggregateOrSubqueryExpression(ast) {
  return (Array.isArray(ast?.columns) &&
      ast.columns.some((col) => containsAggregateExpression(col?.expression))) ||
    (Array.isArray(ast?.orderBy) &&
      ast.orderBy.some((term) => containsAggregateExpression(term?.expression))) ||
    containsAggregateExpression(ast?.where);
}

/**
 * Whether a SELECT AST aggregates, groups, deduplicates, uses subqueries or
 * window functions, or compounds rows, making local follower confirm-empty or
 * primary-key row merging unsound.
 *
 * @param {Object|null} ast - Parsed SELECT AST.
 * @return {boolean}
 */
export function isAggregateOrGroupedSystemTableSelect(ast) {
  return hasGroupedOrCompoundClause(ast) || hasAggregateOrSubqueryExpression(ast);
}

/**
 * Whether a LIMIT/OFFSET clause can suppress expected rows (e.g. LIMIT 0,
 * parameterized LIMIT/OFFSET, non-zero OFFSET, or LIMIT < minimumRows).
 *
 * @param {Object|null} ast - Parsed SELECT AST.
 * @param {number} [minimumRows=1] - Minimum rows expected without truncation.
 * @return {boolean}
 */
export function hasSuppressiveLimitClause(ast, minimumRows = 1) {
  const limit = ast?.limit;
  if (!limit) {
    return false;
  }
  if (
    limit.offset !== null &&
    limit.offset !== undefined &&
    (typeof limit.offset !== LOCAL_STR_NUMBER || limit.offset !== 0)
  ) {
    return true;
  }
  return typeof limit.count !== LOCAL_STR_NUMBER || limit.count < minimumRows;
}

function isBoundLookupNode(expression) {
  return expression?.type === AST_EXPR_TYPE.LITERAL ||
    expression?.type === AST_EXPR_TYPE.PARAMETER;
}

function isPrimaryKeyRefNode(expression, tableName, tableAlias, pkColumn) {
  if (!expression || expression.type !== LOCAL_STR_COLUMN_REF ||
      expression.column !== pkColumn) {
    return false;
  }
  return expression.table === null ||
    expression.table === undefined ||
    expression.table === tableName ||
    expression.table === tableAlias;
}

function resolveLiteralLookupValue(expression) {
  const valid = expression.value !== null && expression.value !== undefined;
  return {resolved: valid, value: valid ? expression.value : undefined};
}

function resolveParameterLookupValue(expression, params) {
  const idx = expression.index;
  if (!Number.isSafeInteger(idx) || !Array.isArray(params) ||
      idx < 0 || idx >= params.length) {
    return {resolved: false, value: undefined};
  }
  const val = params[idx];
  const valid = val !== null && val !== undefined;
  return {resolved: valid, value: valid ? val : undefined};
}

function resolveBoundLookupValue(expression, params) {
  if (expression?.type === AST_EXPR_TYPE.LITERAL) {
    return resolveLiteralLookupValue(expression);
  }
  if (expression?.type === AST_EXPR_TYPE.PARAMETER) {
    return resolveParameterLookupValue(expression, params);
  }
  return {resolved: false, value: undefined};
}

/**
 * Count distinct non-null key values bound in a `WHERE pk IN (...)` predicate.
 * Returns null when any element is null, undefined, or unresolvable (fail closed).
 *
 * @param {Array<Object>} values - IN list AST expression nodes.
 * @param {Array<*>} params - Bound query parameters.
 * @return {number|null} Unique key count, or null if not safely determinable.
 */
function resolveBoundedInUniqueKeyCount(values, params) {
  if (!Array.isArray(values) || values.length === 0) {
    return null;
  }
  const uniqueKeys = new Set();
  for (const expr of values) {
    const resolved = resolveBoundLookupValue(expr, params);
    if (!resolved.resolved) {
      return null;
    }
    uniqueKeys.add(`${typeof resolved.value}:${String(resolved.value)}`);
  }
  return uniqueKeys.size > 0 ? uniqueKeys.size : null;
}

function isPrimaryKeyEqualityWhere(whereClause, tableName, tableAlias, pkColumn) {
  return whereClause.type === LOCAL_STR_BINARY &&
    whereClause.operator === LOCAL_STR_EQUALS &&
    isPrimaryKeyRefNode(whereClause.left, tableName, tableAlias, pkColumn) &&
    isBoundLookupNode(whereClause.right);
}

function isPrimaryKeyInWhere(whereClause, tableName, tableAlias, pkColumn) {
  return whereClause.type === LOCAL_STR_IN &&
    whereClause.negated !== true &&
    isPrimaryKeyRefNode(whereClause.expression, tableName, tableAlias, pkColumn) &&
    Array.isArray(whereClause.values) &&
    whereClause.values.length > 0 &&
    whereClause.values.every(isBoundLookupNode);
}

/**
 * Determine whether one system-table SELECT is a bounded single-PK lookup
 * eligible for owner-RPC confirm-empty protection (never aggregates, GROUP BY,
 * HAVING, DISTINCT, or LIMIT 0).
 *
 * @param {string} tableName
 * @param {Object} ast
 * @param {string[]} primaryKeyColumns
 * @return {boolean}
 */
export function shouldConfirmEmptySystemTableLookup(
  tableName,
  ast,
  primaryKeyColumns,
) {
  if (
    isAggregateOrGroupedSystemTableSelect(ast) ||
    hasSuppressiveLimitClause(ast, 1) ||
    primaryKeyColumns.length !== 1
  ) {
    return false;
  }
  const whereClause = ast?.where || null;
  if (!whereClause || typeof whereClause !== LOCAL_STR_OBJECT) {
    return false;
  }
  const pkColumn = primaryKeyColumns[0];
  const tableAlias = ast?.from?.alias || null;
  return isPrimaryKeyEqualityWhere(whereClause, tableName, tableAlias, pkColumn) ||
    isPrimaryKeyInWhere(whereClause, tableName, tableAlias, pkColumn);
}

/**
 * Resolve the expected unique primary-key count for a confirm-empty lookup, or
 * null when the query is not safely eligible (forcing routed/leader execution).
 *
 * @param {string} tableName
 * @param {Object} ast
 * @param {string[]} primaryKeyColumns
 * @param {Array<*>} params
 * @return {number|null}
 */
export function resolveConfirmEmptyExpectedUniqueKeyCount(
  tableName,
  ast,
  primaryKeyColumns,
  params,
) {
  if (!shouldConfirmEmptySystemTableLookup(tableName, ast, primaryKeyColumns)) {
    return null;
  }
  if (ast.where.type === LOCAL_STR_BINARY) {
    return 1;
  }
  const keyCount = resolveBoundedInUniqueKeyCount(ast.where.values, params);
  return keyCount !== null && !hasSuppressiveLimitClause(ast, keyCount) ?
    keyCount :
    null;
}

/**
 * Read the caller's last-observed state at expiry.
 *
 * @param {Function|undefined} observe
 * @return {Object|null}
 */
function observeConditionWait(observe) {
  if (typeof observe !== LOCAL_STR_FUNCTION) {
    return null;
  }
  try {
    return observe();
  } catch (observeError) {
    return {observeError: observeError?.message || String(observeError)};
  }
}

/**
 * Report one spent waitForCondition bound.
 *
 * @param {Object} engine - SQL query engine.
 * @param {Object} spent - Spent context.
 */
export function reportConditionWaitSpent(engine, spent) {
  const options = spent.timeoutOptions;
  const observed = observeConditionWait(options.observe);
  reportWaitBoundSpent(engine.logger, {
    wait: options.nestedOperation || LOCAL_STR_WAIT_FOR_CONDITION,
    awaited: spent.timeoutError,
    boundMs: spent.budget?.configuredBudgetMs,
    elapsedMs: (engine.nowFn || Date.now)() - spent.budget?.startedAtMs,
    lastObserved: {
      predicateSatisfied: false,
      polls: spent.polls,
      classification: spent.error.timeoutClassification?.classification,
      ...observed,
    },
    scope: options.scope,
  });
  spent.error.waitBoundSpentReported = true;
}

function buildBudgetExecutionLimits(budgets) {
  return {
    budgets,
    memoryLimitBytes: budgets?.MEMORY_LIMIT_BYTES,
    mergeInputMaxRows: budgets?.MERGE_INPUT_MAX_ROWS,
    resultMaxBytes: budgets?.RESULT_MAX_BYTES,
    resultMaxRows: budgets?.RESULT_MAX_ROWS,
  };
}

function buildInterruptionRequestOptions(queryOptions) {
  return {
    timeoutMs: queryOptions.timeoutMs,
    timeoutBudget: queryOptions.timeoutBudget,
    deadlineMs: queryOptions.deadlineMs,
    cancellationToken: queryOptions.cancellationToken,
    signal: queryOptions.signal,
    isCancelled: queryOptions.isCancelled,
  };
}

/**
 * Preserve the same request identity and caller budget on every read branch.
 *
 * @param {Object} queryOptions
 * @param {string|null} sessionId
 * @param {Object|null} transactionRead
 * @return {Object}
 */
export function selectRequestOptions(queryOptions, sessionId, transactionRead) {
  return {
    sessionId: transactionRead ? sessionId : null,
    transactionIdentity: transactionRead?.identity,
    ...buildInterruptionRequestOptions(queryOptions),
    ...buildBudgetExecutionLimits(queryOptions.budgets),
    useProcessPool: queryOptions.useProcessPool,
    processPool: queryOptions.processPool,
    sessionOptions: queryOptions.sessionOptions,
    safeIntegers: queryOptions.safeIntegers === true,
    ...(queryOptions.requireLeader === true ? {requireLeader: true} : {}),
    ...(queryOptions.readAuthority ? {readAuthority: queryOptions.readAuthority} : {}),
    ...(queryOptions.ownerFactFloor ? {ownerFactFloor: queryOptions.ownerFactFloor} : {}),
    ...(queryOptions.routingReadinessDimension ?
      {routingReadinessDimension: queryOptions.routingReadinessDimension} : {}),
  };
}

/**
 * Evaluate a FROM-less SELECT statement directly in CoordinatorMergeSession
 * (design coordinator-sqlite-merge §2.2, Sub-package 3d, decision D11).
 *
 * @param {Object} ast - Parsed SELECT AST.
 * @param {Array<*>} [params=[]] - Positional parameters.
 * @param {Object} [queryOptions={}] - Query options.
 * @return {Object} Query execution result.
 */
export function executeFromlessSelectInSession(ast, params = [], queryOptions = {}) {
  assertQueryParametersBound(ast, params);
  const rendered = renderSelectWithParameters(ast, createParameterResolver(params));
  const opts = queryOptions || {};
  const session = new CoordinatorMergeSession({
    budget: opts.budgets,
    ...buildBudgetExecutionLimits(opts.budgets),
    ...buildInterruptionRequestOptions(opts),
  });
  try {
    const merged = session.executeMergeSql(rendered.sql, rendered.params, {
      expectedColumns: resolveExpectedOutputColumns(ast),
    });
    const safeIntegers = opts.safeIntegers === true;
    const hasRawRows = Array.isArray(merged.rawRows);
    const presentedRawRows = hasRawRows ?
      presentRawSqlRows(merged.rawRows, {safeIntegers}) :
      merged.rawRows;
    const result = {
      success: true,
      rawRows: presentedRawRows,
      columns: merged.columns,
      rowSet: merged.rowSet,
      count: hasRawRows ? presentedRawRows.length : getResultRowCount(merged),
      partitions: [],
      tableName: null,
      distributedPlan: null,
      distributedDiagnostics: null,
      distributedMetrics: {
        planningDurationMs: 0,
        executionDurationMs: 0,
        fanout: null,
        mergeDurationMs: 0,
      },
    };
    if (hasRawRows) {
      return attachLazyPresentedRows(result, {
        columns: merged.columns,
        rawRows: presentedRawRows,
        safeIntegers,
      });
    }
    if (hasLazyRowsProperty(merged)) {
      return defineLazyRowObjectsGetter(result, () =>
        presentSqlRowObjects(merged.rows, {safeIntegers}),
      );
    }
    const presentedRows = presentSqlRowObjects(merged.rows, {safeIntegers});
    result.rows = presentedRows;
    result.count = Array.isArray(presentedRows) ? presentedRows.length : 0;
    return result;
  } finally {
    session.close();
  }
}
